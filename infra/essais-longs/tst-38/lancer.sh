#!/usr/bin/env bash
# TST-38 (AUT-15, AUT-17, erratum E-29 pt 5) — lancement de l'essai de 72 h RÉELLES, source de temps coupée. NON EXÉCUTÉ : l'essai exige le
# banc d'essais longs (matériel, E-10) ; ce script ne simule rien (ENG-07) : il contrôle les préconditions et fige t0.
# Usage : lancer.sh   (variables : SOUVERAIN_JOURNAL_URL, TST38_DONNEES = répertoire des relevés, défaut ./releves-tst-38)
set -euo pipefail
ICI="$(cd "$(dirname "$0")" && pwd)"
D="${TST38_DONNEES:-./releves-tst-38}"
: "${SOUVERAIN_JOURNAL_URL:?SOUVERAIN_JOURNAL_URL requis (lecture du journal d audit du banc)}"
mkdir -p "$D"
if [ -e "$D/debut.txt" ]; then
  echo "essai déjà lancé ($(cat "$D/debut.txt")) : toute reprise invalide l'essai (E-10 pt 4) ; archiver $D et recommencer" >&2
  exit 1
fi
command -v node >/dev/null || { echo "node absent" >&2; exit 1; }
[ -f "$ICI/../../../apps/api/dist/outils/compte-rendu-autonomie.js" ] || { echo "plan de contrôle non compilé (tsc -b)" >&2; exit 1; }
# Précondition : le journal du banc est joignable (un compte rendu à blanc répond « non vérifié », code 3, ou 1).
t="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
set +e
node "$ICI/../../../apps/api/dist/outils/compte-rendu-autonomie.js" --debut "$t" --fin "$(date -u -d '+1 second' +%Y-%m-%dT%H:%M:%SZ)" --pannes 0 >/dev/null
rc=$?
set -e
[ "$rc" -eq 2 ] && { echo "journal d'audit illisible (SOUVERAIN_JOURNAL_URL) : essai non lancé" >&2; exit 1; }
echo "$t" > "$D/debut.txt"
cat <<TXT
t0 = $t (UTC), figé dans $D/debut.txt. Protocole E-29 pt 5, À FAIRE PAR L'EXPLOITANT sur le banc (matériel : non vérifié ici) :
  1. couper le GNSS ET le temps de la grappe à t0 (geste matériel) ; le plan de contrôle écrit alors « automatique.source_perdue » au journal ;
  2. charge PRF-01 pendant 72 h ; injecter UNE panne simple toutes les 24 h (t0+24 h, +48 h, +72 h) ; noter leur nombre dans $D/pannes.txt ;
  3. AUCUNE intervention humaine sur le banc (toute écriture d'une session oidc: ou geste non prévu invalide l'essai) ;
  4. à t0 + 72 h : releve.sh  (compte rendu d'autonomie, code 0 = atteint, 1 = non atteint, 3 = non vérifié).
TXT
