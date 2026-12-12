#!/bin/sh
# PKI-07 : applique une configuration générée depuis le registre — validée d'abord, appliquée de façon atomique
# par l'API d'administration de Caddy, qui n'écoute que sur une socket unix de mode 0700 (jamais sur le réseau).
# La dernière configuration VALIDE ET APPLIQUÉE est conservée localement (copie atomique : écriture dans un
# fichier voisin puis renommage) ; sans le registre, la passerelle redémarre avec elle.
#
# Usage : appliquer.sh appliquer <Caddyfile> | restaurer
# Environnement : SOCKET_ADMIN (défaut /run/passerelle/admin.sock), DERNIERE_VALIDE (défaut /data/derniere-valide.caddyfile)
# Codes de retour : 0 appliquée ; 2 configuration invalide (rien n'est changé) ; 3 rechargement refusé par Caddy
# (l'ancienne configuration reste en service : le chargement de Caddy est atomique) ; 4 socket d'administration
# mal protégée ; 64 usage.
set -eu
SOCKET_ADMIN=${SOCKET_ADMIN:-/run/passerelle/admin.sock}
DERNIERE_VALIDE=${DERNIERE_VALIDE:-/data/derniere-valide.caddyfile}

controler_socket() {
  dossier=$(dirname "$SOCKET_ADMIN")
  mode=$(stat -c '%a' "$dossier")
  if [ "$mode" != "700" ]; then
    echo "appliquer : le dossier de la socket d'administration est en mode $mode, 700 exigé" >&2
    exit 4
  fi
}

recharger() {
  caddy reload --config "$1" --adapter caddyfile --address "unix/$SOCKET_ADMIN" >/dev/null || return 3
}

case ${1:-} in
  appliquer)
    [ $# -eq 2 ] || { echo "usage : appliquer.sh appliquer <Caddyfile>" >&2; exit 64; }
    candidate=$2
    controler_socket
    caddy validate --config "$candidate" --adapter caddyfile >/dev/null 2>&1 || {
      caddy validate --config "$candidate" --adapter caddyfile 2>&1 | tail -n 5 >&2 || true
      echo "appliquer : configuration invalide, la configuration en service est conservée" >&2
      exit 2
    }
    recharger "$candidate" || { echo "appliquer : rechargement refusé, configuration en service conservée" >&2; exit 3; }
    mkdir -p "$(dirname "$DERNIERE_VALIDE")"
    cp "$candidate" "$DERNIERE_VALIDE.tmp"
    mv -f "$DERNIERE_VALIDE.tmp" "$DERNIERE_VALIDE"
    ;;
  restaurer)
    [ -s "$DERNIERE_VALIDE" ] || { echo "restaurer : aucune configuration valide conservée" >&2; exit 2; }
    controler_socket
    recharger "$DERNIERE_VALIDE" || exit 3
    ;;
  *)
    echo "usage : appliquer.sh appliquer <Caddyfile> | restaurer" >&2
    exit 64
    ;;
esac
