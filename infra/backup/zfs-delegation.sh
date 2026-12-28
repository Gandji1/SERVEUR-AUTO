#!/usr/bin/env bash
# BAK-05, E-25 §3 — délégation ZFS du site de sauvegarde : AUCUNE identité de la grappe n'a de droit ZFS.
# Deux comptes locaux au site, aucun mot de passe réseau, aucun accès depuis la grappe :
#   sauv-instantanes : snapshot, hold (crée les instantanés horaires et les pose sous « hold ») ;
#   sauv-purge       : release, destroy (retire un instantané SEULEMENT après 35 j, quand le hold est levé).
# Les identités de la grappe (clé d'écriture Garage, utilisateur « grappe » du rest-server en ajout seul) n'existent
# pas côté ZFS : elles n'atteignent que des API qui ne savent ni détruire ni écraser (voir restic-ajout-seul.md).
# ÉTAT : script écrit, NON VÉRIFIÉ sur un ZFS réel (aucun ZFS sur la machine d'essai, ENG-07). `--dry-run` affiche les
# commandes sans rien exécuter. Usage : zfs-delegation.sh [--dry-run] <pool/dataset> ...
set -euo pipefail
SEC=0
if [ "${1:-}" = "--dry-run" ]; then SEC=1; shift; fi
[ "$#" -ge 1 ] || { echo "usage : $0 [--dry-run] <pool/dataset> ..." >&2; exit 2; }
run() { if [ "$SEC" = 1 ]; then echo "zfs $*"; else zfs "$@"; fi; }
for ds in "$@"; do
  case "$ds" in *[!A-Za-z0-9_/.-]*|'') echo "dataset invalide : $ds" >&2; exit 2;; esac
  # Retire toute délégation existante puis pose la seule voulue (idempotent).
  run unallow -r -u sauv-instantanes "$ds"
  run unallow -r -u sauv-purge "$ds"
  run allow -u sauv-instantanes snapshot,hold,mount "$ds"
  run allow -u sauv-purge release,destroy,mount "$ds"
done
