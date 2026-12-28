#!/usr/bin/env bash
# TST-38 — relevé de l'essai : compte rendu d'autonomie sur la fenêtre [t0, t0 + 72 h] (apps/api/src/outils/compte-rendu-autonomie.ts).
# Usage : releve.sh [--en-cours]   --en-cours : relevé INTERMÉDIAIRE (fenêtre [t0, maintenant]) : jamais « atteint », jamais une preuve.
# Code de sortie : 0 atteint ; 1 non atteint ; 3 non vérifié ; 2 usage. Le fichier produit est à signer (méthode D, E-29 « relevé signé »).
set -euo pipefail
ICI="$(cd "$(dirname "$0")" && pwd)"
D="${TST38_DONNEES:-./releves-tst-38}"
: "${SOUVERAIN_JOURNAL_URL:?SOUVERAIN_JOURNAL_URL requis}"
[ -f "$D/debut.txt" ] || { echo "essai non lancé (lancer.sh)" >&2; exit 2; }
debut="$(cat "$D/debut.txt")"
fin="$(date -u -d "$debut + 72 hours" +%Y-%m-%dT%H:%M:%SZ)"
sortie="$D/compte-rendu.json"
if [ "${1:-}" = "--en-cours" ]; then
  fin="$(date -u +%Y-%m-%dT%H:%M:%SZ)"; sortie="$D/compte-rendu-intermediaire.json"
elif [ "$(date -u +%s)" -lt "$(date -u -d "$fin" +%s)" ]; then
  echo "t0 + 72 h = $fin n'est pas atteint : essai en cours, rien à relever (utiliser --en-cours pour un point intermédiaire)" >&2
  exit 3
fi
args=(--debut "$debut" --fin "$fin")
[ -f "$D/pannes.txt" ] && args+=(--pannes "$(tr -dc '0-9' < "$D/pannes.txt")")
set +e
node "$ICI/../../../apps/api/dist/outils/compte-rendu-autonomie.js" "${args[@]}" > "$sortie"
rc=$?
set -e
echo "compte rendu : $sortie (code $rc : 0 atteint, 1 non atteint, 3 non vérifié)"
exit "$rc"
