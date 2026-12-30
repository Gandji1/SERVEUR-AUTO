#!/usr/bin/env bash
# Publication d'un installateur léger (poste du MOA) : prend UN paquet de l'agent et l'adresse où la plateforme le sert,
# et écrit l'installateur léger correspondant (quelques Kio), avec l'adresse, la somme SHA-256 et la taille du paquet
# INCRUSTÉES. Aucune clé, aucun secret : seules des valeurs publiques entrent dans l'installateur.
#
#   publier.sh <paquet> <url> [--sortie DOSSIER] [--essai-http] [--avec-paquet]
#
#   <paquet>  souverain-agent_X.Y.Z_amd64.deb | souverain-agent-X.Y.Z-1.x86_64.rpm | souverain-agent-X.Y.Z.msi
#             | souverain-agent-X.Y.Z-darwin-(amd64|arm64).pkg   (les paquets N3 d'un parc administré sont refusés : CLI-26)
#   <url>     https://<hôte>[:port]/<chemin>/<nom du paquet> : l'adresse de la PLATEFORME du MOA ; jamais d'identifiants dans
#             l'adresse, jamais d'adresse « http » (sauf --essai-http, pour un essai en laboratoire).
#   --sortie  dossier d'écriture (défaut : le dossier courant)
#   --avec-paquet  copie aussi le paquet dans le dossier : la plateforme le sert elle-même (GET /acces/installeurs/<paquet>)
#
# Résultat : installer-linux-deb.sh | installer-linux-rpm.sh | installer-windows.ps1 | installer-macos-<arch>.sh, plus
# SHA256SUMS (somme de chaque installateur écrit ici, à publier à côté pour qu'on puisse la comparer), et installeurs.json :
# l'inventaire (système, fichier, taille, SHA-256) que lit l'API quand SOUVERAIN_INSTALLEURS_DIR désigne ce dossier.
set -euo pipefail
export LC_ALL=C
ICI="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
die() { echo "publier : $*" >&2; exit 1; }

PAQUET="" URL="" SORTIE="." HTTP=non AVEC_PAQUET=non
while [ $# -gt 0 ]; do
  case "$1" in
    --sortie) [ $# -ge 2 ] || die "--sortie demande un dossier"; SORTIE="$2"; shift 2 ;;
    --essai-http) HTTP=oui; shift ;;
    --avec-paquet) AVEC_PAQUET=oui; shift ;;
    -h | --help) sed -n '2,17p' "${BASH_SOURCE[0]}" >&2; exit 2 ;;
    -*) die "option inconnue : $1" ;;
    *) if [ -z "$PAQUET" ]; then PAQUET="$1"; elif [ -z "$URL" ]; then URL="$1"; else die "argument en trop : $1"; fi; shift ;;
  esac
done
[ -n "$PAQUET" ] && [ -n "$URL" ] || die "usage : publier.sh <paquet> <url> [--sortie DOSSIER] [--essai-http]"
[ -f "$PAQUET" ] || die "paquet introuvable : $PAQUET"
NOM="$(basename "$PAQUET")"

# Le nom du paquet dit son type, sa version et son architecture ; tout autre nom (dont les paquets N3) est refusé.
if [[ "$NOM" =~ ^souverain-agent_([0-9]+\.[0-9]+\.[0-9]+)_amd64\.deb$ ]]; then TYPE=deb; ARCH=amd64; SORTIE_NOM=installer-linux-deb.sh; MODELE=installer-linux.sh
elif [[ "$NOM" =~ ^souverain-agent-([0-9]+\.[0-9]+\.[0-9]+)-1\.x86_64\.rpm$ ]]; then TYPE=rpm; ARCH=x86_64; SORTIE_NOM=installer-linux-rpm.sh; MODELE=installer-linux.sh
elif [[ "$NOM" =~ ^souverain-agent-([0-9]+\.[0-9]+\.[0-9]+)\.msi$ ]]; then TYPE=msi; ARCH=amd64; SORTIE_NOM=installer-windows.ps1; MODELE=installer-windows.ps1
elif [[ "$NOM" =~ ^souverain-agent-([0-9]+\.[0-9]+\.[0-9]+)-darwin-(amd64|arm64)\.pkg$ ]]; then TYPE=pkg; ARCH="${BASH_REMATCH[2]}"; SORTIE_NOM="installer-macos-$ARCH.sh"; MODELE=installer-macos.sh
else die "nom de paquet non reconnu : $NOM (attendus : souverain-agent_X.Y.Z_amd64.deb, souverain-agent-X.Y.Z-1.x86_64.rpm, souverain-agent-X.Y.Z.msi, souverain-agent-X.Y.Z-darwin-<amd64|arm64>.pkg ; les paquets N3 ne passent pas par un installateur léger)"; fi
VERSION="${BASH_REMATCH[1]}"

# L'adresse : celle de la plateforme du MOA, rien d'autre.
if [ "$HTTP" = oui ]; then RE='^https?://'; else RE='^https://'; fi
[[ "$URL" =~ $RE ]] || die "adresse refusée : https exigé (http seulement avec --essai-http, en laboratoire)"
[[ "$URL" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~%+=-]+)+$ ]] || die "adresse refusée : forme https://hôte[:port]/chemin/nom exigée (ni identifiants, ni paramètres, ni caractères spéciaux)"
[[ "$URL" != *..* ]] || die "adresse refusée : « .. » interdit"
[ "${URL##*/}" = "$NOM" ] || die "adresse refusée : elle doit se terminer par le nom du paquet ($NOM)"

SOMME="$(sha256sum "$PAQUET" | cut -d' ' -f1)"
TAILLE="$(stat -c %s "$PAQUET")"
[[ "$SOMME" =~ ^[0-9a-f]{64}$ ]] || die "somme illisible"
[ "$TAILLE" -gt 0 ] || die "paquet vide"

mkdir -p "$SORTIE"
SORTIE="$(cd "$SORTIE" && pwd)"
SOURCE="$ICI/$MODELE"
[ -f "$SOURCE" ] || die "modèle absent : $SOURCE"
CIBLE="$SORTIE/$SORTIE_NOM"
TMP="$(mktemp "$SORTIE/.installateur.XXXXXX")"
trap 'rm -f "$TMP"' EXIT
# Les valeurs ont été contrôlées ci-dessus (jeu de caractères restreint) : le remplacement ligne à ligne est sûr.
if [ "$TYPE" = msi ]; then
  sed -e "s|^\\\$UrlPaquet = .*|\$UrlPaquet = '$URL'|" -e "s|^\\\$SommePaquet = .*|\$SommePaquet = '$SOMME'|" \
    -e "s|^\\\$TaillePaquet = .*|\$TaillePaquet = '$TAILLE'|" -e "s|^\\\$NomPaquet = .*|\$NomPaquet = '$NOM'|" \
    -e "s|^\\\$VersionPaquet = .*|\$VersionPaquet = '$VERSION'|" -e "s|^\\\$TypePaquet = .*|\$TypePaquet = '$TYPE'|" \
    -e "s|^\\\$ArchPaquet = .*|\$ArchPaquet = '$ARCH'|" -e "s|^\\\$HttpEssai = .*|\$HttpEssai = '$HTTP'|" "$SOURCE" >"$TMP"
else
  sed -e "s|^URL_PAQUET=.*|URL_PAQUET='$URL'|" -e "s|^SOMME_PAQUET=.*|SOMME_PAQUET='$SOMME'|" \
    -e "s|^TAILLE_PAQUET=.*|TAILLE_PAQUET='$TAILLE'|" -e "s|^NOM_PAQUET=.*|NOM_PAQUET='$NOM'|" \
    -e "s|^VERSION_PAQUET=.*|VERSION_PAQUET='$VERSION'|" -e "s|^TYPE_PAQUET=.*|TYPE_PAQUET='$TYPE'|" \
    -e "s|^ARCH_PAQUET=.*|ARCH_PAQUET='$ARCH'|" -e "s|^HTTP_ESSAI=.*|HTTP_ESSAI='$HTTP'|" "$SOURCE" >"$TMP"
fi
# Contrôle de la sortie : les huit valeurs y sont, aucune n'est restée en modèle, et l'installateur tient dans moins d'un Mio.
for v in "$URL" "$SOMME" "$NOM"; do grep -qF -- "'$v'" "$TMP" || die "incrustation de « $v » échouée"; done
! grep -qE "'@(URL|SOMME|TAILLE|NOM|VERSION|TYPE|ARCH)@'" "$TMP" || die "une valeur est restée en modèle"
[ "$(stat -c %s "$TMP")" -lt 1048576 ] || die "installateur de plus d'un Mio : refusé"
chmod 0755 "$TMP"; [ "$TYPE" != msi ] || chmod 0644 "$TMP"
mv -f "$TMP" "$CIBLE"
trap - EXIT
# Somme de l'installateur : SHA256SUMS du dossier, mis à jour sans perdre les autres lignes.
( cd "$SORTIE"; { [ -f SHA256SUMS ] && grep -vF "  $SORTIE_NOM" SHA256SUMS || true; sha256sum "$SORTIE_NOM"; } | sort -k2 >SHA256SUMS.nouveau && mv -f SHA256SUMS.nouveau SHA256SUMS )
# Paquet servi par la plateforme elle-même : copié à côté, puis contrôlé par l'API à chaque lecture.
if [ "$AVEC_PAQUET" = oui ]; then
  [ "$(cd "$(dirname "$PAQUET")" && pwd)" = "$SORTIE" ] || cp -f "$PAQUET" "$SORTIE/$NOM"
fi
# Inventaire installeurs.json : TOUS les installateurs et paquets reconnus présents dans le dossier (jamais d'autre fichier).
inventaire() {
  local sep="" t f s paire
  printf '{"version":1,"installateurs":['
  for paire in linux-deb:installer-linux-deb.sh linux-rpm:installer-linux-rpm.sh windows:installer-windows.ps1 \
    macos-arm64:installer-macos-arm64.sh macos-amd64:installer-macos-amd64.sh; do
    s="${paire%%:*}"; f="${paire#*:}"
    [ -f "$SORTIE/$f" ] || continue
    t="$(stat -c %s "$SORTIE/$f")"
    printf '%s{"systeme":"%s","fichier":"%s","taille":%s,"sha256":"%s"}' "$sep" "$s" "$f" "$t" "$(sha256sum "$SORTIE/$f" | cut -d' ' -f1)"
    sep=","
  done
  printf '],"paquets":['
  sep=""
  for f in "$SORTIE"/souverain-agent*; do
    [ -f "$f" ] || continue
    f="$(basename "$f")"
    [[ "$f" =~ ^souverain-agent_[0-9]+\.[0-9]+\.[0-9]+_amd64\.deb$ || "$f" =~ ^souverain-agent-[0-9]+\.[0-9]+\.[0-9]+-1\.x86_64\.rpm$ \
      || "$f" =~ ^souverain-agent-[0-9]+\.[0-9]+\.[0-9]+\.msi$ || "$f" =~ ^souverain-agent-[0-9]+\.[0-9]+\.[0-9]+-darwin-(amd64|arm64)\.pkg$ ]] || continue
    printf '%s{"fichier":"%s","taille":%s,"sha256":"%s"}' "$sep" "$f" "$(stat -c %s "$SORTIE/$f")" "$(sha256sum "$SORTIE/$f" | cut -d' ' -f1)"
    sep=","
  done
  printf ']}\n'
}
inventaire >"$SORTIE/installeurs.json.nouveau" && mv -f "$SORTIE/installeurs.json.nouveau" "$SORTIE/installeurs.json"
echo "installateur léger : $CIBLE ($(stat -c %s "$CIBLE") octets ; paquet $NOM, $TAILLE octets, SHA-256 $SOMME)"
