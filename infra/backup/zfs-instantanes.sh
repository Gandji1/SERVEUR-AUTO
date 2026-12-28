#!/usr/bin/env bash
# BAK-05, E-25 §3 — instantanés ZFS HORAIRES du site de sauvegarde, conservés 35 jours, puis purge par le seul compte
# de purge. Exécuté par minuterie systemd sur le site (infra/backup/*.timer), jamais depuis la grappe.
# Chaque instantané est posé sous « hold » (étiquette souverain-35j) : tant que le hold n'est pas levé, même le
# compte de purge ne peut pas le détruire ; la levée n'a lieu qu'après 35 jours d'après l'horloge du site.
# ÉTAT : NON VÉRIFIÉ sur un ZFS réel (ENG-07). `--dry-run` affiche les commandes. Usage :
#   zfs-instantanes.sh creer  [--dry-run] <pool/dataset> ...     (compte sauv-instantanes)
#   zfs-instantanes.sh purger [--dry-run] <pool/dataset> ...     (compte sauv-purge)
set -euo pipefail
MODE="${1:-}"; shift || true
SEC=0
if [ "${1:-}" = "--dry-run" ]; then SEC=1; shift; fi
[ "$#" -ge 1 ] && { [ "$MODE" = creer ] || [ "$MODE" = purger ]; } || { echo "usage : $0 creer|purger [--dry-run] <dataset> ..." >&2; exit 2; }
RETENTION_JOURS=35
ETIQUETTE=souverain-35j
run() { if [ "$SEC" = 1 ]; then echo "zfs $*"; else zfs "$@"; fi; }
for ds in "$@"; do
  case "$ds" in *[!A-Za-z0-9_/.-]*|'') echo "dataset invalide : $ds" >&2; exit 2;; esac
  if [ "$MODE" = creer ]; then
    nom="$ds@h-$(date -u +%Y%m%dT%H%M%SZ)"
    run snapshot "$nom"
    run hold "$ETIQUETTE" "$nom"
  else
    limite=$(date -u -d "-${RETENTION_JOURS} days" +%s)
    if [ "$SEC" = 1 ]; then
      echo "zfs list -H -p -t snapshot -o name,creation -r $ds  # puis release+destroy des instantanés créés avant $limite"
    else
      zfs list -H -p -t snapshot -o name,creation -r "$ds" | while read -r nom creation; do
        case "$nom" in *@h-*) ;; *) continue;; esac
        if [ "$creation" -lt "$limite" ]; then zfs release "$ETIQUETTE" "$nom"; zfs destroy "$nom"; fi
      done
    fi
  fi
done
