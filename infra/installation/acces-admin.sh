#!/usr/bin/env bash
# Accès de l'administrateur au panneau, SANS exposition : tunnel local vers le Service `souverain-panneau` de la grappe.
# À lancer sur le poste qui a le kubeconfig de la grappe (INF-05, SEC-01 : le panneau n'est jamais public ; ADM-02, ADM-05).
#
# Usage : acces-admin.sh [--port N] [--espace NOM] [--simuler]
#   --port N       port local, 1024 à 65535 (défaut 8443). L'écoute est TOUJOURS sur 127.0.0.1 : aucune option ne l'élargit.
#   --espace NOM   espace de noms de la plateforme (défaut souverain-controle).
#   --simuler      affiche ce qui serait fait ; n'appelle ni kubectl ni le réseau, n'ouvre aucun port.
# Environnement : SOUVERAIN_KUBECTL (exécutable kubectl, défaut « kubectl »), SOUVERAIN_CURL (défaut « curl »), KUBECONFIG
# (lu par kubectl seul). Rien n'est lu ni écrit d'autre : aucun secret n'est demandé, affiché ni écrit ; le journal du tunnel
# est un fichier temporaire 0600 supprimé à la sortie.
# Codes de sortie : 0 tunnel fermé proprement (ou simulation) · 2 usage · 8 panneau ou API indisponible, kubectl absent,
# grappe injoignable, port déjà pris. Ctrl+C ferme le tunnel.
set -euo pipefail
export LC_ALL=C
PORT=8443
ESPACE=souverain-controle
SIMULER=0
usage() { sed -n '2,15p' "${BASH_SOURCE[0]}" >&2; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --port) PORT=${2:-}; shift 2 || usage ;;
    --espace) ESPACE=${2:-}; shift 2 || usage ;;
    --simuler) SIMULER=1; shift ;;
    -h | --help) usage ;;
    *) echo "argument inconnu : $1" >&2; usage ;;
  esac
done
[[ "$PORT" =~ ^[0-9]{4,5}$ ]] && [ "$PORT" -ge 1024 ] && [ "$PORT" -le 65535 ] || { echo "port invalide : « $PORT » (1024 à 65535 attendu)" >&2; exit 2; }
[[ "$ESPACE" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || { echo "espace de noms invalide : « $ESPACE »" >&2; exit 2; }
KUBECTL=${SOUVERAIN_KUBECTL:-kubectl}
CURL=${SOUVERAIN_CURL:-curl}
ADRESSE="http://127.0.0.1:$PORT/"

instructions() {
  cat <<TXT

Console d'administration ouverte sur CE poste : $ADRESSE  (écoute locale 127.0.0.1 seulement ; Ctrl+C pour fermer)

Connexion
  1. Keycloak (cas normal) : la console renvoie vers la page de connexion de la plateforme (second facteur, clé de sécurité).
     La connexion REVIENT à l'origine déclarée du panneau (le nom admin.<domaine>, en https) : depuis un tunnel local elle n'aboutit que
     si ce nom est joignable de ce poste (exposition durable, docs/exploitation/acces-administrateur.md §3). Sinon, le tunnel
     sert aux appels de l'API avec un jeton déjà obtenu (voir le §2 du même document).
  2. Keycloak indisponible : compte de secours scellé (docs/securite/secours.md §2). Trois détenteurs saisissent leur part dans
     POST ${ADRESSE}api/v1/secours/activation ; le jeton « sec_… » reçu ouvre une session de 1 heure, chaque requête est
     auditée et une alerte part aux astreintes. Ne tapez jamais une part dans ce terminal ni dans un fichier : ce script
     ne les lit pas et n'en affiche aucune.
TXT
}

if [ "$SIMULER" = 1 ]; then
  cat <<TXT
SIMULER : contrôlerait que le kubeconfig répond et que les déploiements souverain-panneau et souverain-api de l'espace $ESPACE ont au moins une réplique prête (refus net, code 8, sinon)
SIMULER : vérifierait que le port local $PORT est libre
SIMULER : ouvrirait « kubectl -n $ESPACE port-forward --address 127.0.0.1 service/souverain-panneau $PORT:8080 » (écoute 127.0.0.1 seulement)
SIMULER : sonderait ${ADRESSE}sante (attendu 200) et ${ADRESSE}api/v1/jobs (attendu 401 : l'API répond et refuse l'anonyme)
SIMULER : afficherait l'adresse locale et la marche à suivre pour la connexion, puis attendrait Ctrl+C
SIMULER : ne lit, n'affiche et n'écrit aucun secret
TXT
  instructions
  exit 0
fi

command -v "$KUBECTL" >/dev/null 2>&1 || { echo "kubectl introuvable : installez-le sur ce poste et posez le kubeconfig de la grappe (KUBECONFIG)" >&2; exit 8; }

pret() { # déploiement : nombre de répliques prêtes, 0 si illisible
  local n
  n=$("$KUBECTL" -n "$ESPACE" get deployment "$1" -o 'jsonpath={.status.readyReplicas}' 2>/dev/null) || n=""
  [[ "$n" =~ ^[0-9]+$ ]] || n=0
  echo "$n"
}
"$KUBECTL" -n "$ESPACE" get namespace "$ESPACE" >/dev/null 2>&1 || {
  echo "REFUS : la grappe ne répond pas, ou l'espace $ESPACE n'existe pas (kubeconfig, VPN, rôle plateforme installé ?). Rien n'a été ouvert." >&2
  exit 8
}
for d in souverain-panneau souverain-api; do
  if [ "$(pret "$d")" -lt 1 ]; then
    echo "REFUS : $d n'a aucune réplique prête dans l'espace $ESPACE (déploiement absent ou en échec). Rien n'a été ouvert." >&2
    echo "  Vérifier : $KUBECTL -n $ESPACE get pods ; ./installer verifier inventaire.yaml" >&2
    exit 8
  fi
done
if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then
  echo "REFUS : le port local $PORT est déjà pris ; choisissez-en un autre avec --port." >&2
  exit 8
fi

JOURNAL=$(mktemp)
chmod 0600 "$JOURNAL"
PID=""
fermer() {
  trap - EXIT INT TERM
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID" 2>/dev/null || true
    wait "$PID" 2>/dev/null || true
  fi
  rm -f "$JOURNAL"
}
trap 'fermer' EXIT
trap 'fermer; echo; echo "Tunnel fermé."; exit 0' INT TERM

"$KUBECTL" -n "$ESPACE" port-forward --address 127.0.0.1 service/souverain-panneau "$PORT:8080" >"$JOURNAL" 2>&1 &
PID=$!
for _ in $(seq 1 100); do
  kill -0 "$PID" 2>/dev/null || { echo "REFUS : le tunnel s'est arrêté aussitôt :" >&2; sed 's/^/  /' "$JOURNAL" >&2; exit 8; }
  if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then break; fi
  sleep 0.2
done
(exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null || { echo "REFUS : le tunnel n'a pas répondu à temps." >&2; exit 8; }

code() { "$CURL" -s -o /dev/null -w '%{http_code}' --max-time 10 "$1" 2>/dev/null || echo 000; }
if command -v "$CURL" >/dev/null 2>&1; then
  [ "$(code "${ADRESSE}sante")" = 200 ] || { echo "REFUS : le panneau ne répond pas 200 sur /sante par le tunnel." >&2; exit 8; }
  [ "$(code "${ADRESSE}api/v1/jobs")" = 401 ] || { echo "REFUS : l'API ne répond pas (401 attendu sur /api/v1/jobs sans jeton) par le tunnel." >&2; exit 8; }
  echo "Santé : panneau OK (/sante 200), API OK (refuse l'anonyme, 401)."
else
  echo "ALERTE : curl absent, la santé n'a pas été sondée par le tunnel (les déploiements sont prêts)." >&2
fi
instructions
wait "$PID" || true
echo "Le tunnel s'est arrêté." >&2
