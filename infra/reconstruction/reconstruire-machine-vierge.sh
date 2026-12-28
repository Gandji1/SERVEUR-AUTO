#!/usr/bin/env bash
# Point d'entrée sur une MACHINE VIERGE (démarrée par PXE ou clé d'installation) pour reconstruire une région : tout vient du
# support déconnecté monté sous $SUPPORT (lot, clé publique du MOA, copie déconnectée de la sauvegarde, cosign, python3).
# Usage : reconstruire-machine-vierge.sh SUPPORT [--autoriser-reseau-interne]
# NON VÉRIFIÉ sur du matériel réel (PXE, disques, temps ≤ 24 h) : seule l'exécution en conteneur sans réseau est éprouvée
# (tests/integration/reconstruction-banc.test.ts). Le partitionnement, l'installation du système (image-systeme/) et la
# jonction des nœuds à k3s dépendent du matériel et d'une décision MOA (docs/suivi/coordination.md) : non fournis ici.
set -euo pipefail
support=${1:?support monté requis}; shift || true
ici=$(cd "$(dirname "$0")" && pwd)
export SOUVERAIN_COSIGN="${SOUVERAIN_COSIGN:-$support/outils-amorcage/cosign}"
exec python3 -I "$ici/reconstruire.py" --lot "$support/lot" --cle "$support/cle-moa.pub" --racine /var/lib/souverain/lot \
  --etat /var/lib/souverain/etat-lot --depot "$support/sauvegarde-deconnectee" \
  --mot-de-passe-fichier "$support/secrets/mot-de-passe-restic" --chemin-sauvegarde "${SOUVERAIN_CHEMIN_SAUVEGARDE:?chemin sauvegardé requis}" --cible /var/lib/souverain/restauration \
  --rapport /var/lib/souverain/rapport-reconstruction.json --banc materiel "$@"
