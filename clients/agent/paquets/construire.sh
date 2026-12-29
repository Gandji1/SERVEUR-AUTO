#!/usr/bin/env bash
# Construit les paquets du client de bureau (T4-03) : deb, rpm, msi, pkg. Reproductible (SOURCE_DATE_EPOCH, -trimpath,
# propriétaire root:root). Refuse d'emballer une configuration non valide, non signée ou signée par une autre clé.
#
#   construire.sh --cible deb|rpm|msi|pkg|binaires|tous --version 1.0.0 --sortie DIR \
#     --cles cles-configuration.pem --configuration configuration.json --signature configuration.json.sig \
#     --url-configuration https://acces.example/configuration.json [--url-mise-a-jour https://acces.example/agent/manifeste.json] \
#     [--sans-mise-a-jour-automatique] [--intervalle-heures 6] [--exiger-repli]
#
#   Niveau N3 (parc administré, CLI-19, CLI-26) : --cible n3-msi | n3-pkg, JAMAIS dans « tous », jamais proposé à un visiteur ;
#   exige --decision administre.json --decision-signature administre.json.sig (décision signée du MOA après l'accord écrit de
#   l'organisation : souverain-signer decision-organisation) et la section « repli » de la configuration.
#
# Aucune clé privée n'entre ici : seules la clé PUBLIQUE de confiance et la configuration DÉJÀ signée (poste de signature
# du MOA, souverain-signer). Sans l'outil du format (dpkg-deb, rpmbuild, wixl, pkgbuild) le paquet n'est pas construit
# et le script le dit (« NON CONSTRUIT ») ; il ne fabrique jamais un faux paquet.
set -euo pipefail
LC_ALL=C; export LC_ALL

ICI="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODULE="$(cd "$ICI/.." && pwd)"
RACINE="$(cd "$MODULE/../.." && pwd)"

CIBLE=tous VERSION="" SORTIE="" CLES="" CONF="" SIG="" URL_CONF="" URL_MAJ="" AUTO=true HEURES=6 EXIGER_REPLI=false DECISION="" DECISION_SIG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --cible) CIBLE="$2"; shift 2;;
    --version) VERSION="$2"; shift 2;;
    --sortie) SORTIE="$2"; shift 2;;
    --cles) CLES="$2"; shift 2;;
    --configuration) CONF="$2"; shift 2;;
    --signature) SIG="$2"; shift 2;;
    --url-configuration) URL_CONF="$2"; shift 2;;
    --url-mise-a-jour) URL_MAJ="$2"; shift 2;;
    --sans-mise-a-jour-automatique) AUTO=false; shift;;
    --intervalle-heures) HEURES="$2"; shift 2;;
    --exiger-repli) EXIGER_REPLI=true; shift;;
    --decision) DECISION="$2"; shift 2;;
    --decision-signature) DECISION_SIG="$2"; shift 2;;
    *) echo "option inconnue : $1" >&2; exit 2;;
  esac
done
for v in VERSION SORTIE CLES CONF SIG URL_CONF; do
  [ -n "${!v}" ] || { echo "paramètre manquant : $v" >&2; exit 2; }
done
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "version MAJEUR.MINEUR.CORRECTIF attendue" >&2; exit 2; }
mkdir -p "$SORTIE"; SORTIE="$(cd "$SORTIE" && pwd)"
TRAV="$(mktemp -d)"; trap 'rm -rf "$TRAV"' EXIT
export SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "$RACINE" log -1 --format=%ct 2>/dev/null || echo 1767225600)}"
export GOTOOLCHAIN=local CGO_ENABLED=0 GOFLAGS=-mod=readonly

# Chaîne de construction : versions.lock fait foi (ADR-15). Un écart est dit, jamais caché.
GO_ATTENDU="$(awk '/^\[go\]/{f=1;next} /^\[/{f=0} f&&/^version = /{print $3}' "$RACINE/versions.lock")"
GO_REEL="$(go env GOVERSION | sed 's/^go//')"
if [ "$GO_REEL" != "$GO_ATTENDU" ]; then
  echo "ATTENTION : construit avec Go $GO_REEL, versions.lock fige Go $GO_ATTENDU (ENG-01)." >&2
  [ "${STRICT_GO:-0}" = 1 ] && { echo "STRICT_GO=1 : arrêt" >&2; exit 1; }
fi

# 1. Contrôles avant d'emballer : la configuration est valide, signée par la clé fournie, l'amorçage est valide.
(cd "$MODULE" && go build -trimpath -o "$TRAV/signer" ./cmd/souverain-signer)
case "$CIBLE" in n3-*) EXIGER_REPLI=true;; esac
if [ "$EXIGER_REPLI" = true ]; then
  "$TRAV/signer" valider-configuration -fichier "$CONF" -exiger-repli >/dev/null \
    || { echo "la configuration n'a pas de repli valide (deux domaines d'amorçage, deux passerelles, DNS chiffré 443) : paquet refusé" >&2; exit 1; }
else
  "$TRAV/signer" valider-configuration -fichier "$CONF" >/dev/null
fi
cp "$CONF" "$TRAV/configuration-initiale.json"; cp "$SIG" "$TRAV/configuration-initiale.json.sig"
"$TRAV/signer" verifier -fichier "$TRAV/configuration-initiale.json" -cles "$CLES" >/dev/null \
  || { echo "la configuration n'est pas signée par la clé fournie : paquet refusé" >&2; exit 1; }
cat > "$TRAV/amorcage.json" <<JSON
{
 "url_configuration": "$URL_CONF",
 $( [ -n "$URL_MAJ" ] && echo "\"url_mise_a_jour\": \"$URL_MAJ\"," )
 "intervalle_heures": $HEURES,
 "mise_a_jour_automatique": $AUTO
}
JSON
"$TRAV/signer" valider-amorcage -fichier "$TRAV/amorcage.json" >/dev/null

# N3 : la décision de l'organisation est vérifiée AVANT d'emballer (forme, signature par la clé de confiance du paquet).
decision_n3() {
  [ -n "$DECISION" ] && [ -n "$DECISION_SIG" ] || { echo "N3 : --decision et --decision-signature requis (souverain-signer decision-organisation)" >&2; exit 2; }
  cp "$DECISION" "$TRAV/administre.json"; cp "$DECISION_SIG" "$TRAV/administre.json.sig"
  "$TRAV/signer" valider-administre -fichier "$TRAV/administre.json" >/dev/null \
    || { echo "N3 : décision d'organisation illisible : paquet refusé" >&2; exit 1; }
  "$TRAV/signer" verifier -fichier "$TRAV/administre.json" -cles "$CLES" >/dev/null \
    || { echo "N3 : la décision n'est pas signée par la clé fournie : paquet refusé" >&2; exit 1; }
}
# Empreinte à côté du paquet N3 (la signature de code réelle, Authenticode ou Developer ID, est faite sur le poste du MOA).
empreinte() { (cd "$(dirname "$1")" && sha256sum "$(basename "$1")" > "$(basename "$1").sha256"); }

compiler() { # GOOS GOARCH sortie
  (cd "$MODULE" && GOOS="$1" GOARCH="$2" go build -trimpath -buildvcs=false \
    -ldflags "-s -w -X souverainnet/clients/agent/internal/version.Courante=$VERSION" -o "$3" ./cmd/souverain-agent)
}
figer() { find "$1" -exec touch -h -d "@$SOURCE_DATE_EPOCH" {} +; }
absent() { echo "NON CONSTRUIT ($1) : l'outil « $2 » est absent de ce poste ; le paquet n'est pas fabriqué" >&2; }

linux_stage() {
  local S="$TRAV/linux"; rm -rf "$S"
  install -d -m 0755 "$S/usr/lib/souverain-agent" "$S/usr/lib/systemd/system" "$S/usr/share/applications"
  compiler linux amd64 "$S/usr/lib/souverain-agent/souverain-agent"; chmod 0755 "$S/usr/lib/souverain-agent/souverain-agent"
  install -m 0644 "$ICI/linux/souverain-agent.service" "$S/usr/lib/systemd/system/"
  install -m 0644 "$ICI/linux/souverain-agent-activer.desktop" "$ICI/linux/souverain-agent-desactiver.desktop" "$S/usr/share/applications/"
  install -d -m 0755 "$S/etc/souverain-agent"
  install -m 0644 "$TRAV/amorcage.json" "$S/etc/souverain-agent/"
  install -m 0644 "$CLES" "$S/etc/souverain-agent/cles-configuration.pem"
  install -m 0644 "$TRAV/configuration-initiale.json" "$TRAV/configuration-initiale.json.sig" "$S/etc/souverain-agent/"
  echo "$S"
}

cible_binaires() {
  for p in linux/amd64 linux/arm64 windows/amd64 darwin/amd64 darwin/arm64; do
    ext=""; [ "${p%/*}" = windows ] && ext=".exe"
    compiler "${p%/*}" "${p#*/}" "$SORTIE/souverain-agent-${p%/*}-${p#*/}$ext"
  done
  echo "binaires : $SORTIE"
}

cible_deb() {
  command -v dpkg-deb >/dev/null || { absent deb dpkg-deb; return 0; }
  local S; S="$(linux_stage)"
  install -d -m 0755 "$S/DEBIAN"
  local T; T=$(( ( $(du -sk --apparent-size "$S" | cut -f1) ) ))
  sed -e "s/@VERSION@/$VERSION/" -e "s/@ARCH@/amd64/" -e "s/@TAILLE@/$T/" "$ICI/linux/debian/control.in" > "$S/DEBIAN/control"
  install -m 0755 "$ICI/linux/debian/postinst" "$ICI/linux/debian/prerm" "$ICI/linux/debian/postrm" "$S/DEBIAN/"
  figer "$S"
  dpkg-deb --root-owner-group -Zxz -b "$S" "$SORTIE/souverain-agent_${VERSION}_amd64.deb" >/dev/null
  echo "deb : $SORTIE/souverain-agent_${VERSION}_amd64.deb"
}

cible_rpm() {
  command -v rpmbuild >/dev/null || { absent rpm rpmbuild; return 0; }
  local S; S="$(linux_stage)"; figer "$S"
  sed -e "s/@VERSION@/$VERSION/" -e "s#@STAGING@#$S#" "$ICI/linux/rpm/souverain-agent.spec.in" > "$TRAV/souverain-agent.spec"
  mkdir -p "$TRAV/rpm"
  rpmbuild -bb --quiet --target x86_64-linux \
    --define "_topdir $TRAV/rpm" --define "_rpmdir $SORTIE" --define "_build_id_links none" \
    --define "use_source_date_epoch_as_buildtime 1" --define "clamp_mtime_to_source_date_epoch 1" \
    --define "_binary_payload w9.xzdio" "$TRAV/souverain-agent.spec"
  echo "rpm : $(ls "$SORTIE"/x86_64/souverain-agent-"$VERSION"-1.x86_64.rpm)"
}

cible_msi() {
  command -v wixl >/dev/null || { absent msi wixl; return 0; }
  local S="$TRAV/windows"; install -d "$S"
  cp "$TRAV/amorcage.json" "$S/"; cp "$CLES" "$S/cles-configuration.pem"
  cp "$TRAV/configuration-initiale.json" "$TRAV/configuration-initiale.json.sig" "$S/"
  compiler windows amd64 "$S/souverain-agent.exe"
  sed -e "s/@VERSION@/$VERSION/" -e "s#@EXE@#$S/souverain-agent.exe#" -e "s#@STAGING@#$S#g" \
    -e "s#@FICHIERS_N3@##" -e "s#@ACTION_N3@##" -e "s#@SEQUENCE_N3@##" "$ICI/windows/souverain-agent.wxs.in" > "$S/souverain-agent.wxs"
  wixl -o "$SORTIE/souverain-agent-$VERSION.msi" "$S/souverain-agent.wxs"
  echo "msi : $SORTIE/souverain-agent-$VERSION.msi"
}

cible_n3_msi() {
  command -v wixl >/dev/null || { absent n3-msi wixl; return 0; }
  decision_n3
  local S="$TRAV/windows-n3"; install -d "$S"
  cp "$TRAV/amorcage.json" "$S/"; cp "$CLES" "$S/cles-configuration.pem"
  cp "$TRAV/configuration-initiale.json" "$TRAV/configuration-initiale.json.sig" "$S/"
  cp "$TRAV/administre.json" "$TRAV/administre.json.sig" "$S/"
  compiler windows amd64 "$S/souverain-agent.exe"
  local FICHIERS ACTION SEQUENCE
  FICHIERS='\n              <File Id="Decision" Name="administre.json" Source="@STAGING@/administre.json"/>\n              <File Id="DecisionSig" Name="administre.json.sig" Source="@STAGING@/administre.json.sig"/>'
  ACTION='    <!-- N3 : activation décidée par l'"'"'organisation (décision signée vérifiée par l'"'"'agent) ; journal local ; refusée sans décision (CLI-19). -->\n    <CustomAction Id="Activer" FileKey="AgentExe" ExeCommand="activer -silencieux" Execute="deferred" Impersonate="no" Return="check"/>'
  SEQUENCE='\n      <Custom Action="Activer" Sequence="4500">NOT Installed AND NOT REMOVE</Custom>'
  sed -e "s/@VERSION@/$VERSION/" -e "s#@EXE@#$S/souverain-agent.exe#" -e "s#@STAGING@#$S#g" \
    -e "s#@FICHIERS_N3@#$FICHIERS#" -e "s#@ACTION_N3@#$ACTION#" -e "s#@SEQUENCE_N3@#$SEQUENCE#" \
    -e "s#@STAGING@#$S#g" "$ICI/windows/souverain-agent.wxs.in" > "$S/souverain-agent.wxs"
  sed -i -e "s#@STAGING@#$S#g" "$S/souverain-agent.wxs"
  sed -i -e 's#Name="SouverainNet" Language#Name="SouverainNet (parc administre)" Language#' "$S/souverain-agent.wxs"
  wixl -o "$SORTIE/souverain-agent-n3-$VERSION.msi" "$S/souverain-agent.wxs"
  empreinte "$SORTIE/souverain-agent-n3-$VERSION.msi"
  echo "n3-msi : $SORTIE/souverain-agent-n3-$VERSION.msi (signature de code Authenticode : poste du MOA, NON VÉRIFIÉE ici)"
}

cible_pkg() {
  for arch in amd64 arm64; do
    local S="$SORTIE/pkg-$arch/racine" SC="$SORTIE/pkg-$arch/scripts"
    rm -rf "$SORTIE/pkg-$arch"; install -d -m 0755 "$S/usr/local/lib/souverain-agent" "$S/usr/local/etc/souverain-agent" "$S/Library/LaunchDaemons" "$SC"
    compiler darwin "$arch" "$S/usr/local/lib/souverain-agent/souverain-agent"; chmod 0755 "$S/usr/local/lib/souverain-agent/souverain-agent"
    install -m 0755 "$ICI/macos/desinstaller.sh" "$S/usr/local/lib/souverain-agent/"
    install -m 0644 "$ICI/macos/net.souverain.agent.plist" "$ICI/macos/net.souverain.agent.lo.plist" "$S/Library/LaunchDaemons/"
    sed 's/"mise_a_jour_automatique"/"port": 5453,\n "mise_a_jour_automatique"/' "$TRAV/amorcage.json" > "$S/usr/local/etc/souverain-agent/amorcage.json"
    install -m 0644 "$CLES" "$S/usr/local/etc/souverain-agent/cles-configuration.pem"
    install -m 0644 "$TRAV/configuration-initiale.json" "$TRAV/configuration-initiale.json.sig" "$S/usr/local/etc/souverain-agent/"
    install -m 0755 "$ICI/macos/postinstall" "$SC/postinstall"
    figer "$SORTIE/pkg-$arch"
    if command -v pkgbuild >/dev/null; then
      pkgbuild --root "$S" --scripts "$SC" --identifier net.souverain.agent --version "$VERSION" --install-location / \
        "$SORTIE/souverain-agent-$VERSION-darwin-$arch.pkg" >/dev/null
      echo "pkg : $SORTIE/souverain-agent-$VERSION-darwin-$arch.pkg"
    else
      absent "pkg $arch" pkgbuild
      echo "contenu du paquet préparé (non empaqueté) : $SORTIE/pkg-$arch/racine" >&2
    fi
  done
}

cible_n3_pkg() {
  decision_n3
  for arch in amd64 arm64; do
    local R="$SORTIE/pkg-n3-$arch" S="$SORTIE/pkg-n3-$arch/racine" SC="$SORTIE/pkg-n3-$arch/scripts"
    rm -rf "$R"; install -d -m 0755 "$S/usr/local/lib/souverain-agent" "$S/usr/local/etc/souverain-agent" "$S/Library/LaunchDaemons" "$SC"
    compiler darwin "$arch" "$S/usr/local/lib/souverain-agent/souverain-agent"; chmod 0755 "$S/usr/local/lib/souverain-agent/souverain-agent"
    install -m 0755 "$ICI/macos/desinstaller.sh" "$S/usr/local/lib/souverain-agent/"
    install -m 0644 "$ICI/macos/net.souverain.agent.plist" "$ICI/macos/net.souverain.agent.lo.plist" "$S/Library/LaunchDaemons/"
    sed 's/"mise_a_jour_automatique"/"port": 5453,\n "mise_a_jour_automatique"/' "$TRAV/amorcage.json" > "$S/usr/local/etc/souverain-agent/amorcage.json"
    install -m 0644 "$CLES" "$S/usr/local/etc/souverain-agent/cles-configuration.pem"
    install -m 0644 "$TRAV/configuration-initiale.json" "$TRAV/configuration-initiale.json.sig" "$S/usr/local/etc/souverain-agent/"
    install -m 0644 "$TRAV/administre.json" "$TRAV/administre.json.sig" "$S/usr/local/etc/souverain-agent/"
    install -m 0755 "$ICI/macos/postinstall-n3" "$SC/postinstall"
    figer "$R"
    if command -v pkgbuild >/dev/null; then
      pkgbuild --root "$S" --scripts "$SC" --identifier net.souverain.agent.n3 --version "$VERSION" --install-location / \
        "$SORTIE/souverain-agent-n3-$VERSION-darwin-$arch.pkg" >/dev/null
      empreinte "$SORTIE/souverain-agent-n3-$VERSION-darwin-$arch.pkg"
      echo "n3-pkg : $SORTIE/souverain-agent-n3-$VERSION-darwin-$arch.pkg (productsign / Developer ID, notarisation : poste du MOA, NON VÉRIFIÉES)"
    else
      absent "n3-pkg $arch" pkgbuild
      echo "contenu du paquet N3 préparé (non empaqueté) : $S" >&2
    fi
  done
}

case "$CIBLE" in
  n3-msi) cible_n3_msi;;
  n3-pkg) cible_n3_pkg;;
  binaires) cible_binaires;;
  deb) cible_deb;;
  rpm) cible_rpm;;
  msi) cible_msi;;
  pkg) cible_pkg;;
  tous) cible_deb; cible_rpm; cible_msi; cible_pkg;;
  *) echo "cible inconnue : $CIBLE" >&2; exit 2;;
esac
