#!/bin/sh
# Services du socle, sans aucune dépendance à la grappe (AUT-02). SOCLE_PAIR : l'autre socle du site.
set -eu
case "${1:-socle}" in
  client) exec sleep infinity ;;
esac
# Redémarrage après coupure : aucun reste de l'exécution précédente (PID, sockets) ne bloque le démarrage.
rm -rf /run/chrony /run/pdns-recursor /run/chrony.conf
mkdir -p /run/chrony
# Temps (INF-08, ADR-44) : en simulation, pas de GNSS ; référence locale en orphelin, comparée au pair.
sed "s/@PAIR@/${SOCLE_PAIR}/" /etc/socle/chrony.conf > /run/chrony.conf
chronyd -x -f /run/chrony.conf
# Noms internes (INF-12, ADR-43).
mkdir -p /run/pdns-recursor && pdns_recursor --config-dir=/etc/socle --daemon=yes --socket-dir=/run/pdns-recursor
# Déverrouillage (AUT-04, ADR-25) : clés Tang propres à chaque socle.
mkdir -p /var/db/tang && [ -n "$(ls /var/db/tang)" ] || /usr/libexec/tangd-keygen /var/db/tang
socat TCP-LISTEN:7500,fork,reuseaddr EXEC:"/usr/libexec/tangd /var/db/tang" &
# Miroir des paquets système (OBS-07).
cd /srv/miroir && python3 -m http.server 8080 >/dev/null 2>&1 &
# DHCP interne : configuration validée au démarrage (l'attribution réelle exige le réseau physique du site).
kea-dhcp4 -t /etc/socle/kea-dhcp4.conf >/dev/null
echo "socle prêt"
exec sleep infinity
