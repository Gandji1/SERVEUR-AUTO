#!/usr/bin/env bash
# Remplace l'image d'essai d'un manifeste par l'image DÉSIGNÉE PAR EMPREINTE (SEC-11 : « déployée par empreinte »).
# Usage : rendre.sh api|panneau <registre/dépôt> <sha256:…> [fichier…]   → manifeste rendu sur la sortie standard.
# L'empreinte est celle du REGISTRE (manifeste déposé et signé par la chaîne T2-06), pas l'identifiant local de
# l'image construite : tant que cette chaîne n'a pas déposé l'image, il n'y a pas d'empreinte à poser. N'applique rien.
set -euo pipefail
cible=${1:-}
depot=${2:-}
empreinte=${3:-}
case "$cible" in api | panneau) ;; *)
  echo "usage : rendre.sh api|panneau <registre/dépôt> <sha256:…> [fichier…]" >&2
  exit 2
  ;;
esac
[[ "$depot" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{2,5})?(/[a-z0-9._-]+)+$ ]] || { echo "dépôt invalide : $depot" >&2; exit 2; }
[[ "$empreinte" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "empreinte invalide (sha256:64 hexadécimaux attendus)" >&2; exit 2; }
shift 3
dossier=$(cd "$(dirname "$0")" && pwd)
if [ "$#" -eq 0 ]; then
  if [ "$cible" = api ]; then set -- "$dossier/../../grappe/plan-de-controle.yaml" "$dossier/api-service.yaml"; else set -- "$dossier/panneau.yaml"; fi
fi
for f in "$@"; do
  sed "s#image: souverainnet/$cible:essai\$#image: $depot@$empreinte#" "$f"
  echo "---"
done
