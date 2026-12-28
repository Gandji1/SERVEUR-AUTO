#!/bin/sh
# OBS-05 : produit le rapport mensuel de disponibilité par classe (fenêtre de 30 jours) dans un fichier daté
# `rapport-AAAA-MM.md` (UTC), écrit d'un bloc : une panne de Prometheus ne laisse ni fichier vide ni rapport tronqué.
# Lancé par la minuterie systemd `rapport-mensuel.timer` ; le calcul est celui de rapport_mensuel.py, inchangé.
# Variables : SOUVERAIN_PROMETHEUS_URL (adresse de Prometheus), SOUVERAIN_RAPPORTS_DIR (dossier existant des rapports).
set -eu
ici=$(cd "$(dirname "$0")" && pwd)
url=${SOUVERAIN_PROMETHEUS_URL:?SOUVERAIN_PROMETHEUS_URL requise}
dest=${SOUVERAIN_RAPPORTS_DIR:?SOUVERAIN_RAPPORTS_DIR requise}
mois=$(date -u +%Y-%m)
tmp=$(mktemp "$dest/.rapport-$mois.XXXXXX")
trap 'rm -f "$tmp"' EXIT
python3 -I "$ici/rapport_mensuel.py" --prometheus "$url" --fenetre 30d >"$tmp"
chmod 0644 "$tmp"
mv "$tmp" "$dest/rapport-$mois.md"
