#!/usr/bin/env bash
# Prépare les binaires Garage amd64 ET arm64 des nœuds de stockage sur postes (Linux, Windows par WSL2, macOS par Colima) et du nœud Android
# (arm64) à partir de l'image FIGÉE de versions.lock ([garage], empreinte de l'index multi-architectures) : aucune somme n'est inventée,
# chaque maillon est recalculé. Généralise preparer-garage-android.sh. À lancer sur le poste d'administration (curl, tar, sha256sum, python3).
#   préparer-garage-poste.sh <dossier-de-sortie> [registre]        (registre : défaut mirror.gcr.io ; le registre interne du MOA convient)
# Chaîne vérifiée, pour chaque architecture : sha256(index reçu) = empreinte figée ; sha256(manifeste) = celui que l'index annonce ;
# sha256(couche reçue) = celui que le manifeste annonce ; le binaire est celui de la couche et son en-tête ELF est de la bonne architecture.
# Écrit <dossier>/garage-x86_64-<version> et <dossier>/garage-aarch64-<version> et AFFICHE la section [garage-poste] à PROPOSER au MOA
# (elle n'entre dans versions.lock que par sa décision, ENG-01) ; le binaire arm64 est celui de [garage-android] (même somme).
set -euo pipefail
export LC_ALL=C
ICI=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
LOCK=${SOUVERAIN_VERSIONS_LOCK:-$ICI/../../versions.lock}
sortie=${1:?usage : préparer-garage-poste.sh <dossier-de-sortie> [registre]}
registre=${2:-mirror.gcr.io}
champ() { awk -v k="$1" '$0 == "[garage]" { d = 1; next } /^\[/ { d = 0 } d && $1 == k && $2 == "=" { sub(/^[^=]*= */, ""); print; exit }' "$LOCK"; }
version=$(champ version)
image=$(champ image)
empreinte=$(champ empreinte)
[[ "$empreinte" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "ERREUR : [garage] sans empreinte exacte dans $LOCK" >&2; exit 4; }
chemin=${image#*/}
base=https://$registre/v2/$chemin
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
accept='application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.docker.distribution.manifest.v2+json,application/vnd.oci.image.manifest.v1+json'
recuperer() { curl --proto '=https' --tlsv1.2 -fsSL -H "Accept: $accept" -o "$1" "$2"; }
somme_de() { printf 'sha256:%s' "$(sha256sum "$1" | cut -d' ' -f1)"; }
recuperer "$tmp/index.json" "$base/manifests/$empreinte"
[ "$(somme_de "$tmp/index.json")" = "$empreinte" ] || { echo "ERREUR : l'index reçu n'a pas l'empreinte figée $empreinte" >&2; exit 5; }
mkdir -p "$sortie"
SOMME_amd64='' SOMME_arm64='' MANIFESTE_amd64='' MANIFESTE_arm64='' COUCHE_amd64='' COUCHE_arm64=''
preparer() { # architecture-oci nom-du-fichier octet-ELF
  local arch=$1 fichier=$2 elf=$3 m couche
  m=$(python3 -I -c 'import json,sys
for m in json.load(open(sys.argv[1]))["manifests"]:
    p = m.get("platform", {})
    if p.get("os") == "linux" and p.get("architecture") == sys.argv[2] and p.get("variant", "v8") in ("v8", ""):
        print(m["digest"]); break' "$tmp/index.json" "$arch")
  [[ "$m" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "ERREUR : aucun manifeste linux/$arch dans l'index figé" >&2; exit 4; }
  recuperer "$tmp/$arch.json" "$base/manifests/$m"
  [ "$(somme_de "$tmp/$arch.json")" = "$m" ] || { echo "ERREUR : le manifeste $arch reçu n'a pas l'empreinte annoncée par l'index" >&2; exit 5; }
  couche=$(python3 -I -c 'import json,sys
c = json.load(open(sys.argv[1]))["layers"]
assert len(c) == 1, "une seule couche attendue"
print(c[0]["digest"])' "$tmp/$arch.json")
  [[ "$couche" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "ERREUR : couche $arch illisible" >&2; exit 4; }
  curl --proto '=https' --tlsv1.2 -fsSL -o "$tmp/$arch.tgz" "$base/blobs/$couche"
  [ "$(somme_de "$tmp/$arch.tgz")" = "$couche" ] || { echo "ERREUR : la couche $arch reçue n'a pas l'empreinte annoncée" >&2; exit 5; }
  mkdir -p "$tmp/x-$arch"
  tar -xzf "$tmp/$arch.tgz" -C "$tmp/x-$arch"
  [ -f "$tmp/x-$arch/garage" ] || { echo "ERREUR : /garage absent de la couche $arch" >&2; exit 4; }
  [ "$(od -An -tx1 -j18 -N1 "$tmp/x-$arch/garage" | tr -d ' \n')" = "$elf" ] || { echo "ERREUR : le binaire $arch n'est pas un ELF de la bonne architecture" >&2; exit 5; }
  install -m 0755 "$tmp/x-$arch/garage" "$sortie/$fichier"
  eval "SOMME_$arch=$(sha256sum "$sortie/$fichier" | cut -d' ' -f1)"
  eval "MANIFESTE_$arch=$m"
  eval "COUCHE_$arch=$couche"
}
preparer amd64 "garage-x86_64-$version" 3e
preparer arm64 "garage-aarch64-$version" b7
cat <<FIN
Binaires écrits : $sortie/garage-x86_64-$version et $sortie/garage-aarch64-$version (à déposer dans le dossier local des postes ou le miroir de binaires du MOA)
Chaîne vérifiée : index $empreinte
  amd64 : manifeste $MANIFESTE_amd64 -> couche $COUCHE_amd64
  arm64 : manifeste $MANIFESTE_arm64 -> couche $COUCHE_arm64
Section à PROPOSER au MOA pour versions.lock (elle n'y entre que sur sa décision) :

[garage-poste]
adr = ADR-07
version = $version
fichier_amd64 = garage-x86_64-$version
sha256_amd64 = $SOMME_amd64
fichier_arm64 = garage-aarch64-$version
sha256_arm64 = $SOMME_arm64
source = extrait de l'image figée [garage] (manifestes et couches ci-dessus, /garage)

(Pour l'Android : [garage-android] sha256 = $SOMME_arm64, même binaire aarch64.)
FIN
