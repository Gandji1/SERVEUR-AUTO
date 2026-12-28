#!/bin/sh
# Source de mesure d'essai (banc d'autonomie) : fixe la valeur d'UNE série complète servie par « sources ».
# Usage (dans le conteneur) : sh /mesure.sh '<série avec étiquettes>' <valeur>. La valeur est ÉCRITE, non mesurée : elle prouve le
# chemin de collecte et de calcul, jamais un capteur, un onduleur, une batterie ou un groupe réels.
set -eu
f=/www/metrics
{ grep -vF "$1 " "$f" || true; printf '%s %s\n' "$1" "$2"; } > "$f.tmp"
mv "$f.tmp" "$f"
