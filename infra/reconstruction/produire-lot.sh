#!/usr/bin/env bash
# Chaîne de construction (ENG-13) : fabrique le lot, le signe, le passe sur un banc SANS RÉSEAU (conteneur `--network none`),
# puis n'atteste (publie) que si la reconstruction a réussi. Un banc de machines vierges réel (PXE) remplace le conteneur
# avec --banc : NON VÉRIFIÉ ici (ENG-07), jamais simulé. Usage :
#   produire-lot.sh SOURCE SORTIE VERSION SEQUENCE DOMAINES CLE_PRIVEE CLE_PUB DEPOT_RESTIC MOT_DE_PASSE_FICHIER
# Variables : SOUVERAIN_CHEMIN_SAUVEGARDE (chemin sauvegardé dans l'instantané, défaut /donnees), SOUVERAIN_COSIGN (binaire), SOUVERAIN_BANC_IMAGE (défaut mirror.gcr.io/library/python:3.13-slim).
set -euo pipefail
[ "$#" -eq 9 ] || { echo "usage : voir l'en-tête" >&2; exit 64; }
source_=$(realpath "$1"); sortie=$(realpath -m "$2"); version=$3; sequence=$4; domaines=$5
cle_privee=$(realpath "$6"); cle_pub=$(realpath "$7"); depot=$(realpath "$8"); mdp=$(realpath "$9")
ici=$(cd "$(dirname "$0")" && pwd)
cosign=${SOUVERAIN_COSIGN:-$(command -v cosign)}
image=${SOUVERAIN_BANC_IMAGE:-mirror.gcr.io/library/python:3.13-slim}
python3 -I "$ici/lot.py" fabriquer --source "$source_" --sortie "$sortie" --version "$version" --sequence "$sequence" \
  --domaines "$domaines" --cle-privee "$cle_privee"
banc=$(mktemp -d)
trap 'rm -rf "$banc"' EXIT
chmod 755 "$banc"
# Banc : machine vierge simulée par un conteneur neuf, sans réseau, système de fichiers racine en lecture seule.
docker run --rm --network none --read-only --tmpfs /tmp --user "$(id -u):$(id -g)" \
  -v "$ici:/opt/reconstruction:ro" -v "$sortie:/lot:ro" -v "$cosign:/usr/local/bin/cosign:ro" -v "$cle_pub:/cle.pub:ro" \
  -v "$depot:/depot:ro" -v "$mdp:/mdp:ro" -v "$banc:/banc" \
  -e SOUVERAIN_COSIGN=/usr/local/bin/cosign -e PYTHONDONTWRITEBYTECODE=1 "$image" \
  python3 -I /opt/reconstruction/reconstruire.py --lot /lot --cle /cle.pub --racine /banc/racine --etat /banc/etat \
  --depot /depot --mot-de-passe-fichier /mdp --cible /banc/donnees --chemin-sauvegarde "${SOUVERAIN_CHEMIN_SAUVEGARDE:-/donnees}" --rapport /banc/rapport.json
python3 -I "$ici/lot.py" attester-banc --lot "$sortie" --cle "$cle_pub" --cle-privee "$cle_privee" --rapport "$banc/rapport.json"
python3 -I "$ici/lot.py" verifier --lot "$sortie" --cle "$cle_pub" --exiger-banc
