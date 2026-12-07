#!/usr/bin/env bash
# DAT-08 (T2-06) : répète une montée de version majeure de PostgreSQL sur une COPIE RESTAURÉE, avant production.
#
# Déroulement de « repeter » (la source n'est jamais modifiée : connexions en lecture seule, aucune écriture) :
#   1. sauvegarde logique de la source (pg_dumpall --globals-only + pg_dump -Fc de chaque base) ;
#   2. restauration dans une COPIE : conteneur de la même version majeure que la source ;
#   3. montée SUR LA COPIE vers la version cible : la copie est lue par son propre pg_dumpall (dump/restore
#      logique) et rechargée dans un conteneur de la version cible, jamais dans la source. (Le pg_dump de l'image
#      cible 18.6 émet « ALTER COLUMN … SET (pg_attver=…) », rejeté par le serveur 18.6 : constaté ici, d'où
#      l'emploi du pg_dumpall de l'ancienne version, qui ne l'émet pas ;)
#   4. vérification : empreinte des données (comptes, contenu de chaque table, séquences), rôles, extensions,
#      propriétaires de bases ; la source avant, la copie restaurée et la copie montée doivent être identiques,
#      et la source après doit l'être aussi (preuve qu'elle n'a pas bougé). Tout écart : code de sortie 1.
#
# pg_upgrade (--check puis exécution) n'est pas employé : il exige les binaires des DEUX versions dans un même
# conteneur, ce que ne fournissent pas les images figées (versions.lock) ; la montée logique répète en revanche
# exactement le chemin de données qu'un dump/restore de production suivrait. Voir le rapport du ticket T2-06.
#
# Usage :
#   repeter-montee-majeure.sh repeter --source CONTENEUR [--garder] [--id ID]
#   repeter-montee-majeure.sh verifier --source CONTENEUR --cible CONTENEUR
#   repeter-montee-majeure.sh nettoyer ID
# Environnement : SOUVERAIN_MONTEE_IMAGE_CIBLE (défaut : image PostgreSQL de versions.lock, par empreinte),
#   SOUVERAIN_MONTEE_IMAGE_COPIE (défaut : image du conteneur source), SOUVERAIN_MONTEE_ATTENTE (secondes, 120).
# Sortie : lignes « CLE=valeur » (SOUVERAIN_MONTEE_ID, COPIE, CIBLE, VERSION_SOURCE, VERSION_CIBLE) puis « OK ».
# Les conteneurs, le réseau et le dossier de travail portent le préfixe souverain-montee-<ID>.
# Docker Hub est saturé : images tirées par mirror.gcr.io/library/… ou par l'empreinte de versions.lock.
set -euo pipefail

RACINE=$(cd "$(dirname "$0")/../../.." && pwd)
ATTENTE=${SOUVERAIN_MONTEE_ATTENTE:-120}
# Les sessions de lecture de la source ne peuvent rien écrire, même par erreur.
LECTURE_SEULE=(-e "PGOPTIONS=-c default_transaction_read_only=on" -e PGTZ=UTC)
TRAVAIL=""
ID=""
GARDER=0
REUSSI=0

echec() {
  echo "ECHEC : $*" >&2
  exit 1
}

image_cible_verrouillee() {
  awk '$0 == "[postgresql]" { d = 1; next } d && /^\[/ { exit }
       d && /^image = / { i = $3 } d && /^empreinte = / { print i "@" $3; exit }' "$RACINE/versions.lock"
}

nettoyer() {
  local id=$1
  docker ps -aq --filter "name=^souverain-montee-${id}-" | xargs -r docker rm -f -v >/dev/null 2>&1 || true
  docker network rm "souverain-montee-${id}-net" >/dev/null 2>&1 || true
}

fin() {
  local code=$?
  if [ -n "$TRAVAIL" ]; then rm -rf "$TRAVAIL"; fi
  if [ -n "$ID" ] && { [ "$REUSSI" != 1 ] || [ "$GARDER" != 1 ]; }; then nettoyer "$ID"; fi
  exit "$code"
}

# Attend qu'un conteneur réponde en TCP (le serveur d'amorçage de l'image officielle n'écoute que sur socket).
attendre() {
  local c=$1 debut=$SECONDS
  until docker exec "$c" psql -h 127.0.0.1 -U postgres -d postgres -X -Atc 'select 1' >/dev/null 2>&1; do
    [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" = true ] || echec "le conteneur $c s'est arrêté : $(docker logs --tail 5 "$c" 2>&1 | tr '\n' ' ')"
    [ $((SECONDS - debut)) -lt "$ATTENTE" ] || echec "le conteneur $c ne répond pas en ${ATTENTE}s"
    sleep 1
  done
}

sql() { # sql CONTENEUR BASE  (SQL sur l'entrée standard, session en lecture seule)
  docker exec -i "${LECTURE_SEULE[@]}" "$1" psql -U postgres -d "$2" -X -A -t -q -v ON_ERROR_STOP=1 -f -
}

bases() { # bases utilisateur connectables, hors modèles
  printf "%s\n" "select datname from pg_database where datallowconn and not datistemplate order by datname collate \"C\";" | sql "$1" postgres
}

# Empreinte d'un serveur : rôles, bases, puis pour chaque base extensions, tables (nombre de lignes + MD5 du
# contenu trié) et séquences. Deux serveurs au contenu identique produisent un texte identique.
empreinte() {
  local c=$1 base
  sql "$c" postgres <<'SQL'
select 'role ' || rolname || ' super=' || rolsuper || ' creerdb=' || rolcreatedb || ' creerrole=' || rolcreaterole
  || ' connexion=' || rolcanlogin || ' repl=' || rolreplication || ' bypassrls=' || rolbypassrls
from pg_roles where rolname !~ '^pg_' order by rolname collate "C";
select 'appartenance ' || m.roleid::regrole || ' <- ' || m.member::regrole
from pg_auth_members m where m.roleid::regrole::text !~ '^pg_' order by m.roleid::regrole::text collate "C", m.member::regrole::text collate "C";
select 'base ' || datname || ' proprietaire=' || datdba::regrole from pg_database
where not datistemplate order by datname collate "C";
SQL
  while read -r base; do
    [ -n "$base" ] || continue
    echo "== base $base"
    sql "$c" "$base" <<'SQL'
select 'extension ' || extname from pg_extension order by extname collate "C";
select format('table %s.%s lignes=%s md5=%s', s, t, (xpath('/row/c/text()', x))[1], (xpath('/row/h/text()', x))[1])
from (
  select n.nspname s, c.relname t,
    query_to_xml(format('select count(*) as c, coalesce(md5(string_agg(r::text, ''|'' order by r::text collate "C")), ''vide'') as h from %I.%I r',
                        n.nspname, c.relname), false, true, '') x
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_toast'
) q order by s collate "C", t collate "C";
select format('sequence %s.%s dernier=%s', schemaname, sequencename, coalesce(last_value::text, 'nul'))
from pg_sequences order by schemaname collate "C", sequencename collate "C";
SQL
  done < <(bases "$c")
}

comparer() { # comparer LIBELLE_A FICHIER_A LIBELLE_B FICHIER_B
  if ! diff -u --label "$1" "$2" --label "$3" "$4" >&2; then
    echec "écart entre $1 et $3"
  fi
}

version_majeure() {
  printf "%s\n" "show server_version_num;" | sql "$1" postgres | awk '{ print int($1 / 10000) }'
}

verifier() {
  local source=$1 cible=$2 t
  t=$(mktemp -d)
  trap 'rm -rf "$t"' RETURN
  empreinte "$source" >"$t/source"
  empreinte "$cible" >"$t/cible"
  [ -s "$t/source" ] || echec "empreinte de la source vide"
  comparer "source" "$t/source" "cible" "$t/cible"
  echo "VERIFICATION=identique"
}

repeter() {
  local source=$1
  docker inspect -f '{{.State.Running}}' "$source" 2>/dev/null | grep -qx true || echec "source $source introuvable ou arrêtée"
  [ -n "$ID" ] || ID=$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
  local copie="souverain-montee-${ID}-copie" cible="souverain-montee-${ID}-cible" reseau="souverain-montee-${ID}-net"
  local image_source image_copie image_cible
  image_source=$(docker inspect -f '{{.Config.Image}}' "$source")
  image_copie=${SOUVERAIN_MONTEE_IMAGE_COPIE:-$image_source}
  image_cible=${SOUVERAIN_MONTEE_IMAGE_CIBLE:-$(image_cible_verrouillee)}
  [ -n "$image_cible" ] || echec "image cible introuvable dans versions.lock"
  TRAVAIL=$(mktemp -d)
  echo "SOUVERAIN_MONTEE_ID=$ID"

  local v_source v_copie_attendue
  v_source=$(version_majeure "$source")
  echo "VERSION_SOURCE=$v_source"

  # Empreinte de référence de la source, avant tout.
  empreinte "$source" >"$TRAVAIL/source-avant"
  [ "$(wc -l <"$TRAVAIL/source-avant")" -gt 5 ] || echec "la source ne contient rien à répéter"

  # 1. Sauvegarde logique (lecture seule).
  docker exec "${LECTURE_SEULE[@]}" "$source" pg_dumpall -U postgres --globals-only >"$TRAVAIL/globals.sql"
  local base
  while read -r base; do
    [ -n "$base" ] || continue
    docker exec "${LECTURE_SEULE[@]}" "$source" pg_dump -U postgres -Fc "$base" >"$TRAVAIL/base-$base.dump"
    [ -s "$TRAVAIL/base-$base.dump" ] || echec "sauvegarde vide pour la base $base"
  done < <(bases "$source")
  local collation encodage
  collation=$(printf "%s\n" "select datcollate from pg_database where datname = 'template1';" | sql "$source" postgres)
  encodage=$(printf "%s\n" "select pg_encoding_to_char(encoding) from pg_database where datname = 'template1';" | sql "$source" postgres)

  # 2. Copie restaurée : même version majeure que la source, réseau interne sans port publié.
  docker network create --internal "$reseau" >/dev/null
  docker run -d --name "$copie" --network "$reseau" -e POSTGRES_HOST_AUTH_METHOD=trust \
    -e POSTGRES_INITDB_ARGS="--locale=$collation --encoding=$encodage" "$image_copie" >/dev/null
  attendre "$copie"
  v_copie_attendue=$(version_majeure "$copie")
  [ "$v_copie_attendue" = "$v_source" ] || echec "la copie est en version $v_copie_attendue, la source en $v_source"
  # Le rôle postgres existe déjà dans la copie : sa création est retirée du script des rôles.
  grep -v '^CREATE ROLE postgres;$' "$TRAVAIL/globals.sql" |
    docker exec -i "$copie" psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 -f - >/dev/null
  while read -r base; do
    [ -n "$base" ] || continue
    if [ "$base" = postgres ]; then
      docker exec -i "$copie" pg_restore -U postgres -d postgres --clean --if-exists --exit-on-error <"$TRAVAIL/base-$base.dump"
    else
      docker exec -i "$copie" pg_restore -U postgres -d postgres --create --exit-on-error <"$TRAVAIL/base-$base.dump"
    fi
  done < <(bases "$source")
  empreinte "$copie" >"$TRAVAIL/copie"
  comparer "source" "$TRAVAIL/source-avant" "copie-restauree" "$TRAVAIL/copie"
  echo "COPIE=$copie"

  # 3. Montée sur la copie : la copie est exportée par son propre pg_dumpall et rechargée dans un serveur neuf de la version cible.
  docker run -d --name "$cible" --network "$reseau" --user postgres "$image_cible" bash -c \
    "initdb -D /tmp/d -U postgres --encoding=$encodage --locale=$collation --auth=trust >/dev/null \
     && echo 'host all all 0.0.0.0/0 trust' >> /tmp/d/pg_hba.conf \
     && exec postgres -D /tmp/d -c listen_addresses='*' -c timezone=UTC -c fsync=on" >/dev/null
  attendre "$cible"
  local v_cible
  v_cible=$(version_majeure "$cible")
  [ "$v_cible" -gt "$v_source" ] || echec "la cible (version $v_cible) n'est pas plus récente que la source (version $v_source)"
  echo "VERSION_CIBLE=$v_cible"
  docker exec "$copie" pg_dumpall -U postgres | grep -v '^CREATE ROLE postgres;$' |
    docker exec -i "$cible" psql -U postgres -d postgres -X -q -v ON_ERROR_STOP=1 -f - >/dev/null
  echo "CIBLE=$cible"

  # 4. Vérification : la copie montée égale la source d'origine, et la source n'a pas bougé.
  empreinte "$cible" >"$TRAVAIL/cible"
  comparer "source" "$TRAVAIL/source-avant" "copie-montee" "$TRAVAIL/cible"
  empreinte "$source" >"$TRAVAIL/source-apres"
  comparer "source-avant" "$TRAVAIL/source-avant" "source-apres" "$TRAVAIL/source-apres"
  echo "VERIFICATION=identique"
  REUSSI=1
  echo "OK"
}

COMMANDE=${1:-}
shift || true
SOURCE=""
CIBLE=""
while [ $# -gt 0 ]; do
  case $1 in
    --source) SOURCE=${2:?--source demande un conteneur}; shift 2 ;;
    --cible) CIBLE=${2:?--cible demande un conteneur}; shift 2 ;;
    --id) ID=${2:?--id demande un identifiant}; shift 2 ;;
    --garder) GARDER=1; shift ;;
    *) if [ "$COMMANDE" = nettoyer ] && [ -z "$ID" ]; then ID=$1; shift; else echec "argument inconnu : $1"; fi ;;
  esac
done

case $COMMANDE in
  repeter)
    [ -n "$SOURCE" ] || echec "--source est obligatoire"
    trap fin EXIT
    repeter "$SOURCE"
    ;;
  verifier)
    [ -n "$SOURCE" ] && [ -n "$CIBLE" ] || echec "--source et --cible sont obligatoires"
    verifier "$SOURCE" "$CIBLE"
    ;;
  nettoyer)
    [ -n "$ID" ] || echec "nettoyer demande un identifiant"
    nettoyer "$ID"
    ;;
  *) echec "usage : repeter --source C [--garder] | verifier --source C --cible C | nettoyer ID" ;;
esac
