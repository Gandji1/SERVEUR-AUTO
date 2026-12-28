#!/bin/sh
# Source de mesure d'essai (banc de supervision) : fixe la valeur d'une métrique servie par « sup-capteurs ».
# Usage (dans le conteneur) : sh /capteur.sh <métrique> <ressource> <valeur>. La valeur est écrite, non mesurée.
set -eu
f=/www/metrics
k="$1{ressource=\"$2\"}"
{ grep -vF "$k " "$f" || true; printf '%s %s\n' "$k" "$3"; } > "$f.tmp"
mv "$f.tmp" "$f"
