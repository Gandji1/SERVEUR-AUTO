#!/usr/bin/env bash
# Construit les DEUX archives de livraison de SouverainNet, reproductibles, dans build/livraison/ (hors dépôt) :
#   souverainnet-administration-<version>.tar.gz   plateforme, console, API, rôles d'infrastructure, réglages
#   souverainnet-client-<version>.tar.gz           KIT DU MOA : agent de bureau (binaires, paquets d'ESSAI, signer), sources, publication,
#                                                  repli, accès sans installation (poste du MOA ; pas ce que reçoit l'utilisateur final)
#   utilisateur/                                   LIVRAISON UTILISATEUR : un installateur léger par système (moins d'un Mio chacun),
#                                                  GÉNÉRIQUES (adresse non renseignée : refus net) ; publier.sh les remplit pour un paquet
# Chacune porte SHA256SUMS (somme de chaque fichier) et MANIFESTE (liste de chaque fichier). build/livraison/SHA256SUMS
# porte les sommes des deux archives. Rien n'est signé ici : la signature appartient au MOA, avec SA clé (ENG-10).
#
# Usage : bash infra/livraison/construire.sh [--administration | --client | --tout]   (défaut : --tout)
#   SOUVERAIN_LIVRAISON_SORTIE   dossier de sortie              (défaut : <dépôt>/build/livraison)
#   SOUVERAIN_LIVRAISON_TRAVAIL  dossier de travail, hors archive : clé D'ESSAI des paquets d'essai, jetable
#                                (défaut : <dépôt>/build/livraison-travail)
#   SOUVERAIN_ARBRE_SALE=oui     construit malgré un fichier suivi modifié (l'archive porte alors « arbre : modifié »)
#   SOURCE_DATE_EPOCH            date des fichiers (défaut : date du commit)
#
# Reproductibilité : le contenu vient du COMMIT (git archive), l'ordre, les propriétaires, les dates et le gzip sont
# fixés ; deux constructions du même commit donnent les mêmes octets (contrôlé par tests/infra/livraison.test.ts).
# Version : lue de apps/api/package.json (les autres paquets du dépôt doivent porter la même), jamais inventée.
# Les paquets deb, rpm, msi ne sont construits que si l'outil du format est présent ; sinon ils sont dits « NON CONSTRUITS ».
# Aucune clé privée, aucun secret, aucune valeur réelle n'entre dans une archive (contrôlé avant de les écrire).
set -euo pipefail
export LC_ALL=C
ICI=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
RACINE=$(cd "$ICI/../.." && pwd)
SORTIE=${SOUVERAIN_LIVRAISON_SORTIE:-$RACINE/build/livraison}
TRAVAIL=${SOUVERAIN_LIVRAISON_TRAVAIL:-$RACINE/build/livraison-travail}
CIBLE=tout
case "${1:-}" in
  --administration) CIBLE=administration ;;
  --client) CIBLE=client ;;
  --tout | "") CIBLE=tout ;;
  *) sed -n '2,3p;9,10p' "${BASH_SOURCE[0]}" >&2; exit 2 ;;
esac
die() { echo "ERREUR : $*" >&2; exit 1; }

git -C "$RACINE" rev-parse --git-dir >/dev/null 2>&1 || die "$RACINE n'est pas un dépôt git (le contenu des archives vient du commit)"
COMMIT=$(git -C "$RACINE" rev-parse HEAD)
ARBRE=propre
if [ -n "$(git -C "$RACINE" status --porcelain --untracked-files=no)" ]; then
  [ "${SOUVERAIN_ARBRE_SALE:-}" = oui ] || die "fichier suivi modifié : committer d'abord (SOUVERAIN_ARBRE_SALE=oui pour un essai non reproductible)"
  ARBRE=modifié
  echo "ATTENTION : arbre modifié ; le contenu des archives vient du commit ${COMMIT:0:12}, pas des modifications." >&2
fi
SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-$(git -C "$RACINE" log -1 --format=%ct HEAD)}
export SOURCE_DATE_EPOCH

# --- Version : lue des paquets du dépôt, jamais inventée ------------------------------------------------------------
version_de() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$RACINE/$1"; }
VERSION=$(version_de apps/api/package.json)
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "version « $VERSION » de apps/api/package.json : MAJEUR.MINEUR.CORRECTIF attendu"
for p in apps/web/package.json contracts/package.json; do
  [ -r "$RACINE/$p" ] || continue
  [ "$(version_de "$p")" = "$VERSION" ] || die "versions discordantes : $p vaut $(version_de "$p"), apps/api/package.json vaut $VERSION"
done
GO_ATTENDU=$(awk '/^\[go\]/{f=1;next} /^\[/{f=0} f&&/^version = /{print $3}' "$RACINE/versions.lock")

mkdir -p "$SORTIE" "$TRAVAIL"
SORTIE=$(cd "$SORTIE" && pwd)
TRAVAIL=$(cd "$TRAVAIL" && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# --- Briques communes ------------------------------------------------------------------------------------------------
# Extrait du COMMIT (jamais de l'arbre de travail) : node_modules, .outils et build n'y sont donc jamais.
extraire() { # destination chemin…
  local dest=$1
  shift
  mkdir -p "$dest"
  git -C "$RACINE" archive --format=tar HEAD -- "$@" | tar -x -C "$dest"
}

# Remplace @NOM@ par la valeur dans un modèle (arguments : modèle, puis NOM=valeur…).
rendre() {
  local texte
  texte=$(cat "$1")
  shift
  local kv
  for kv in "$@"; do texte=${texte//@${kv%%=*}@/${kv#*=}}; done
  printf '%s\n' "$texte"
}

# Refus avant d'écrire : aucune clé privée, aucun jeton, aucune URL avec mot de passe, aucun lien symbolique, aucun nom à espace.
controler_contenu() { # dossier
  local d=$1 f
  [ -z "$(find "$d" -type l | head -1)" ] || die "lien symbolique dans l'archive : $(find "$d" -type l | head -1)"
  f=$(find "$d" -name '* *' | head -1)
  [ -z "$f" ] || die "nom de fichier avec espace : $f"
  if grep -rIlE 'BEGIN [A-Z ]*PRIVATE KEY|snk_[0-9a-f]{16}|(postgres(ql)?|mysql|mariadb|redis|valkey|amqp)://[^[:space:]/:@]+:[^[:space:]/@%\$<{][^[:space:]/@]*@' "$d" 2>/dev/null | head -3 | grep .; then
    die "secret apparent dans l'archive (fichiers ci-dessus) : construction refusée (ENG-10)"
  fi
}

# Dates, droits, propriétaire : fixés pour que deux constructions donnent les mêmes octets.
figer() { # dossier
  find "$1" -type d -exec chmod 0755 {} +
  find "$1" -type f ! -perm -u+x -exec chmod 0644 {} +
  find "$1" -type f -perm -u+x -exec chmod 0755 {} +
  find "$1" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
}

# SHA256SUMS (tous les fichiers sauf lui-même) et MANIFESTE (tous sauf lui-même et SHA256SUMS).
ecrire_sommes() { # dossier nom version
  local d=$1 nom=$2 ver=$3
  (
    cd "$d"
    {
      echo "# MANIFESTE de $nom $ver — chaque fichier de l'archive, hors MANIFESTE et SHA256SUMS : mode taille chemin."
      echo "# commit $COMMIT ; arbre $ARBRE ; date des fichiers : $(date -u -d "@$SOURCE_DATE_EPOCH" +%Y-%m-%dT%H:%M:%SZ)."
      echo "# La somme de chaque fichier est dans SHA256SUMS ; la signature de SHA256SUMS par le MOA prouve l'authenticité (LISEZMOI)."
      find . -type f ! -name MANIFESTE ! -name SHA256SUMS | sed 's#^\./##' | sort |
        while IFS= read -r f; do printf '%s %s %s\n' "$(stat -c %a "$f")" "$(stat -c %s "$f")" "$f"; done
    } >MANIFESTE
    find . -type f ! -name SHA256SUMS | sed 's#^\./##' | sort | while IFS= read -r f; do sha256sum "$f"; done >SHA256SUMS
  )
}

# Archive tar.gz déterministe, contenue dans un dossier de tête « nom-version/ ».
archiver() { # parent nom-version sortie.tar.gz
  (cd "$1" && tar --sort=name --format=gnu --owner=0 --group=0 --numeric-owner --mtime="@$SOURCE_DATE_EPOCH" -cf - "$2") |
    gzip -9n >"$3"
}

# Références d'images de versions.lock : nom, version, image@empreinte (jamais d'étiquette seule).
images_figees() {
  awk '
    /^\[/ { if (nom != "" && img != "" && emp ~ /^sha256:/) printf "%s %s %s@%s\n", nom, ver, img, emp; nom = substr($0, 2, length($0) - 2); ver = ""; img = ""; emp = "" }
    $1 == "version" && $2 == "=" { ver = $3 }
    $1 == "image" && $2 == "=" { img = $3 }
    $1 == "empreinte" && $2 == "=" { emp = $3 }
    END { if (nom != "" && img != "" && emp ~ /^sha256:/) printf "%s %s %s@%s\n", nom, ver, img, emp }
  ' "$RACINE/versions.lock"
}

# =====================================================================================================================
# Archive d'ADMINISTRATION
# =====================================================================================================================
administration() {
  local nom=souverainnet-administration ver=$VERSION
  local D=$TMP/$nom-$ver
  rm -rf "$D"
  echo "== administration $ver (commit ${COMMIT:0:12})" >&2
  # Tout infra/ sauf ce qui ne sert qu'aux essais : un rôle ajouté demain (supervision, PKI, sauvegardes…) y vient sans rien changer ici.
  extraire "$D" versions.lock apps/api/migrations apps/api/package.json lab/banc docs/exploitation \
    contracts ':(exclude)contracts/src' \
    infra ':(exclude)infra/dev' ':(exclude)infra/essais-longs' ':(exclude)infra/preprod' ':(exclude)infra/trace'
  install -m 0755 "$ICI/installer" "$D/installer"
  # Point d'entrée Android (Termux, sans accès super-utilisateur) : un seul fichier, à côté de « installer ».
  install -m 0755 "$ICI/installer-android.sh" "$D/installer-android.sh"
  # Points d'entrée des postes d'administrateurs (nœuds de stockage Linux, Windows par WSL2, macOS par Colima) : un fichier par système.
  install -m 0755 "$ICI/installer-noeud-linux.sh" "$D/installer-noeud-linux.sh"
  install -m 0755 "$ICI/installer-noeud-macos.sh" "$D/installer-noeud-macos.sh"
  install -m 0644 "$ICI/installer-noeud-windows.ps1" "$D/installer-noeud-windows.ps1"
  # Exemples à plat, pour qu'on les trouve sans chercher.
  mkdir -p "$D/exemples"
  cp "$D/infra/installation/inventaire.exemple.yaml" "$D/infra/installation/inventaire.exemple-multipostes.yaml" \
    "$D/infra/installation/inventaire.exemple-postes.yaml" "$D/infra/installation/variables-api.exemple.env" "$D/exemples/"
  # Poste d'amélioration (IA sous contrôle) : kit à plat, pour qu'on le trouve sans chercher (copié du COMMIT, modes conservés).
  cp -a "$D/infra/livraison/poste-amelioration" "$D/poste-amelioration"
  # Références d'images par empreinte (versions.lock) : ce que le MOA doit avoir dans son registre interne.
  {
    echo "# Images figées de versions.lock : nom version image@empreinte. Tirées PAR EMPREINTE depuis le registre interne du MOA"
    echo "# (registre_images de l'inventaire) ; Docker Hub, quay.io et ghcr.io directs sont refusés par l'installateur (code 7)."
    echo "# Images construites par le MOA (empreinte à saisir dans l'inventaire) : API et panneau (infra/images/construire.sh),"
    echo "# passerelle (infra/passerelle/construire.sh). Elles ne sont PAS dans cette archive."
    images_figees
  } >"$D/IMAGES.txt"
  # Outil dnsdist (rôle dns) : compilé ici pour que la machine n'ait pas à le construire. Sans tsc, le MOA dépose dnsdist.conf.
  local dnsdist="inclus"
  if [ -x "$RACINE/node_modules/.bin/tsc" ]; then
    local src=$TMP/dnsdist-src
    mkdir -p "$src"
    git -C "$RACINE" archive --format=tar HEAD -- apps/api/src apps/api/package.json | tar -x -C "$src"
    if (cd "$src" && "$RACINE/node_modules/.bin/tsc" apps/api/src/outils/dnsdist-conf.ts --outDir "$D/apps/api/dist" --rootDir apps/api/src \
      --module nodenext --moduleResolution nodenext --target es2023 --strict --skipLibCheck --types node --typeRoots "$RACINE/node_modules/@types" \
      --declaration false --sourceMap false >"$TMP/tsc.log" 2>&1); then :; else
      cat "$TMP/tsc.log" >&2
      dnsdist="NON inclus (compilation en échec)"
      rm -rf "$D/apps/api/dist"
    fi
  else
    dnsdist="NON inclus (tsc absent du poste de construction : déposer dnsdist.conf dans /etc/souverain/secrets)"
  fi
  # Rôles que cette archive sait installer : énumérés dans l'archive, jamais écrits à la main.
  local roles
  roles=$(for f in "$D"/infra/installation/roles/*.sh; do basename "$f" .sh; done | paste -sd, - | sed 's/,/, /g')
  rendre "$ICI/LISEZMOI-administration.md" "VERSION=$ver" "COMMIT=${COMMIT:0:12}" "ROLES=$roles" "DNSDIST=$dnsdist" \
    "ARCHIVE=$nom-$ver.tar.gz" >"$D/LISEZMOI-INSTALLATION.md"
  controler_contenu "$D"
  figer "$D"
  ecrire_sommes "$D" "$nom" "$ver"
  figer "$D"
  archiver "$TMP" "$nom-$ver" "$SORTIE/$nom-$ver.tar.gz"
  echo "   $SORTIE/$nom-$ver.tar.gz" >&2
}

# =====================================================================================================================
# Archive CLIENT
# =====================================================================================================================
client() {
  local nom=souverainnet-client ver=$VERSION
  local D=$TMP/$nom-$ver
  rm -rf "$D"
  echo "== client $ver (commit ${COMMIT:0:12})" >&2
  command -v go >/dev/null || die "go absent : les exécutables du client ne peuvent pas être construits"
  local GO_REEL
  GO_REEL=$(GOTOOLCHAIN=local go env GOVERSION | sed 's/^go//')
  export GOTOOLCHAIN=local CGO_ENABLED=0 GOFLAGS=-mod=readonly
  extraire "$D" versions.lock clients/agent \
    docs/exploitation/client-agent.md docs/exploitation/client-repli.md docs/exploitation/client-android.md \
    docs/exploitation/acces-sans-installation.md docs/exploitation/hors-connexion.md docs/exploitation/reglages.md \
    docs/exploitation/livraison.md docs/exploitation/client-installateur-leger.md
  install -m 0755 "$ICI/installer-client" "$D/installer-client"

  # Outil de signature (poste du MOA) pour les quatre plateformes de bureau : la clé privée n'est JAMAIS dans l'archive.
  mkdir -p "$D/bin"
  local p ext
  for p in linux/amd64 linux/arm64 windows/amd64 darwin/amd64 darwin/arm64; do
    ext=""
    [ "${p%/*}" = windows ] && ext=".exe"
    (cd "$RACINE/clients/agent" && GOOS=${p%/*} GOARCH=${p#*/} go build -trimpath -buildvcs=false -ldflags "-s -w" \
      -o "$D/bin/souverain-signer-${p%/*}-${p#*/}$ext" ./cmd/souverain-signer)
  done

  # Clé et configuration d'ESSAI (jetables, adresses de documentation) : sert aux paquets d'essai, jamais à un poste réel.
  # La clé d'essai est tirée une fois dans le dossier de travail (hors archive, hors dépôt) pour que les paquets restent
  # reproductibles d'une construction à l'autre ; elle n'entre dans aucune archive.
  local signer=$TMP/signer-essai cle=$TRAVAIL/cle-essai/cle
  (cd "$RACINE/clients/agent" && go build -trimpath -buildvcs=false -o "$signer" ./cmd/souverain-signer)
  if [ ! -s "$cle.pem" ] || [ ! -s "$cle.pub.pem" ]; then
    mkdir -p "$TRAVAIL/cle-essai"
    "$signer" cle-essai -essai -sortie "$cle" >/dev/null
    chmod 0600 "$cle.pem"
  fi
  local conf=$TMP/configuration-essai.json
  python3 -I - "$cle.pub.pem" "$(date -u -d "@$SOURCE_DATE_EPOCH" +%Y-%m-%dT%H:%M:%SZ)" >"$conf" <<'PY'
import json, sys
pub = open(sys.argv[1]).read()
print(json.dumps({
    "version": 1, "serie": 1, "emis": sys.argv[2],
    "extensions": ["bni", "afriq", "zeta", "souverain"],
    "resolveurs": [{"id": "essai-1", "url": "https://203.0.113.10/dns-query", "portee": "mondial"}],
    "racines": [], "cles_configuration": [pub], "cles_mise_a_jour": [pub],
    "revocations": {"versions": [], "intermediaires": [], "cles_noeuds": []},
    "sonde": {"origines": ["https://acces.exemple.invalid"]},
}, sort_keys=True))
PY
  "$signer" valider-configuration -fichier "$conf" >/dev/null
  "$signer" signer -fichier "$conf" -cle "$cle.pem" >/dev/null

  local paquets=$TMP/paquets
  mkdir -p "$paquets" "$D/paquets-essai"
  local cmd=(bash "$RACINE/clients/agent/paquets/construire.sh" --version "$ver" --sortie "$paquets" --cles "$cle.pub.pem"
    --configuration "$conf" --signature "$conf.sig" --url-configuration https://203.0.113.10/configuration.json
    --url-mise-a-jour https://203.0.113.10/agent/manifeste.json)
  "${cmd[@]}" --cible binaires >"$TMP/binaires.log" 2>&1 || { cat "$TMP/binaires.log" >&2; die "construction des exécutables"; }
  "${cmd[@]}" --cible tous >"$TMP/paquets.log" 2>&1 || { cat "$TMP/paquets.log" >&2; die "construction des paquets d'essai"; }
  for p in "$paquets"/souverain-agent-linux-* "$paquets"/souverain-agent-windows-* "$paquets"/souverain-agent-darwin-*; do
    [ -f "$p" ] && cp "$p" "$D/bin/"
  done
  local construits="" absents=()
  if [ -f "$paquets/souverain-agent_${ver}_amd64.deb" ]; then cp "$paquets/souverain-agent_${ver}_amd64.deb" "$D/paquets-essai/"; construits="$construits deb"; else absents+=("deb : dpkg-deb absent du poste de construction"); fi
  if [ -f "$paquets/x86_64/souverain-agent-$ver-1.x86_64.rpm" ]; then mkdir -p "$D/paquets-essai/x86_64"; cp "$paquets/x86_64/souverain-agent-$ver-1.x86_64.rpm" "$D/paquets-essai/x86_64/"; construits="$construits rpm"; else absents+=("rpm : rpmbuild absent du poste de construction"); fi
  if [ -f "$paquets/souverain-agent-$ver.msi" ]; then
    # wixl n'est pas déterministe (code de paquet aléatoire, heure de construction dans le résumé) : le MSI construit pour un
    # même commit et une même configuration est gardé dans le dossier de travail et réutilisé, pour que l'archive reste
    # identique d'une construction à l'autre. Arbre modifié : jamais de réutilisation.
    local cache_msi
    cache_msi=$TRAVAIL/cache-msi/$(printf '%s %s %s %s' "$COMMIT" "$ver" "$(sha256sum <"$conf" | cut -c1-64)" "$(sha256sum <"$cle.pub.pem" | cut -c1-64)" | sha256sum | cut -c1-32).msi
    if [ "$ARBRE" = propre ]; then
      if [ -s "$cache_msi" ]; then cp "$cache_msi" "$paquets/souverain-agent-$ver.msi"; else mkdir -p "$TRAVAIL/cache-msi" && cp "$paquets/souverain-agent-$ver.msi" "$cache_msi"; fi
    fi
    cp "$paquets/souverain-agent-$ver.msi" "$D/paquets-essai/"; construits="$construits msi"; else absents+=("msi : wixl (msitools) absent du poste de construction"); fi
  if ! ls "$paquets"/souverain-agent-"$ver"-darwin-*.pkg >/dev/null 2>&1; then absents+=("pkg macOS : pkgbuild n'existe que sous macOS (à construire sur un Mac avec clients/agent/paquets/construire.sh --cible pkg)"); fi
  {
    echo "Non construits dans cette archive :"
    local x
    for x in "${absents[@]}"; do echo "- $x"; done
    echo "Le script de construction est clients/agent/paquets/construire.sh (fabrique tous les formats dont l'outil est présent)."
  } >"$D/paquets-essai/NON-CONSTRUIT.txt"
  cp "$conf" "$D/paquets-essai/configuration-essai.json"
  cp "$conf.sig" "$D/paquets-essai/configuration-essai.json.sig"
  cp "$cle.pub.pem" "$D/paquets-essai/cle-essai.pub.pem"

  rendre "$ICI/LISEZMOI-client.md" "VERSION=$ver" "COMMIT=${COMMIT:0:12}" "GO_REEL=$GO_REEL" "GO_ATTENDU=$GO_ATTENDU" \
    "CONSTRUITS=${construits# }" "ARCHIVE=$nom-$ver.tar.gz" >"$D/LISEZMOI-CLIENT.md"
  controler_contenu "$D"
  figer "$D"
  ecrire_sommes "$D" "$nom" "$ver"
  figer "$D"
  archiver "$TMP" "$nom-$ver" "$SORTIE/$nom-$ver.tar.gz"
  echo "   $SORTIE/$nom-$ver.tar.gz (paquets d'essai construits :${construits:- aucun} ; Go $GO_REEL, versions.lock fige $GO_ATTENDU)" >&2
  utilisateur
}

# =====================================================================================================================
# LIVRAISON UTILISATEUR : un installateur léger par système, GÉNÉRIQUE (adresse et somme à renseigner à la publication)
# =====================================================================================================================
utilisateur() {
  local src=$TMP/utilisateur-src out=$SORTIE/utilisateur f taille
  rm -rf "$src" "${out:?}"
  extraire "$src" clients/agent/installateur-leger
  mkdir -p "$out"
  for f in installer-linux.sh installer-macos.sh installer-windows.ps1 LISEZMOI-UTILISATEUR.md; do
    cp "$src/clients/agent/installateur-leger/$f" "$out/$f"
  done
  chmod 0755 "$out"/installer-linux.sh "$out"/installer-macos.sh
  chmod 0644 "$out"/installer-windows.ps1 "$out"/LISEZMOI-UTILISATEUR.md
  for f in "$out"/*; do
    taille=$(stat -c %s "$f")
    [ "$taille" -lt 1048576 ] || die "installateur léger de plus d'un Mio : $f ($taille octets)"
  done
  controler_contenu "$out"
  (cd "$out" && sha256sum installer-linux.sh installer-macos.sh installer-windows.ps1 LISEZMOI-UTILISATEUR.md >SHA256SUMS)
  find "$out" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +
  echo "   $out (installateurs légers génériques : $(du -sb "$out" | cut -f1) octets au total)" >&2
}

case "$CIBLE" in
  administration) administration ;;
  client) client ;;
  tout) administration; client ;;
esac

# Sommes des archives présentes (pour la signature du MOA) et trace de la construction.
(
  cd "$SORTIE"
  : >SHA256SUMS
  for f in souverainnet-administration-"$VERSION".tar.gz souverainnet-client-"$VERSION".tar.gz; do
    [ -f "$f" ] && sha256sum "$f" >>SHA256SUMS
  done
  true
)
{
  echo "version $VERSION ; commit $COMMIT ; arbre $ARBRE"
  echo "go $(GOTOOLCHAIN=local go env GOVERSION 2>/dev/null || echo absent) (versions.lock : $GO_ATTENDU)"
  for t in dpkg-deb rpmbuild wixl pkgbuild tar gzip; do printf '%s : %s\n' "$t" "$(command -v "$t" || echo absent)"; done
} >"$SORTIE/CONSTRUCTION.txt"
echo "Sommes : $SORTIE/SHA256SUMS" >&2
echo "À signer par le MOA, avec SA clé, hors de cette machine : voir LISEZMOI-INSTALLATION.md « Signature des archives »." >&2
