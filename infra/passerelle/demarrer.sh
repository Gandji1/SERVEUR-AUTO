#!/bin/sh
# PKI-07 : démarre Caddy sur la dernière configuration VALIDE ET APPLIQUÉE conservée localement
# (E-06 §2 : sans registre ni réseau, la passerelle repart seule). Repli sur la configuration initiale de l'image
# seulement si aucune n'est conservée, ou si la copie conservée ne passe plus la validation.
set -eu
DERNIERE_VALIDE=${DERNIERE_VALIDE:-/data/derniere-valide.caddyfile}
INITIALE=${INITIALE:-/etc/caddy/Caddyfile}
SOCKET_ADMIN=${SOCKET_ADMIN:-/run/passerelle/admin.sock}
rm -f "$SOCKET_ADMIN"
config=$INITIALE
if [ -s "$DERNIERE_VALIDE" ]; then
  if caddy validate --config "$DERNIERE_VALIDE" --adapter caddyfile >/dev/null 2>&1; then
    config=$DERNIERE_VALIDE
  else
    echo "demarrer : la dernière configuration conservée est invalide, repli sur la configuration initiale" >&2
  fi
fi
# PKI-08 : purge horaire des journaux (site peu fréquenté compris).
( while sleep "${PERIODE_PURGE:-3600}"; do /usr/local/bin/purger-journal.sh || true; done ) &
echo "demarrer : configuration $config" >&2
exec caddy run --config "$config" --adapter caddyfile
