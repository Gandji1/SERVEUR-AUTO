#!/usr/bin/env bash
# Rôle « serveur-controle » : serveur k3s avec etcd intégré (CLU-01 : 3 par région), adresse virtuelle de l'API par
# keepalived (CLU-13, ADR-45), politique d'admission des nœuds (CLU-04, infra/grappe/inscription-noeuds.md).
# Le premier serveur de l'inventaire initialise la grappe ; les suivants la rejoignent avec le jeton de grappe que
# le MOA copie hors dépôt depuis le premier (/etc/souverain/secrets/k3s-token). Jamais de jeton dans le dépôt.
# NON VÉRIFIÉ ici : tout ce qui exige une machine réelle (voir docs/exploitation/installation.md §6).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_SERVEUR_CONTROLE_UNITES="k3s keepalived"
ROLE_SERVEUR_CONTROLE_FICHIERS="/etc/rancher/k3s/config.yaml /etc/rancher/k3s/registries.yaml /etc/rancher/k3s/token /etc/systemd/system/k3s.service /etc/keepalived/keepalived.conf"

controle_binaire() { k3s_binaire; }
controle_registres() { k3s_registres; }

controle_config() {
  local ref=$DEPOT/lab/banc/k3s-config.yaml
  grep -q '^tls-san: \[10.60.0.10\]' "$ref" || die "$E_VERSION" "configuration de référence $ref modifiée (tls-san) : adapter l'installateur (ENG-01)"
  {
    sed "s#^tls-san: \[10.60.0.10\]#tls-san: [$INV_VIP]#" "$ref"
    printf '# --- posé par infra/installation pour %s ---\n' "$INV_MACHINE"
    printf 'node-name: %s\nnode-ip: %s\nadvertise-address: %s\n' "$INV_MACHINE" "$INV_ADRESSE" "$INV_ADRESSE"
    if [ "$INV_RANG_SERVEUR" = 0 ]; then printf 'cluster-init: true\n'; else printf 'server: https://%s:6443\n' "$INV_PREMIER_ADRESSE"; fi
  } | ecrire_fichier /etc/rancher/k3s/config.yaml 0600
}

controle_jeton() {
  local f=/etc/rancher/k3s/token src
  if [ "$INV_RANG_SERVEUR" = 0 ]; then
    if [ "$SIMULER" = 1 ]; then journal SIMULER "générerait sur place le jeton de grappe $f (0600, non affiché) s'il est absent"
    elif [ ! -s "$(chemin $f)" ]; then
      mkdir -p "$(chemin /etc/rancher/k3s)"
      (umask 077 && head -c 32 /dev/urandom | base64 -w0 >"$(chemin $f)")
      journal INFO "jeton de grappe généré sur place (non affiché)"
    fi
  else
    src=$(secret_fourni k3s-token "jeton de grappe du premier serveur $INV_PREMIER_SERVEUR, copié par le MOA")
    if [ "$SIMULER" = 1 ]; then journal SIMULER "installerait $f depuis $src"
    else ecrire_fichier "$f" 0600 <"$(chemin "$src")"; fi
  fi
}

controle_unite() { k3s_unite server; }

controle_keepalived() {
  installer_paquets keepalived
  local modele=$DEPOT/infra/grappe/keepalived/keepalived.conf.modele pairs="" s nom adr prio
  for s in $INV_SERVEURS; do
    nom=${s%%=*}
    adr=${s#*=}
    [ "$nom" = "$INV_MACHINE" ] || pairs="$pairs    $adr
"
  done
  prio=$((150 - INV_RANG_SERVEUR * 10))
  awk -v ip="$INV_ADRESSE" -v vip="$INV_VIP_CIDR" -v prio="$prio" -v itf="$INV_INTERFACE" -v pairs="${pairs%$'\n'}" \
    '{ gsub("@INTERFACE@", itf); gsub("@PRIORITE@", prio); gsub("@IP@", ip); gsub("@VIP@", vip);
       if ($0 ~ /@PAIRS@/) { if (pairs != "") print pairs } else print }' "$modele" |
    ecrire_fichier /etc/keepalived/keepalived.conf 0644
  service_converger keepalived
}

controle_demarrer() {
  service_converger k3s
  k3s_attendre "API Kubernetes de $INV_MACHINE" "$(chemin /usr/local/bin/k3s)" kubectl get --raw /readyz
}

controle_admission() {
  if [ "$INV_RANG_SERVEUR" != 0 ]; then
    journal INFO "politique d'admission : appliquée depuis le premier serveur ($INV_PREMIER_SERVEUR)"
    return 0
  fi
  local exemptes="" s kc
  for s in $INV_SERVEURS; do exemptes="$exemptes\"system:node:${s%%=*}\","; done
  exemptes="[${exemptes%,}]"
  kc="$(chemin /usr/local/bin/k3s) kubectl"
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "appliquerait infra/grappe/admission-noeuds.yaml (exemptés : serveurs de contrôle de l'inventaire) et la politique infra/grappe/identites-revoquees.yaml"
    return 0
  fi
  systemd_actif || { journal ALERTE "politique d'admission non appliquée (pas de systemd : grappe non démarrée)"; return 0; }
  sed "s|@EXEMPTES@|$exemptes|" "$DEPOT/infra/grappe/admission-noeuds.yaml" | $kc apply -f - >/dev/null
  # La politique de révocation est toujours appliquée ; la liste n'est CRÉÉE que si elle manque (l'appliquer la
  # viderait : le plan de contrôle seul écrit son contenu).
  awk '/^---$/ { d = 1 } d' "$DEPOT/infra/grappe/identites-revoquees.yaml" | $kc apply -f - >/dev/null
  $kc -n kube-system get configmap souverain-identites-revoquees >/dev/null 2>&1 ||
    awk '/^---$/ { exit } { print }' "$DEPOT/infra/grappe/identites-revoquees.yaml" | $kc create -f - >/dev/null
  journal INFO "politiques d'admission appliquées"
}

role_serveur_controle() {
  a_le_role serveur-controle || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle serveur-controle dans l'inventaire"
  etape serveur-controle binaire controle_binaire
  etape serveur-controle registres controle_registres
  etape serveur-controle configuration controle_config
  etape serveur-controle jeton controle_jeton
  etape serveur-controle unite controle_unite
  etape serveur-controle keepalived controle_keepalived
  etape serveur-controle demarrage controle_demarrer
  etape serveur-controle admission controle_admission
}
