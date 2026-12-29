#!/usr/bin/env bash
# Construit l'image de l'API ou du panneau sur la machine du MOA, et PRINTE son empreinte. Ne publie rien et ne signe
# rien : la chaîne de publication signée (T2-06) reste à part ; elle reprend l'image, la dépose dans le registre
# interne et la signe par la clé du MOA.
# Usage : construire.sh api|panneau [étiquette]    (étiquette par défaut : souverainnet/<cible>:essai)
# Reproductibilité : bases figées par empreinte (Dockerfile), dépendances par package-lock.json (npm ci), dates des
# fichiers ramenées à celle du commit (SOURCE_DATE_EPOCH, rewrite-timestamp). L'identité de l'image dépend donc du
# seul commit ; deux constructions du même commit sur une même version de Docker donnent la même empreinte (à
# confirmer sur la machine du MOA avec SOUVERAIN_SANS_CACHE=oui, deux fois, en comparant les empreintes).
# Arbre modifié (fichier suivi) : refusé, sauf SOUVERAIN_ARBRE_SALE=oui (l'empreinte ne se rattache plus à un commit).
# Derrière un mandataire TLS : le bundle de certificats est passé en secret de construction (jamais écrit dans l'image).
set -euo pipefail
cible=${1:-}
case "$cible" in api | panneau) ;; *)
  echo "usage : construire.sh api|panneau [étiquette]" >&2
  exit 2
  ;;
esac
etiquette=${2:-souverainnet/$cible:essai}
racine=$(cd "$(dirname "$0")/../.." && pwd)
cd "$racine"
dockerfile=infra/images/$cible/Dockerfile
verrou=${VERSIONS_LOCK:-versions.lock}

# Node : la version de l'étiquette du Dockerfile est celle de versions.lock [node] (ENG-01).
version_lock=$(awk '$0 == "[node]" { d = 1; next } /^\[/ { d = 0 } d && $1 == "version" { print $3; exit }' "$verrou")
version_dockerfile=$(sed -n 's#^ARG NODE=mirror.gcr.io/library/node:\([0-9.]*\)-slim@sha256:[0-9a-f]\{64\}$#\1#p' "$dockerfile")
if [ -z "$version_lock" ] || [ "$version_lock" != "$version_dockerfile" ]; then
  echo "version de Node : Dockerfile « $version_dockerfile », versions.lock « $version_lock » : écart refusé (ENG-01)" >&2
  exit 1
fi

if [ -n "$(git status --porcelain --untracked-files=no)" ] && [ "${SOUVERAIN_ARBRE_SALE:-}" != "oui" ]; then
  echo "arbre modifié : committer d'abord (SOUVERAIN_ARBRE_SALE=oui pour un essai non reproductible)" >&2
  exit 1
fi
revision=$(git rev-parse HEAD)
export SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct)}

bundle=${SOUVERAIN_CA_BUNDLE:-/root/.ccr/ca-bundle.crt}
secret=()
if [ -r "$bundle" ]; then secret=(--secret "id=ca,src=$bundle"); fi
# Mandataire de l'environnement, s'il y en a un : transmis comme arguments prédéfinis (non conservés dans l'image).
mandataire=()
for v in HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy; do
  if [ -n "${!v:-}" ]; then mandataire+=(--build-arg "$v=${!v}"); fi
done

# SOUVERAIN_SANS_CACHE=oui : reconstruit tout (contrôle de reproductibilité, plus lent).
sans_cache=()
if [ "${SOUVERAIN_SANS_CACHE:-}" = "oui" ]; then sans_cache=(--no-cache); fi

DOCKER_BUILDKIT=1 docker buildx build "${secret[@]}" "${mandataire[@]}" "${sans_cache[@]}" \
  --file "$dockerfile" \
  --build-arg "REVISION=$revision" --build-arg "SOURCE_DATE_EPOCH=$SOURCE_DATE_EPOCH" \
  --output "type=docker,name=$etiquette,rewrite-timestamp=true" \
  --provenance=false --sbom=false \
  .

empreinte=$(docker image inspect --format '{{.Id}}' "$etiquette")
mkdir -p build/images
printf '%s %s %s\n' "$etiquette" "$empreinte" "$revision" >"build/images/$cible.empreinte"
echo "image : $etiquette"
echo "empreinte : $empreinte"
echo "commit : $revision"
echo "non publiée, non signée (T2-06) ; fichier : build/images/$cible.empreinte"
