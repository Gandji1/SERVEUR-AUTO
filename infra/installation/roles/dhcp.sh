#!/usr/bin/env bash
# Rôle « dhcp » (INF-12, INF-17, AUT-01, ADR-43) : Kea DHCPv4 sur une machine du socle. Paquet de la distribution à la version
# figée de versions.lock ([kea-dhcp4-server]). La configuration dérive de infra/socle/socle/kea-dhcp4.conf (modèle du banc) ;
# seules les valeurs de l'inventaire y sont posées (machines[].dhcp : réseau, plage, routeur, serveurs de noms et de temps). Les
# deux socles d'un même réseau distribuent des plages DISJOINTES (le validateur refuse un chevauchement). La configuration est
# VALIDÉE par « kea-dhcp4 -t » avant d'être installée : une configuration refusée n'écrase jamais la précédente.
# Le plan d'adressage est une décision du MOA (INF-17, docs/suivi/coordination.md).
# NON VÉRIFIÉ : attribution réelle d'adresses sur le réseau physique du site (la configuration est lue et acceptée par le vrai
# Kea, l'attribution exige un réseau et des clients).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_DHCP_UNITES="kea-dhcp4-server"
ROLE_DHCP_FICHIERS="/etc/kea/kea-dhcp4.conf"

dhcp_paquets() { installer_paquets kea-dhcp4-server; }

dhcp_config() {
  [ -n "${INV_DHCP_RESEAU:-}" ] || die "$E_INVENTAIRE" "bloc dhcp absent pour $INV_MACHINE"
  local modele=$DEPOT/infra/socle/socle/kea-dhcp4.conf tmp
  tmp=$(mktemp)
  # shellcheck disable=SC2064
  trap "rm -f '$tmp'" RETURN
  python3 -I "$INSTALL_DIR/lib/kea.py" "$modele" "$INV_INTERFACE" "$INV_DHCP_RESEAU" "$INV_DHCP_DEBUT" "$INV_DHCP_FIN" "$INV_DHCP_ROUTEUR" \
    "${INV_DHCP_DNS:--}" "${INV_DHCP_NTP:--}" "${INV_DHCP_BAIL:-3600}" >"$tmp"
  if [ "$SIMULER" != 1 ]; then
    if command -v kea-dhcp4 >/dev/null 2>&1; then
      kea-dhcp4 -t "$tmp" >/dev/null 2>&1 || die 1 "Kea refuse la configuration produite (kea-dhcp4 -t) : rien n'est installé, la configuration précédente est conservée"
    else
      journal ALERTE "kea-dhcp4 absent : configuration non validée avant installation (arborescence d'essai sans paquet)"
    fi
  else
    journal SIMULER "validerait la configuration par kea-dhcp4 -t avant de l'installer"
  fi
  ecrire_fichier /etc/kea/kea-dhcp4.conf 0644 <"$tmp"
  creer_dossier /var/lib/kea 0755
}

dhcp_service() { service_converger kea-dhcp4-server; }

dhcp_verifier() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "vérifierait la configuration installée (kea-dhcp4 -t) et le service kea-dhcp4-server"; return 0; fi
  if command -v kea-dhcp4 >/dev/null 2>&1; then
    kea-dhcp4 -t "$(chemin /etc/kea/kea-dhcp4.conf)" >/dev/null 2>&1 || die 1 "la configuration Kea installée est refusée par kea-dhcp4 -t"
    journal INFO "configuration Kea installée valide"
  else
    journal ALERTE "kea-dhcp4 absent : configuration installée non vérifiée"
  fi
  if systemd_actif; then
    systemctl is-active --quiet kea-dhcp4-server || die 1 "kea-dhcp4-server n'est pas actif (journalctl -u kea-dhcp4-server)"
  else
    journal ALERTE "pas de systemd actif : service Kea non vérifié"
  fi
}

role_dhcp() {
  a_le_role dhcp || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle dhcp dans l'inventaire"
  etape dhcp paquets dhcp_paquets
  etape dhcp configuration dhcp_config
  etape dhcp service dhcp_service
  etape dhcp verification dhcp_verifier
}
