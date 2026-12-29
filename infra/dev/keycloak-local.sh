#!/usr/bin/env bash
# Image Keycloak LOCALE pour les essais, quand quay.io est inaccessible (réseau restreint).
# Même version que versions.lock ([keycloak], 26.8.2), même programme : l'archive officielle de GitHub, dont la somme SHA-256
# est figée ci-dessous et la somme SHA-1 publiée par Keycloak est contrôlée. Ce n'est PAS l'image de production (ADR-27 : image
# quay.io figée par empreinte) : elle ne sert qu'aux essais, via SOUVERAIN_KEYCLOAK_IMAGE (tests/integration/keycloak-global.ts).
set -euo pipefail
VERSION=26.8.2
SHA256=dd124787283918bc597628887168333465ee2a811a389e0003569e52be7e487f
IMAGE="souverain-keycloak-local:${VERSION}"
RACINE=$(cd "$(dirname "$0")/../.." && pwd)
DOSSIER="$RACINE/build/keycloak-local"
ARCHIVE="$DOSSIER/keycloak-${VERSION}.tar.gz"
BASE="${KEYCLOAK_BASE_JAVA:-mirror.gcr.io/library/eclipse-temurin:21-jdk}"
mkdir -p "$DOSSIER"
if docker image inspect "$IMAGE" >/dev/null 2>&1; then echo "$IMAGE"; exit 0; fi
URL="https://github.com/keycloak/keycloak/releases/download/${VERSION}/keycloak-${VERSION}.tar.gz"
if [ ! -f "$ARCHIVE" ]; then curl -fsSL -o "$ARCHIVE" "$URL"; fi
echo "$SHA256  $ARCHIVE" | sha256sum -c - >&2 || { rm -f "$ARCHIVE"; echo "somme SHA-256 de l'archive Keycloak incorrecte : refus" >&2; exit 5; }
PUBLIEE=$(curl -fsSL "$URL.sha1" | tr -d '[:space:]' | cut -c1-40)
[ "$(sha1sum "$ARCHIVE" | cut -d' ' -f1)" = "$PUBLIEE" ] || { echo "somme SHA-1 publiée par Keycloak différente : refus" >&2; exit 5; }
cat >"$DOSSIER/Dockerfile" <<D
FROM ${BASE}
COPY keycloak-${VERSION}.tar.gz /tmp/kc.tar.gz
RUN mkdir -p /opt/keycloak && tar -xzf /tmp/kc.tar.gz -C /opt/keycloak --strip-components=1 && rm /tmp/kc.tar.gz \\
 && chown -R 1000:1000 /opt/keycloak
ENV KC_HTTP_HOST=0.0.0.0
USER 1000
EXPOSE 8080
ENTRYPOINT ["/opt/keycloak/bin/kc.sh"]
D
docker build -q -t "$IMAGE" "$DOSSIER" >&2
echo "$IMAGE"
