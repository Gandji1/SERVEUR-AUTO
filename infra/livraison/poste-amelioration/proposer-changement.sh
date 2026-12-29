#!/usr/bin/env bash
# Dépose une PROPOSITION de changement auprès de la plateforme avec le jeton du poste d'amélioration.
# Une proposition n'applique RIEN : elle crée un changement « demandé » (origine : poste d'amélioration) que des humains
# évaluent, essaient en préproduction, approuvent (une autre personne que le demandeur) puis déclenchent. Le correctif
# lui-même (branche, correctif, archive) voyage par le dépôt de code ; la proposition en porte l'EMPREINTE SHA-256.
#
#   SOUVERAIN_API_URL, SOUVERAIN_POSTE_JETON_FICHIER ou SOUVERAIN_POSTE_JETON : voir recuperer-diagnostic.sh
#
# Usage : proposer-changement.sh --titre TEXTE --description-fichier FICHIER --cible CIBLE --contenu FICHIER
#                                [--diagnostic-fichier diagnostic-….json | --diagnostic-empreinte sha256:…]
#   CIBLE : application | parametre | manifeste | infrastructure
#   --contenu : le correctif proposé (fichier de différences, archive) dont l'empreinte identifie la proposition.
# Rejouer la même commande ne crée pas de doublon (clé d'idempotence déduite du titre, de la cible et de l'empreinte).
set -euo pipefail
export LC_ALL=C
ICI=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=commun.sh
. "$ICI/commun.sh"

TITRE= DESC= CIBLE= CONTENU= DIAGF= DIAGE=
while [ $# -gt 0 ]; do
  case "$1" in
    --titre) TITRE=${2:-}; shift 2 ;;
    --description-fichier) DESC=${2:-}; shift 2 ;;
    --cible) CIBLE=${2:-}; shift 2 ;;
    --contenu) CONTENU=${2:-}; shift 2 ;;
    --diagnostic-fichier) DIAGF=${2:-}; shift 2 ;;
    --diagnostic-empreinte) DIAGE=${2:-}; shift 2 ;;
    -h | --help) sed -n '2,14p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "option inconnue : $1 (voir --help)" 2 ;;
  esac
done
[ -n "$TITRE" ] && [ -n "$DESC" ] && [ -n "$CIBLE" ] && [ -n "$CONTENU" ] || die "--titre, --description-fichier, --cible et --contenu sont requis (voir --help)" 2
case "$CIBLE" in application | parametre | manifeste | infrastructure) ;; *) die "cible inconnue : $CIBLE" 2 ;; esac
[ -r "$DESC" ] || die "description illisible : $DESC" 2
[ -r "$CONTENU" ] || die "contenu illisible : $CONTENU" 2
if [ -n "$DIAGF" ]; then
  [ -r "${DIAGF%.json}.empreinte" ] || die "pas d'empreinte à côté de $DIAGF (récupérez le diagnostic avec recuperer-diagnostic.sh)" 2
  DIAGE=$(tr -d '[:space:]' <"${DIAGF%.json}.empreinte")
fi
[ -z "$DIAGE" ] || [[ "$DIAGE" =~ ^sha256:[0-9a-f]{64}$ ]] || die "empreinte de diagnostic mal formée" 2
command -v curl >/dev/null || die "curl absent" 2
command -v python3 >/dev/null || die "python3 absent" 2
command -v sha256sum >/dev/null || die "sha256sum absent" 2
charger_acces

EMPREINTE="sha256:$(sha256sum "$CONTENU" | cut -d' ' -f1)"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
umask 077
python3 -I - "$TITRE" "$DESC" "$CIBLE" "$EMPREINTE" "$DIAGE" "$TMP/corps.json" "$TMP/cle" <<'PY'
import json, sys, uuid
titre, desc, cible, empreinte, diag, corps, cle = sys.argv[1:8]
d = {"titre": titre, "description": open(desc, encoding="utf-8").read().strip(), "cible": cible, "empreinte": empreinte}
if diag:
    d["diagnosticEmpreinte"] = diag
json.dump(d, open(corps, "w", encoding="utf-8"), ensure_ascii=False)
open(cle, "w").write(str(uuid.uuid5(uuid.NAMESPACE_URL, "souverainnet-poste:" + titre + "|" + cible + "|" + empreinte)))
PY
CODE=$(appeler POST /poste/propositions "$TMP/reponse.json" "$TMP/corps.json" "$(cat "$TMP/cle")")
if [ "$CODE" != 201 ]; then
  echo "ERREUR : l'API répond $CODE :" >&2
  cat "$TMP/reponse.json" >&2 || true
  echo >&2
  case "$CODE" in
    401) die "jeton refusé : absent, expiré ou révoqué." 4 ;;
    403) die "ce jeton n'a pas la portée de proposition (poste:proposer)." 4 ;;
    400 | 422) die "proposition refusée : corrigez-la d'après le message ci-dessus." 5 ;;
    *) die "échec du dépôt." 5 ;;
  esac
fi
python3 -I - "$TMP/reponse.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1], encoding="utf-8"))
print("Proposition déposée : changement %s, état %s, origine %s." % (r["changementId"], r["etat"], r["origine"]))
print(r["suite"])
PY
echo "Empreinte du contenu proposé : $EMPREINTE"
