#!/usr/bin/env bash
# Construit l'installateur Windows « un seul fichier » (double-clic) à partir d'un paquet MSI de l'agent.
#   construire.sh <paquet.msi> [dossier de sortie]      -> SouverainNet-Installer-<version>.exe
# Bibliothèque standard seulement. Le MSI est embarqué ; sa somme SHA-256 est posée dans l'exécutable et contrôlée au lancement.
set -euo pipefail
export LC_ALL=C
ICI=$(cd "$(dirname "$0")" && pwd)
MSI=${1:?usage : construire.sh <paquet.msi> [sortie]}
SORTIE=${2:-.}
NOM=$(basename "$MSI")
[[ "$NOM" =~ ^souverain-agent-([0-9]+\.[0-9]+\.[0-9]+)\.msi$ ]] || { echo "nom de paquet non reconnu : $NOM" >&2; exit 1; }
VERSION=${BASH_REMATCH[1]}
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
cp "$ICI/main_windows.go" "$T/"
cp "$MSI" "$T/paquet.msi"
cp "$ICI/go.mod" "$T/go.mod"
SOMME=$(sha256sum "$MSI" | cut -d' ' -f1)
mkdir -p "$SORTIE"
(cd "$T" && GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -buildvcs=false \
  -ldflags "-s -w -H windowsgui -X main.sommeAttendue=$SOMME -X main.version=$VERSION" -o "$(cd "$OLDPWD" && cd "$SORTIE" && pwd)/SouverainNet-Installer-$VERSION.exe" .)
ls -la "$SORTIE/SouverainNet-Installer-$VERSION.exe"
sha256sum "$SORTIE/SouverainNet-Installer-$VERSION.exe"
