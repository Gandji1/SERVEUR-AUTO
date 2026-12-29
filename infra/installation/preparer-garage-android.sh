#!/usr/bin/env bash
# Prépare le binaire Garage ARM64 du nœud de stockage Android à partir de l'image FIGÉE de versions.lock ([garage], empreinte de
# l'index multi-architectures) : aucune somme n'est inventée, chaque maillon est recalculé. À lancer sur le poste d'administration
# (curl, tar, sha256sum, python3).
#   préparer-garage-android.sh <dossier-de-sortie> [registre]        (registre : défaut mirror.gcr.io ; le registre interne du MOA convient)
# Chaîne vérifiée : sha256(index reçu) = empreinte figée ; sha256(manifeste arm64) = celui que l'index annonce ; sha256(couche reçue)
# = celui que le manifeste annonce ; le binaire est celui de la couche. Écrit <dossier>/garage-aarch64-<version> et AFFICHE la section
# [garage-android] à proposer au MOA (elle n'entre dans versions.lock que par sa décision, ENG-01).
set -euo pipefail
export LC_ALL=C
ICI=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
LOCK=${SOUVERAIN_VERSIONS_LOCK:-$ICI/../../versions.lock}
sortie=${1:?usage : préparer-garage-android.sh <dossier-de-sortie> [registre]}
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
curl --proto '=https' --tlsv1.2 -fsSL -H "Accept: $accept" -o "$tmp/index.json" "$base/manifests/$empreinte"
[ "sha256:$(sha256sum "$tmp/index.json" | cut -d' ' -f1)" = "$empreinte" ] || { echo "ERREUR : l'index reçu n'a pas l'empreinte figée $empreinte" >&2; exit 5; }
arm=$(python3 -I -c 'import json,sys
for m in json.load(open(sys.argv[1]))["manifests"]:
    p = m.get("platform", {})
    if p.get("os") == "linux" and p.get("architecture") == "arm64" and p.get("variant", "v8") in ("v8", ""):
        print(m["digest"]); break' "$tmp/index.json")
[[ "$arm" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "ERREUR : aucun manifeste linux/arm64 dans l'index figé" >&2; exit 4; }
curl --proto '=https' --tlsv1.2 -fsSL -H "Accept: $accept" -o "$tmp/arm.json" "$base/manifests/$arm"
[ "sha256:$(sha256sum "$tmp/arm.json" | cut -d' ' -f1)" = "$arm" ] || { echo "ERREUR : le manifeste arm64 reçu n'a pas l'empreinte annoncée par l'index" >&2; exit 5; }
couche=$(python3 -I -c 'import json,sys
c = json.load(open(sys.argv[1]))["layers"]
assert len(c) == 1, "une seule couche attendue"
print(c[0]["digest"])' "$tmp/arm.json")
[[ "$couche" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "ERREUR : couche illisible" >&2; exit 4; }
curl --proto '=https' --tlsv1.2 -fsSL -o "$tmp/couche.tgz" "$base/blobs/$couche"
[ "sha256:$(sha256sum "$tmp/couche.tgz" | cut -d' ' -f1)" = "$couche" ] || { echo "ERREUR : la couche reçue n'a pas l'empreinte annoncée" >&2; exit 5; }
mkdir -p "$tmp/x" "$sortie"
tar -xzf "$tmp/couche.tgz" -C "$tmp/x"
[ -f "$tmp/x/garage" ] || { echo "ERREUR : /garage absent de la couche" >&2; exit 4; }
[ "$(od -An -tx1 -j18 -N1 "$tmp/x/garage" | tr -d ' \n')" = b7 ] || { echo "ERREUR : le binaire n'est pas un ELF aarch64" >&2; exit 5; }
install -m 0755 "$tmp/x/garage" "$sortie/garage-aarch64-$version"
somme=$(sha256sum "$sortie/garage-aarch64-$version" | cut -d' ' -f1)
cat <<FIN
Binaire écrit : $sortie/garage-aarch64-$version (à déposer dans le dossier local de l'appareil ou le miroir de binaires du MOA)
Chaîne vérifiée : index $empreinte -> manifeste arm64 $arm -> couche $couche
Section à PROPOSER au MOA pour versions.lock (elle n'y entre que sur sa décision) :

[garage-android]
adr = ADR-07
version = $version
fichier = garage-aarch64-$version
source = extrait de l'image figée [garage], manifeste arm64 $arm, couche $couche (/garage)
sha256 = $somme
FIN
