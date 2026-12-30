#!/bin/sh
# SouverainNet : installateur léger pour macOS. Un seul fichier ; aucune autre dépendance que les outils du système :
# curl, shasum, installer, pkgutil.
#
#   sh installer-macos.sh [--oui] [--hors-ligne [FICHIER]] [--aide]
#
# Il télécharge LE paquet .pkg de l'agent depuis la plateforme du MOA (adresse incrustée ci-dessous, jamais une autre),
# vérifie son SHA-256 AVANT toute exécution (somme différente : refus net, rien n'est installé), puis l'installe avec
# l'outil `installer` du système. Il n'installe rien d'autre et n'active pas le client (INV-03). Rejouer = même état.
# Hors ligne : le paquet déjà présent à côté de ce script (clé USB, partage local, QR de repli) est vérifié par la même somme.
# Mise à jour : paquets signés avec retour arrière (CLI-11). Désinstallation : sudo /usr/local/lib/souverain-agent/desinstaller.sh
# (rétablit l'état antérieur, CLI-10).
#
# Les sept valeurs ci-dessous sont incrustées à la publication (clients/agent/installateur-leger/publier.sh) : aucune clé,
# aucun secret. Tant qu'elles ne sont pas renseignées, ce script refuse d'agir.
URL_PAQUET='@URL@'
SOMME_PAQUET='@SOMME@'
TAILLE_PAQUET='@TAILLE@'
NOM_PAQUET='@NOM@'
VERSION_PAQUET='@VERSION@'
TYPE_PAQUET='@TYPE@'
ARCH_PAQUET='@ARCH@'
HTTP_ESSAI='non'

set -eu
umask 077
PATH=$PATH:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
AGENT=/usr/local/lib/souverain-agent/souverain-agent
IDENTIFIANT=net.souverain.agent
refus() { code=$1; shift; echo "SouverainNet : REFUS : $*" >&2; exit "$code"; }
aide() { sed -n '2,9p' "$0" >&2; exit 2; }

OUI=non HORS_LIGNE=non LOCAL=''
while [ $# -gt 0 ]; do
  case $1 in
    --oui) OUI=oui ;;
    --hors-ligne) HORS_LIGNE=oui; if [ $# -gt 1 ] && [ "${2#-}" = "$2" ]; then LOCAL=$2; shift; fi ;;
    --aide | -h | --help) aide ;;
    *) refus 2 "option inconnue : $1 (sh $0 --aide)" ;;
  esac
  shift
done

# 1. Valeurs incrustées : sans elles, rien ne se fait (installateur générique non publié).
case $URL_PAQUET in
  https://*) ;;
  http://*) [ "$HTTP_ESSAI" = oui ] || refus 3 "adresse non sécurisée dans cet installateur (https exigé)" ;;
  *) refus 3 "installateur non publié : l'adresse du paquet n'est pas renseignée (voir LISEZMOI-UTILISATEUR.md)" ;;
esac
case $SOMME_PAQUET in
  *[!0-9a-f]* | '') refus 3 "installateur non publié : somme SHA-256 absente" ;;
esac
[ "${#SOMME_PAQUET}" -eq 64 ] || refus 3 "installateur non publié : somme SHA-256 invalide"
case $NOM_PAQUET$VERSION_PAQUET$TAILLE_PAQUET in *[!A-Za-z0-9._-]* | '') refus 3 "installateur non publié : valeurs incrustées invalides" ;; esac
[ "$TYPE_PAQUET" = pkg ] || refus 3 "installateur non publié : type invalide"

# 2. Système et architecture.
[ "$(uname -s)" = Darwin ] || refus 4 "cet installateur est pour macOS ; utilisez celui de votre système"
case $(uname -m) in x86_64) ARCH=amd64 ;; arm64) ARCH=arm64 ;; *) refus 4 "architecture $(uname -m) non prise en charge" ;; esac
[ "$ARCH" = "$ARCH_PAQUET" ] || refus 4 "ce paquet est pour $ARCH_PAQUET et cette machine est $ARCH : utilisez l'installateur de votre architecture"

# 3. Idempotence : même version déjà là = rien à faire ; version plus récente = refus.
if INSTALLE=$(pkgutil --pkg-info "$IDENTIFIANT" 2>/dev/null | sed -n 's/^version: //p') && [ -n "$INSTALLE" ]; then
  if [ "$INSTALLE" = "$VERSION_PAQUET" ]; then echo "SouverainNet : déjà installé (version $INSTALLE) : rien à faire."; exit 0; fi
  PLUS_RECENT=$(printf '%s\n%s\n' "$INSTALLE" "$VERSION_PAQUET" | sort -t. -k1,1n -k2,2n -k3,3n | tail -1)
  [ "$PLUS_RECENT" != "$INSTALLE" ] || refus 6 "la version $INSTALLE, plus récente, est déjà installée"
fi

# 4. Droits : le téléchargement se fait sans privilège ; seul le geste d'installation en demande.
SUDO=''
if [ "$(id -u)" -ne 0 ]; then
  command -v sudo >/dev/null 2>&1 || refus 7 "il faut les droits d'administration : relancez en administrateur"
  SUDO=sudo
fi

# 5. Accord de la personne : jamais d'installation sans confirmation visible (CLI-19).
echo "SouverainNet : installer l'agent $VERSION_PAQUET ($NOM_PAQUET)"
echo "  source : $URL_PAQUET"
echo "  somme  : $SOMME_PAQUET (vérifiée avant toute installation)"
if [ "$OUI" != oui ]; then
  [ -t 0 ] || refus 8 "aucune confirmation possible (pas de terminal) : relancez avec --oui si vous êtes d'accord"
  printf 'Continuer ? [o/N] '
  read -r REP || REP=''
  case $REP in o | O | oui | OUI | y | Y | yes) ;; *) refus 8 "annulé : rien n'a été installé" ;; esac
fi

TMP=$(mktemp -d "${TMPDIR:-/tmp}/souverain.XXXXXX")
trap 'rm -rf "$TMP"' EXIT
trap 'exit 130' INT TERM HUP
PAQUET=$TMP/$NOM_PAQUET

# 6. Le paquet : à côté du script (hors ligne) ou téléchargé de l'adresse incrustée, sans suivre aucune redirection.
if [ -z "$LOCAL" ]; then
  VOISIN=$(dirname "$0")/$NOM_PAQUET
  if [ -f "$VOISIN" ]; then LOCAL=$VOISIN; fi
fi
if [ -n "$LOCAL" ]; then
  [ -f "$LOCAL" ] || refus 9 "paquet hors ligne introuvable : $LOCAL"
  echo "SouverainNet : paquet local : $LOCAL"
  cp "$LOCAL" "$PAQUET"
else
  [ "$HORS_LIGNE" != oui ] || refus 9 "mode hors ligne : $NOM_PAQUET n'est pas à côté du script (ni indiqué)"
  echo "SouverainNet : téléchargement..."
  PROTO=https; [ "${URL_PAQUET#https://}" != "$URL_PAQUET" ] || PROTO=http
  curl -q -fsS --proto "=$PROTO" --max-redirs 0 --connect-timeout 30 --max-time 1800 --max-filesize "$TAILLE_PAQUET" -o "$PAQUET" -- "$URL_PAQUET" || refus 9 "téléchargement impossible (réseau, adresse ou taille) ; hors ligne : placez $NOM_PAQUET à côté du script"
fi

# 7. Vérification AVANT toute exécution : SHA-256. Une différence efface le fichier et arrête tout.
if command -v shasum >/dev/null 2>&1; then REEL=$(shasum -a 256 "$PAQUET" | cut -d' ' -f1)
elif command -v openssl >/dev/null 2>&1; then REEL=$(openssl dgst -sha256 "$PAQUET" | sed 's/^.*= //')
else refus 9 "aucun outil de somme (shasum, openssl) : rien n'est installé"; fi
if [ "$REEL" != "$SOMME_PAQUET" ]; then
  rm -f "$PAQUET"
  refus 5 "SOMME FAUSSE : le paquet n'est pas celui que le MOA a publié (attendu $SOMME_PAQUET, reçu $REEL). Rien n'a été installé."
fi
chmod 0444 "$PAQUET"
echo "SouverainNet : somme conforme."

# 8. Installation par l'outil du système (une seule opération ; l'état antérieur se rétablit à la désinstallation).
$SUDO installer -pkg "$PAQUET" -target / || refus 10 "installer a refusé le paquet : rien d'autre n'a été modifié"
if [ -x "$AGENT" ] && [ "$("$AGENT" version 2>/dev/null || true)" = "$VERSION_PAQUET" ]; then
  echo "SouverainNet : agent $VERSION_PAQUET installé, NON activé (INV-03). L'activation demande votre accord : sudo $AGENT activer"
else
  refus 10 "l'agent installé n'annonce pas la version $VERSION_PAQUET : vérifiez avec $AGENT version"
fi
