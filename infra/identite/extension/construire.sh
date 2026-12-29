#!/usr/bin/env bash
# Construit l'extension Keycloak de SouverainNet contre les bibliothèques EXACTES de l'image figée
# (versions.lock) : aucune dépendance téléchargée. Sortie : build/keycloak/souverainnet-keycloak.jar.
set -euo pipefail
cd "$(dirname "$0")/../../.."
# Réseau sans accès à quay.io : SOUVERAIN_KEYCLOAK_IMAGE désigne l'image locale de infra/dev/keycloak-local.sh (même version).
IMAGE=${SOUVERAIN_KEYCLOAK_IMAGE:-$(awk '/^\[keycloak\]/{f=1;next} /^\[/{f=0} f&&$1=="image"{i=$3} f&&$1=="empreinte"{e=$3} END{print i"@"e}' versions.lock)}
T=$(mktemp -d)
trap 'rm -rf "$T"; docker rm -f "souverain-kc-lib-$$" >/dev/null 2>&1 || true' EXIT
docker create --name "souverain-kc-lib-$$" "$IMAGE" >/dev/null
docker cp "souverain-kc-lib-$$:/opt/keycloak/lib/lib/main/." "$T/lib/" >/dev/null
S=infra/identite/extension/src/main
mkdir -p "$T/classes" build/keycloak
javac --release 21 -Xlint:all -Werror -cp "$T/lib/*" -d "$T/classes" $(find "$S/java" -name '*.java') 2>&1 | grep -v '^Picked up' || true
test -f "$T/classes/souverainnet/keycloak/FormulaireTemporiseFabrique.class"
cp -r "$S/resources/." "$T/classes/"
# Archive reproductible : dates fixées.
(cd "$T/classes" && find . -exec touch -d '2026-01-01T00:00:00Z' {} + && jar --create --date=2026-01-01T00:00:00Z --file "$OLDPWD/build/keycloak/souverainnet-keycloak.jar" .)
sha256sum build/keycloak/souverainnet-keycloak.jar
# Essais de la politique (horloge et magasin maîtrisés) : « construire.sh --essais ».
if [ "${1:-}" = "--essais" ]; then
  mkdir -p "$T/essais"
  javac --release 21 -Xlint:all -Werror -cp "$T/classes:$T/lib/*" -d "$T/essais" infra/identite/extension/src/test/java/souverainnet/keycloak/*.java 2>&1 | grep -v '^Picked up' || true
  java -cp "$T/classes:$T/essais:$T/lib/*" -ea souverainnet.keycloak.TemporisationEssai 2>&1 | grep -v '^Picked up'
fi
