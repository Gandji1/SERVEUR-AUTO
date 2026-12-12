#!/usr/bin/env bash
# Construit l'image de la passerelle (T2-05). Usage : construire.sh [étiquette]. Derrière le mandataire de
# l'environnement, le bundle de certificats est passé en secret de construction (jamais écrit dans l'image).
set -euo pipefail
cd "$(dirname "$0")"
etiquette=${1:-souverain-passerelle:essai}
bundle=${SOUVERAIN_CA_BUNDLE:-/root/.ccr/ca-bundle.crt}
secret=()
if [ -r "$bundle" ]; then secret=(--secret "id=ca,src=$bundle"); fi
DOCKER_BUILDKIT=1 docker build "${secret[@]}" -t "$etiquette" .
