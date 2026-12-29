#!/usr/bin/env bash
# Récupère, avec le jeton du poste d'amélioration, l'état de la plateforme SANS aucun secret, et l'enregistre dans un
# dossier local : le paquet de diagnostic (par défaut), l'état résumé ou le journal des changements.
#
#   SOUVERAIN_API_URL             adresse de l'API (https://…, sans /api/v1)
#   SOUVERAIN_POSTE_JETON_FICHIER fichier (mode 0600) qui contient le jeton « pst_… » délivré par le MOA   [recommandé]
#   SOUVERAIN_POSTE_JETON         le jeton lui-même (évitez : il reste dans l'historique de l'interpréteur)
#
# Usage : recuperer-diagnostic.sh [--ressource diagnostic|etat|changements] [--sortie DOSSIER]
# Le paquet de diagnostic porte l'empreinte SHA-256 de son contenu canonique ; elle est recalculée ICI et comparée à celle
# du serveur. Le poste n'a qu'un droit de lecture : ce script ne modifie rien sur la plateforme.
set -euo pipefail
export LC_ALL=C
ICI=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=commun.sh
. "$ICI/commun.sh"

RESSOURCE=diagnostic
SORTIE=./diagnostics
while [ $# -gt 0 ]; do
  case "$1" in
    --ressource) RESSOURCE=${2:-}; shift 2 ;;
    --sortie) SORTIE=${2:-}; shift 2 ;;
    -h | --help) sed -n '2,13p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "option inconnue : $1 (voir --help)" 2 ;;
  esac
done
case "$RESSOURCE" in diagnostic | etat | changements) ;; *) die "ressource inconnue : $RESSOURCE" 2 ;; esac
command -v curl >/dev/null || die "curl absent" 2
command -v python3 >/dev/null || die "python3 absent" 2
charger_acces

umask 077
mkdir -p "$SORTIE"
HORO=$(date -u +%Y%m%dT%H%M%SZ)
FICHIER=$SORTIE/$RESSOURCE-$HORO.json
CODE=$(appeler GET "/poste/$RESSOURCE" "$FICHIER")
if [ "$CODE" != 200 ]; then
  echo "ERREUR : l'API répond $CODE :" >&2
  cat "$FICHIER" >&2 || true
  echo >&2
  rm -f "$FICHIER" "$FICHIER.entetes"
  case "$CODE" in
    401) die "jeton refusé : absent, expiré ou révoqué. Demandez-en un nouveau au MOA." 4 ;;
    403) die "ce jeton n'a pas la portée de lecture (poste:lire)." 4 ;;
    *) die "échec de la récupération." 5 ;;
  esac
fi
if [ "$RESSOURCE" = diagnostic ]; then
  ANNONCEE=$(entete "$FICHIER.entetes" x-diagnostic-empreinte)
  CALCULEE=$(python3 -I - "$FICHIER" <<'PY'
import hashlib, json, sys
def canon(v):
    if v is None or isinstance(v, (bool, int, str)) or isinstance(v, float):
        return json.dumps(v, ensure_ascii=False)
    if isinstance(v, list):
        return "[" + ",".join(canon(x) for x in v) + "]"
    return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + canon(v[k]) for k in sorted(v)) + "}"
d = json.load(open(sys.argv[1], encoding="utf-8"))
print("sha256:" + hashlib.sha256(canon(d).encode("utf-8")).hexdigest())
PY
)
  [ -n "$ANNONCEE" ] || die "le serveur n'a pas annoncé d'empreinte : paquet non fiable" 3
  [ "$ANNONCEE" = "$CALCULEE" ] || die "empreinte NON concordante (serveur $ANNONCEE, calculée $CALCULEE) : paquet altéré ou incomplet, ne pas l'utiliser" 3
  printf '%s\n' "$ANNONCEE" >"${FICHIER%.json}.empreinte"
  echo "Empreinte : $ANNONCEE (concordante)"
fi
rm -f "$FICHIER.entetes"
echo "Enregistré : $FICHIER"
