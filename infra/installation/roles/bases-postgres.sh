#!/usr/bin/env bash
# Rôle « bases-postgres » (DAT-01 à DAT-05, DAT-15, INV-04, INV-06, ADR-04) : opérateur CloudNativePG (manifeste figé par somme),
# grappe PostgreSQL MUTUALISÉE de trois instances sur trois machines distinctes (inventaire : machines[].donnees.porte
# contient « postgres »), disque local, réplication synchrone par quorum (une réplique confirmée parmi deux), mutualiseur
# PgBouncer. Les grappes DÉDIÉES (classe Or, données de santé) ne sont pas posées ici : le moteur de déploiement (T2-11) les
# crée par application depuis grappe-dediee.yaml, sur les mêmes machines porteuses (rôle vérifié : trois machines au moins).
# NON VÉRIFIÉ : trois machines réelles, perte d'une machine sur disque réel (essais de grappe : tests/grappe/postgresql.test.ts).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_BASES_POSTGRES_UNITES=""
ROLE_BASES_POSTGRES_FICHIERS=""
NS_DONNEES=donnees

pg_prerequis() { donnees_prerequis postgres; }

pg_etiquettes() { donnees_etiqueter postgres; }

pg_operateur() {
  local manifeste=$DEPOT/infra/platform/cnpg/cnpg-1.30.2.yaml somme
  somme=$(cut -d' ' -f1 "$manifeste.sha256")
  version_figee cloudnative-pg >/dev/null
  version_figee postgresql >/dev/null
  version_figee pgbouncer >/dev/null
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "vérifierait la somme de infra/platform/cnpg/cnpg-1.30.2.yaml puis appliquerait l'opérateur CloudNativePG (server-side)"
    return 0
  fi
  verifier_somme "$manifeste" "$somme"
  kc apply --server-side -f "$manifeste" >/dev/null
  kc -n cnpg-system rollout status deployment/cnpg-controller-manager --timeout=300s >/dev/null
  # Le point d'entrée du webhook doit répondre avant toute création de Cluster, sinon l'API la refuse.
  local t=0
  until [ -n "$(kc -n cnpg-system get endpoints cnpg-webhook-service -o jsonpath='{.subsets[*].addresses[*].ip}' 2>/dev/null || true)" ]; do
    t=$((t + 2))
    [ "$t" -le 120 ] || die 1 "le webhook de CloudNativePG ne répond pas (cnpg-system/cnpg-webhook-service)"
    sleep 2
  done
  journal INFO "opérateur CloudNativePG prêt"
}

pg_grappe() {
  local d=$DEPOT/infra/platform/cnpg
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "créerait l'espace $NS_DONNEES, puis appliquerait la grappe mutualisée (${INV_POSTGRES_INSTANCES:-3} instances sur les machines porteuses, volume ${INV_POSTGRES_VOLUME:-?}, disque local) et son mutualiseur PgBouncer"
    return 0
  fi
  kc create namespace "$NS_DONNEES" --dry-run=client -o yaml | kc apply -f - >/dev/null
  donnees_rendre postgres "$INV_POSTGRES_INSTANCES" "$INV_POSTGRES_VOLUME" <"$d/grappe-mutualisee.yaml" | kc apply -f - >/dev/null
  kc apply -f "$d/pooler-mutualisee.yaml" >/dev/null
  kc -n "$NS_DONNEES" wait --for=condition=Ready cluster/pg-mutualisee-1 --timeout=1200s >/dev/null
  kc -n "$NS_DONNEES" rollout status deployment/pg-mutualisee-1-pooler-rw --timeout=300s >/dev/null
  journal INFO "grappe PostgreSQL mutualisée prête"
}

pg_verifier() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "vérifierait : ${INV_POSTGRES_INSTANCES:-3} instances prêtes sur des nœuds distincts, réplication synchrone par quorum, mutualiseur prêt"
    return 0
  fi
  local prets d
  prets=$(kc -n "$NS_DONNEES" get cluster pg-mutualisee-1 -o jsonpath='{.status.readyInstances}' 2>/dev/null || true)
  [ "${prets:-0}" -ge "$INV_POSTGRES_INSTANCES" ] || die 1 "grappe PostgreSQL : ${prets:-0} instance(s) prête(s) pour $INV_POSTGRES_INSTANCES"
  d=$(donnees_dispersion "$NS_DONNEES" cnpg.io/cluster=pg-mutualisee-1)
  [ "${d%% *}" -ge "$INV_POSTGRES_INSTANCES" ] || die 1 "grappe PostgreSQL : ${d%% *} nœud(s) distinct(s) pour $INV_POSTGRES_INSTANCES instances (CLU-09)"
  [ "$(kc -n "$NS_DONNEES" get cluster pg-mutualisee-1 -o jsonpath='{.spec.postgresql.synchronous.dataDurability}' 2>/dev/null || true)" = required ] ||
    die 1 "grappe PostgreSQL : la durabilité synchrone « required » (DAT-03, INV-04) n'est pas posée"
  journal INFO "grappe PostgreSQL : $prets instances sur ${d%% *} nœuds distincts et ${d##* } zones, durabilité synchrone"
}

role_bases_postgres() {
  a_le_role bases-postgres || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle bases-postgres dans l'inventaire"
  [ -n "${INV_POSTGRES_INSTANCES:-}" ] || die "$E_INVENTAIRE" "bloc donnees.postgres absent de l'inventaire"
  donnees_alertes
  etape bases-postgres prerequis pg_prerequis
  etape bases-postgres etiquettes pg_etiquettes
  etape bases-postgres operateur pg_operateur
  etape bases-postgres grappe pg_grappe
  etape bases-postgres verification pg_verifier
}

purge_bases_postgres() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "supprimerait la grappe PostgreSQL mutualisée et son mutualiseur (volumes et DONNÉES, irréversible) ; l'opérateur est conservé"; return 0; fi
  kc -n "$NS_DONNEES" delete pooler/pg-mutualisee-1-pooler-rw cluster/pg-mutualisee-1 --ignore-not-found >/dev/null
  journal INFO "grappe PostgreSQL mutualisée supprimée : données perdues"
}
