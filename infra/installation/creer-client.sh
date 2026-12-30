#!/usr/bin/env bash
# Crée un client (organisation) ET son jeton d'accès au portail en une étape (API-05), depuis le poste qui a le kubeconfig.
# Il exécute l'outil de l'API (apps/api/src/outils/creer-client.ts) DANS le pod de l'API : même code que l'API (aucune logique
# dupliquée), aucun identifiant de base de données sur ce poste. Le jeton est affiché UNE seule fois, sur ce terminal : ce script
# ne le capture ni ne l'écrit (sa sortie va droit au terminal) ; une sortie redirigée est refusée avant tout appel.
#
# Usage : creer-client.sh <identifiant> "<nom du client>" [--portees a,b,…] [--jours N] [--espace NOM] [--simuler]
#   identifiant   minuscules, chiffres et tirets, 2 à 63 caractères (devient l'identifiant de l'organisation)
#   --portees     défaut : applications:lire, applications:ecrire, taches:lire, domaines:lire, consommation:lire,
#                 sauvegardes:restaurer, sauvegardes:telecharger (portail : Applications, Sauvegardes, Données ; rien d'administratif)
#   --jours       durée du jeton, 1 à 366 (défaut 90)
#   --simuler     affiche ce qui serait fait ; n'appelle pas kubectl, ne crée rien
# Environnement : SOUVERAIN_KUBECTL (défaut « kubectl »), KUBECONFIG (lu par kubectl seul). Aucun secret en argument ni en variable.
# Codes de sortie : 0 · 2 usage · 8 API indisponible, kubectl absent, sortie redirigée · autre : refus de l'outil (identifiant pris…).
set -euo pipefail
export LC_ALL=C
ESPACE=souverain-controle
SIMULER=0
ARGS=()
usage() { sed -n '2,15p' "${BASH_SOURCE[0]}" >&2; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --espace) ESPACE=${2:-}; shift 2 || usage ;;
    --simuler) SIMULER=1; shift ;;
    -h | --help) usage ;;
    *) ARGS+=("$1"); shift ;;
  esac
done
[ "${#ARGS[@]}" -ge 2 ] || usage
[[ "$ESPACE" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || { echo "espace de noms invalide : « $ESPACE »" >&2; exit 2; }
[[ "${ARGS[0]}" =~ ^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$ ]] || { echo "identifiant invalide : « ${ARGS[0]} » (minuscules, chiffres, tirets, 2 à 63 caractères)" >&2; exit 2; }
KUBECTL=${SOUVERAIN_KUBECTL:-kubectl}
if [ "$SIMULER" = 1 ]; then
  echo "SIMULER : contrôlerait que le déploiement souverain-api de l'espace $ESPACE a une réplique prête (refus net, code 8, sinon)"
  echo "SIMULER : exécuterait dans le pod de l'API « node apps/api/dist/outils/creer-client.js ${ARGS[0]} … » : organisation + compte propriétaire de service + jeton, en une transaction"
  echo "SIMULER : afficherait le jeton UNE fois sur ce terminal ; rien n'est écrit sur ce poste (ni fichier, ni journal, ni historique)"
  exit 0
fi
[ -t 1 ] && [ -t 0 ] || { echo "REFUS : la création du jeton exige un terminal interactif (sortie non redirigée) : le jeton ne doit laisser aucune trace." >&2; exit 8; }
command -v "$KUBECTL" >/dev/null 2>&1 || { echo "kubectl introuvable : installez-le sur ce poste et posez le kubeconfig de la grappe (KUBECONFIG)" >&2; exit 8; }
n=$("$KUBECTL" -n "$ESPACE" get deployment souverain-api -o 'jsonpath={.status.readyReplicas}' 2>/dev/null) || n=""
[[ "$n" =~ ^[0-9]+$ ]] && [ "$n" -ge 1 ] || { echo "REFUS : souverain-api n'a aucune réplique prête dans l'espace $ESPACE (ou la grappe ne répond pas). Rien n'a été créé." >&2; exit 8; }
exec "$KUBECTL" -n "$ESPACE" exec -it deployment/souverain-api -- node apps/api/dist/outils/creer-client.js "${ARGS[@]}"
