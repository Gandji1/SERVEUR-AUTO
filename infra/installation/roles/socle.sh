#!/usr/bin/env bash
# Rôle « socle » (AUT-01, INF-08, INF-12, AUT-04) : temps (chrony), noms internes (PowerDNS Recursor), Tang. Réutilise
# les configurations de infra/socle/socle ; paquets aux versions figées de versions.lock ; aucun service de la grappe.
# NON LIVRÉ ici (voir docs/exploitation/installation.md §6) : DHCP (kea : plan d'adressage à fixer par le MOA,
# INF-17), miroir d'images Zot (la première image ne peut venir du miroir qu'elle sert : amorçage à décider),
# miroir de paquets signé, récepteur GNSS (matériel : non vérifié).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_SOCLE_UNITES="chrony pdns-recursor tangd.socket"
ROLE_SOCLE_FICHIERS="/etc/chrony/chrony.conf /etc/powerdns/recursor.yml /etc/souverain/socle/site.zone /etc/systemd/system/tangd.socket.d/souverain.conf /etc/systemd/resolved.conf.d/souverain.conf"

socle_paquets() {
  installer_paquets chrony pdns-recursor tang clevis
}

socle_resolved() {
  # Ubuntu fait écouter systemd-resolved sur 127.0.0.53:53 : le résolveur du socle (53 sur toutes les adresses) ne
  # démarre pas tant que ce relais n'est pas désactivé.
  ecrire_fichier /etc/systemd/resolved.conf.d/souverain.conf 0644 <<'CONF'
# Écrit par infra/installation (rôle socle) : le port 53 est tenu par le résolveur du socle.
[Resolve]
DNSStubListener=no
CONF
  if [ "$SIMULER" != 1 ] && systemd_actif && [ "$CHANGE" = 1 ]; then systemctl restart systemd-resolved || true; fi
}

socle_temps() {
  [ -n "$INV_SOCLE_PAIR" ] || die "$E_INVENTAIRE" "bloc socle.pair absent pour $INV_MACHINE"
  local modele=$DEPOT/infra/socle/socle/chrony.conf
  grep -q '@PAIR@' "$modele" || die "$E_VERSION" "modèle $modele modifié : @PAIR@ introuvable (adapter l'installateur, ENG-01)"
  sed "s#@PAIR@#$INV_SOCLE_PAIR#" "$modele" | ecrire_fichier /etc/chrony/chrony.conf 0644
  service_converger chrony
}

socle_noms() {
  local zone=$DEPOT/infra/socle/socle/recursor.yml s nom adr
  grep -q '/etc/socle/site.zone' "$zone" || die "$E_VERSION" "modèle $zone modifié : chemin de zone introuvable (adapter l'installateur, ENG-01)"
  # Le modèle du banc force setuid/setgid root (conteneur) : le paquet de la distribution tourne sous son compte.
  grep -v -E '^[[:space:]]*set(u|g)id:' "$zone" | sed 's#/etc/socle/site.zone#/etc/souverain/socle/site.zone#' |
    ecrire_fichier /etc/powerdns/recursor.yml 0644
  {
    # shellcheck disable=SC2016
    printf '$ORIGIN site.souverain.internal.\n$TTL 300\n'
    local premier=""
    for s in $INV_SOCLES; do premier=${premier:-${s%%=*}}; done
    printf '@        IN SOA %s.site.souverain.internal. exploitation.site.souverain.internal. 1 3600 600 86400 300\n' "$premier"
    for s in $INV_SOCLES; do printf '@        IN NS  %s\n' "${s%%=*}"; done
    for s in $INV_SOCLES; do
      nom=${s%%=*}
      adr=${s#*=}
      printf '%-8s IN A   %s\n' "$nom" "$adr"
      printf '%-8s IN A   %s\n' "tang-$nom" "$adr"
      printf '%-8s IN A   %s\n' "miroir" "$adr"
      printf '%-8s IN A   %s\n' "registre" "$adr"
    done
  } | ecrire_fichier /etc/souverain/socle/site.zone 0644
  service_converger pdns-recursor
}

socle_tang() {
  ecrire_fichier /etc/systemd/system/tangd.socket.d/souverain.conf 0644 <<'CONF'
# Écrit par infra/installation (rôle socle) : Tang écoute sur le port 7500 du plan d'adressage (AUT-04).
[Socket]
ListenStream=
ListenStream=7500
CONF
  # Clés propres à chaque socle, tirées sur place par Tang lui-même, jamais copiées d'ailleurs.
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "générerait les clés Tang de ce socle (/var/db/tang) si le dossier est vide"
  else
    mkdir -p "$(chemin /var/db/tang)"
    if [ -z "$(ls -A "$(chemin /var/db/tang)")" ]; then
      if [ -x /usr/libexec/tangd-keygen ]; then
        /usr/libexec/tangd-keygen "$(chemin /var/db/tang)"
        journal INFO "clés Tang générées sur place (non affichées)"
      elif [ -n "$RACINE" ]; then
        journal ALERTE "tangd-keygen absent (arborescence d'essai) : clés Tang non générées"
      else
        die "$E_PREREQUIS" "tangd-keygen absent : le paquet tang n'est pas installé"
      fi
    fi
  fi
  service_converger tangd.socket
}

role_socle() {
  a_le_role socle || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle socle dans l'inventaire"
  etape socle paquets socle_paquets
  etape socle resolved socle_resolved
  etape socle temps socle_temps
  etape socle noms socle_noms
  etape socle tang socle_tang
}
