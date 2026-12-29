#!/usr/bin/env bash
# Rôle « bases-mariadb » (DAT-06, DAT-15, INV-06, ADR-05) : opérateur MariaDB (CRD et opérateur figés par somme,
# infra/platform/mariadb/manifestes.sha256) et grappe Galera mutualisée de trois membres sur trois machines distinctes
# (inventaire : machines[].donnees.porte contient « mariadb »), disque local. DAT-06 : « activée seulement si un modèle le
# demande » — l'installateur la pose quand le MOA lui attribue ce rôle ; l'API ne provisionne pas encore ce service
# (infra/platform/mariadb/README.md). Mot de passe racine tiré sur place, jamais dans le dépôt.
# NON VÉRIFIÉ : trois machines réelles ; opérateur et Galera ne tournent ici que sur la grappe d'essai (tests/grappe/mariadb.test.ts).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_BASES_MARIADB_UNITES=""
ROLE_BASES_MARIADB_FICHIERS=""
NS_MARIADB_OPERATEUR=mariadb-operator
NS_MARIADB=souverain-donnees

mariadb_prerequis() { donnees_prerequis mariadb; }

mariadb_etiquettes() { donnees_etiqueter mariadb; }

mariadb_secret() { secret_local mariadb-racine 24 hex >/dev/null; }

mariadb_operateur() {
  local d=$DEPOT/infra/platform/mariadb
  version_figee mariadb-operator >/dev/null
  version_figee mariadb-11.8 >/dev/null
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "vérifierait les sommes de infra/platform/mariadb/manifestes.sha256 puis appliquerait les CRD et l'opérateur MariaDB 26.10.2"
    return 0
  fi
  (cd "$d" && sha256sum -c --quiet manifestes.sha256) || die "$E_SOMME" "somme de contrôle fausse pour un manifeste de l'opérateur MariaDB (infra/platform/mariadb/manifestes.sha256) : fichier refusé"
  kc create namespace "$NS_MARIADB_OPERATEUR" --dry-run=client -o yaml | kc apply -f - >/dev/null
  kc apply --server-side --force-conflicts -f "$d/crds-26.10.2.yaml" >/dev/null
  kc -n "$NS_MARIADB_OPERATEUR" apply --server-side --force-conflicts -f "$d/operateur-26.10.2.yaml" >/dev/null
  local dep t=0
  for dep in mariadb-operator mariadb-operator-webhook mariadb-operator-cert-controller; do
    kc -n "$NS_MARIADB_OPERATEUR" rollout status "deployment/$dep" --timeout=300s >/dev/null
  done
  until [ -n "$(kc -n "$NS_MARIADB_OPERATEUR" get endpoints mariadb-operator-webhook -o jsonpath='{.subsets[*].addresses[*].ip}' 2>/dev/null || true)" ]; do
    t=$((t + 2))
    [ "$t" -le 120 ] || die 1 "le webhook de l'opérateur MariaDB ne répond pas"
    sleep 2
  done
  journal INFO "opérateur MariaDB prêt"
}

mariadb_grappe() {
  local d=$DEPOT/infra/platform/mariadb
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "créerait l'espace $NS_MARIADB et le Secret mariadb-racine (mot de passe tiré sur place), puis appliquerait la grappe Galera (${INV_MARIADB_MEMBRES:-3} membres sur les machines porteuses, volume ${INV_MARIADB_VOLUME:-?}, disque local)"
    return 0
  fi
  kc create namespace "$NS_MARIADB" --dry-run=client -o yaml | kc apply -f - >/dev/null
  kc -n "$NS_MARIADB" create secret generic mariadb-racine --from-file=mot-de-passe="$SECRETS/mariadb-racine" --dry-run=client -o yaml | kc apply -f - >/dev/null
  donnees_rendre mariadb "$INV_MARIADB_MEMBRES" "$INV_MARIADB_VOLUME" <"$d/grappe-mutualisee.yaml" | kc apply -f - >/dev/null
  kc -n "$NS_MARIADB" wait --for=condition=Ready mariadb/mariadb-mutualisee --timeout=1500s >/dev/null
  journal INFO "grappe Galera prête"
}

mariadb_verifier() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "vérifierait : ${INV_MARIADB_MEMBRES:-3} membres prêts sur des nœuds distincts"
    return 0
  fi
  local d
  d=$(donnees_dispersion "$NS_MARIADB" app.kubernetes.io/instance=mariadb-mutualisee)
  [ "${d%% *}" -ge "$INV_MARIADB_MEMBRES" ] || die 1 "grappe Galera : ${d%% *} nœud(s) distinct(s) pour $INV_MARIADB_MEMBRES membres (CLU-09)"
  [ "$(kc -n "$NS_MARIADB" get mariadb mariadb-mutualisee -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null || true)" = True ] ||
    die 1 "grappe Galera : condition Ready absente"
  journal INFO "grappe Galera : $INV_MARIADB_MEMBRES membres sur ${d%% *} nœuds distincts et ${d##* } zones"
}

role_bases_mariadb() {
  a_le_role bases-mariadb || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle bases-mariadb dans l'inventaire"
  [ -n "${INV_MARIADB_MEMBRES:-}" ] || die "$E_INVENTAIRE" "bloc donnees.mariadb absent de l'inventaire"
  donnees_alertes
  etape bases-mariadb prerequis mariadb_prerequis
  etape bases-mariadb etiquettes mariadb_etiquettes
  etape bases-mariadb secret mariadb_secret
  etape bases-mariadb operateur mariadb_operateur
  etape bases-mariadb grappe mariadb_grappe
  etape bases-mariadb verification mariadb_verifier
}

purge_bases_mariadb() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "supprimerait la grappe Galera (volumes et DONNÉES, irréversible) ; l'opérateur est conservé"; return 0; fi
  kc -n "$NS_MARIADB" delete mariadb/mariadb-mutualisee --ignore-not-found >/dev/null
  journal INFO "grappe Galera supprimée : données perdues"
}
