# Fonctions communes du poste d'amélioration (sourcé par les scripts voisins ; ne s'exécute pas seul).
# Aucune valeur secrète n'est écrite ici : le jeton vient de l'environnement ou d'un fichier de droits 0600, il n'est
# jamais passé en argument (visible dans `ps`) ni affiché.

die() { echo "ERREUR : $*" >&2; exit "${2:-1}"; }

# Lit l'adresse de l'API et le jeton de poste ; contrôle leur forme AVANT tout envoi.
charger_acces() {
  API=${SOUVERAIN_API_URL:-}
  [ -n "$API" ] || die "SOUVERAIN_API_URL absente (adresse de l'API de la plateforme, sans « /api/v1 » ; voir LISEZMOI.md)" 2
  API=${API%/}
  case "$API" in
    https://*) PROTOS='=https' ;;
    http://127.0.0.1* | http://localhost* | http://\[::1\]*) PROTOS='=http' ;;
    http://*) [ "${SOUVERAIN_POSTE_ADMETTRE_HTTP:-}" = oui ] || die "adresse en http hors machine locale refusée : le jeton circulerait en clair (SOUVERAIN_POSTE_ADMETTRE_HTTP=oui pour un banc d'essai)" 2
      PROTOS='=http' ;;
    *) die "SOUVERAIN_API_URL doit commencer par https://" 2 ;;
  esac
  JETON=${SOUVERAIN_POSTE_JETON:-}
  if [ -n "${SOUVERAIN_POSTE_JETON_FICHIER:-}" ]; then
    [ -r "$SOUVERAIN_POSTE_JETON_FICHIER" ] || die "fichier de jeton illisible : $SOUVERAIN_POSTE_JETON_FICHIER" 2
    local mode
    mode=$(stat -c %a "$SOUVERAIN_POSTE_JETON_FICHIER")
    case "$mode" in 400 | 600) ;; *) die "le fichier de jeton doit être en mode 0600 (il est en $mode) : chmod 600 …" 2 ;; esac
    JETON=$(tr -d '[:space:]' <"$SOUVERAIN_POSTE_JETON_FICHIER")
  fi
  [ -n "$JETON" ] || die "aucun jeton : SOUVERAIN_POSTE_JETON_FICHIER (recommandé) ou SOUVERAIN_POSTE_JETON" 2
  [[ "$JETON" =~ ^pst_[0-9a-f]{72}$ ]] || die "ce n'est pas un jeton de poste d'amélioration (forme pst_ + 72 caractères hexadécimaux attendue)" 2
}

# appeler METHODE CHEMIN SORTIE [CORPS_FICHIER] [CLE_IDEMPOTENCE] : écrit la réponse dans SORTIE, retourne le code HTTP.
# Le jeton passe par l'entrée standard de curl (-K -), jamais par la ligne de commande.
appeler() {
  local methode=$1 chemin=$2 sortie=$3 corps=${4:-} cle=${5:-}
  local args=(--silent --show-error --max-time 120 --proto "$PROTOS" --proto-redir "$PROTOS" --request "$methode"
    --header 'Accept: application/json' --dump-header "$sortie.entetes" --output "$sortie" --write-out '%{http_code}')
  if [ -n "$corps" ]; then
    args+=(--header 'Content-Type: application/json' --data-binary "@$corps")
  fi
  [ -z "$cle" ] || args+=(--header "Idempotency-Key: $cle")
  printf 'header = "Authorization: Bearer %s"\n' "$JETON" | curl -K - "${args[@]}" "$API/api/v1$chemin"
}

entete() { # fichier_entetes nom : valeur de l'en-tête (la valeur peut contenir des « : »)
  awk -v n="$(printf '%s' "$2" | tr 'A-Z' 'a-z')" '{ i = index($0, ":"); if (i > 0 && tolower(substr($0, 1, i - 1)) == n) { v = substr($0, i + 1); sub(/^[ \t]+/, "", v); sub(/\r$/, "", v); print v; exit } }' "$1"
}
