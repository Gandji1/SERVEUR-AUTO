#!/usr/bin/env bash
# Rôle « gvisor » (APP-14, T2-10) : runsc, classe d'exécution renforcée pour le code non vérifié (RuntimeClass « gvisor », étiquette de
# nœud souverain.internal/gvisor=true : infra/platform/admission/classe-gvisor.yaml).
# AUCUNE section [gvisor] n'existe dans versions.lock et aucun ADR ne désigne gVisor (le TDR le nomme à APP-14 seulement) : l'installateur
# REFUSE net, « version à figer par le MOA » (ENG-01, ENG-11). Rien n'est inventé.
# Format ATTENDU de la section, à figer par le MOA avec son ADR (proposition, au patron de [sops] et [age]) :
#   [gvisor]  adr = …  version = …  source = https://…/runsc  empreinte = sha256:…  source-shim = https://…/containerd-shim-runsc-v1  empreinte-shim = sha256:…
# Binaires installés dans /usr/local/bin après vérification de leur somme. Le MOTEUR de k3s (containerd) est configuré par un gabarit
# (config-v3.toml.tmpl, containerd 2) qui AJOUTE le gestionnaire runsc au gabarit de base ; k3s n'est PAS redémarré par l'installateur
# (nœud en service : le MOA planifie le redémarrage). L'étiquette de nœud se pose depuis un serveur de contrôle.
# NON VÉRIFIÉ : tout (noyau, runsc réel, nom du gabarit et du greffon de containerd pour la version de k3s figée, redémarrage de k3s,
# isolation effective d'un pod). Le rôle n'a été exécuté qu'en simulation et avec une section d'essai.
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_GVISOR_UNITES=""
ROLE_GVISOR_FICHIERS="/usr/local/bin/runsc /usr/local/bin/containerd-shim-runsc-v1 /var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.tmpl"
GVISOR_GABARIT=/var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.tmpl

gvisor_binaires() {
  local v src emp src_shim emp_shim tmp
  v=$(version_figee gvisor)
  src=$(lire_verrou gvisor source)
  emp=$(lire_verrou gvisor empreinte)
  src_shim=$(lire_verrou gvisor source-shim)
  emp_shim=$(lire_verrou gvisor empreinte-shim)
  [ -n "$src" ] && [ -n "$emp" ] && [ -n "$src_shim" ] && [ -n "$emp_shim" ] ||
    die "$E_VERSION" "section [gvisor] incomplète dans $VERSIONS_LOCK : source, empreinte, source-shim et empreinte-shim sont exigées (version à figer par le MOA)"
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "récupérerait runsc $v ($src) et son shim, vérifierait leurs sommes (sha256), les installerait dans /usr/local/bin (0755)"
    return 0
  fi
  tmp=$(mktemp -d)
  # shellcheck disable=SC2064
  trap "rm -rf '$tmp'" RETURN
  recuperer "$src" runsc "$tmp/runsc"
  verifier_somme "$tmp/runsc" "$emp"
  recuperer "$src_shim" containerd-shim-runsc-v1 "$tmp/shim"
  verifier_somme "$tmp/shim" "$emp_shim"
  ecrire_fichier /usr/local/bin/runsc 0755 <"$tmp/runsc"
  ecrire_fichier /usr/local/bin/containerd-shim-runsc-v1 0755 <"$tmp/shim"
}

gvisor_containerd() {
  ecrire_fichier "$GVISOR_GABARIT" 0644 <<'TOML'
# Écrit par infra/installation (rôle gvisor) : gabarit de base de k3s + gestionnaire runsc (RuntimeClass gvisor, APP-14).
{{ template "base" . }}

[plugins.'io.containerd.cri.v1.runtime'.containerd.runtimes.runsc]
  runtime_type = 'io.containerd.runsc.v1'
TOML
  journal ALERTE "k3s n'est pas redémarré : le gestionnaire runsc n'est actif qu'après le prochain redémarrage de k3s (fenêtre à planifier par le MOA)"
}

gvisor_etiquette() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "poserait l'étiquette souverain.internal/gvisor=true sur le nœud $INV_MACHINE (depuis un serveur de contrôle)"; return 0; fi
  if [ -x "$(chemin /usr/local/bin/k3s)" ] || [ -n "${SOUVERAIN_KUBECTL:-}" ]; then
    if kc label node "$INV_MACHINE" souverain.internal/gvisor=true --overwrite >/dev/null 2>&1; then
      journal INFO "nœud $INV_MACHINE étiqueté souverain.internal/gvisor=true"
      return 0
    fi
  fi
  journal ALERTE "étiquette non posée : depuis un serveur de contrôle, « kubectl label node $INV_MACHINE souverain.internal/gvisor=true » (tant qu'elle manque, un pod de la classe gvisor reste en attente, jamais en classe ordinaire)"
}

role_gvisor() {
  a_le_role gvisor || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle gvisor dans l'inventaire"
  etape gvisor binaires gvisor_binaires
  etape gvisor containerd gvisor_containerd
  etape gvisor etiquette gvisor_etiquette
}
