#!/usr/bin/env bash
# Construit l'image de la passerelle (T2-05). Usage : construire.sh [étiquette]. Derrière le mandataire de
# l'environnement, le bundle de certificats est passé en secret de construction (jamais écrit dans l'image).
# Les empreintes h1: des modules viennent de versions.lock et sont comparées à celles du binaire construit.
set -euo pipefail
cd "$(dirname "$0")"
etiquette=${1:-souverain-passerelle:essai}
bundle=${SOUVERAIN_CA_BUNDLE:-/root/.ccr/ca-bundle.crt}
verrou=${VERSIONS_LOCK:-../../versions.lock}
secret=()
if [ -r "$bundle" ]; then secret=(--secret "id=ca,src=$bundle"); fi
h1() { awk -v s="[$1]" '$0 == s { d = 1; next } /^\[/ { d = 0 } d && $1 == "empreinte" { print $3; exit }' "$verrou"; }
DOCKER_BUILDKIT=1 docker build "${secret[@]}" \
  --build-arg "H1_CORAZA=$(h1 coraza-caddy)" \
  --build-arg "H1_POWERDNS=$(h1 caddy-dns-powerdns)" \
  --build-arg "H1_RATELIMIT=$(h1 caddy-ratelimit)" \
  -t "$etiquette" .
