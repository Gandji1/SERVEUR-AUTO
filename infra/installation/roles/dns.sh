#!/usr/bin/env bash
# Rôle « dns » (§9.5, ADR-10, DNS-11 à DNS-15, E-35) : PowerDNS Authoritative (primaire MASQUÉ ou secondaire) et,
# si l'inventaire le demande, un frontal dnsdist (DNS chiffré 853/443, port 53 limité en débit).
# Réutilise infra/dns/pdns-primaire.conf et pdns-secondaire.conf (valeurs @…@ posées ici). Images figées PAR
# EMPREINTE (versions.lock), tirées du miroir du MOA, exécutées en services systemd par le moteur de conteneurs
# présent sur la machine (décision B7). La configuration dnsdist est CALCULÉE par apps/api/src/outils/dnsdist-conf.ts
# (jamais écrite à la main) ; sans Node ni ce fichier compilé, le MOA fournit dnsdist.conf produit sur son poste.
# Les zones et enregistrements ne sont PAS écrits ici : le réconciliateur de l'API les crée (INV-05).
# NON VÉRIFIÉ : cohabitation sur machine réelle (adresse du frontal distincte de celle de PowerDNS), DoT/DoH avec
# certificat de la PKI, IPv6, pare-feu de la zone de santé.
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_DNS_UNITES="souverain-pdns souverain-dnsdist"
ROLE_DNS_FICHIERS="/etc/souverain/dns/interne/zone-admin.zone /etc/souverain/dns/portail/enregistrements-portail.json /etc/souverain/dns/interne/recursor-admin.yml /etc/powerdns/recursor.d/souverain-admin.yml /etc/souverain/dns/pdns.conf /etc/souverain/dns/dnsdist.conf /etc/souverain/dns/cert.pem /etc/souverain/dns/cle.pem /etc/systemd/system/souverain-pdns.service /etc/systemd/system/souverain-dnsdist.service"

dns_images() {
  PDNS_IMAGE=$(image_figee pdns-auth "$INV_REGISTRE")
  DNSDIST_IMAGE=$(image_figee dnsdist "$INV_REGISTRE")
  MOTEUR=$(moteur_conteneurs)
}

dns_secrets() {
  if [ "$INV_DNS_FONCTION" = primaire ]; then
    secret_local cle-api-dns 24 >/dev/null
    secret_local cle-tsig 32 >/dev/null
    journal INFO "secrets du primaire prêts : à copier hors dépôt vers les secondaires (cle-api-dns) et vers l'API (SOUVERAIN_DNS_CLE_API, SOUVERAIN_DNS_CLE_TSIG)"
  else
    secret_fourni cle-api-dns "clé d'API PowerDNS du primaire, copiée par le MOA" >/dev/null
  fi
}

dns_configuration() {
  local modele cle
  modele=$DEPOT/infra/dns/pdns-$INV_DNS_FONCTION.conf
  grep -q '^local-address=0.0.0.0$' "$modele" || die "$E_VERSION" "modèle $modele modifié (local-address) : adapter l'installateur (ENG-01)"
  if [ "$SIMULER" = 1 ]; then cle='<clé d'"'"'API générée ou fournie>'; else cle=$(cat "$SECRETS/cle-api-dns"); fi
  sed -e "s#^local-address=0.0.0.0\$#local-address=$INV_DNS_ADRESSE#" \
    -e "s#@SECONDAIRES@#$INV_DNS_SECONDAIRES#" -e "s#@PRIMAIRE@#$INV_DNS_PRIMAIRE#" \
    -e "s#@RESEAU_ADMINISTRATION@#$INV_DNS_ADMIN#" -e "s#@CLE_API@#$cle#" "$modele" |
    ecrire_fichier /etc/souverain/dns/pdns.conf 0600
  if [ "$SIMULER" != 1 ] && grep -q '@[A-Z_]*@' "$(chemin /etc/souverain/dns/pdns.conf)"; then
    die 1 "valeur @…@ non posée dans pdns.conf (inventaire incomplet) : $(grep -o '@[A-Z_]*@' "$(chemin /etc/souverain/dns/pdns.conf)" | sort -u | paste -sd' ' -)"
  fi
  creer_dossier /var/lib/souverain/pdns 0700
}

dns_unite_pdns() {
  ecrire_fichier /etc/systemd/system/souverain-pdns.service 0644 <<UNIT
# Écrit par infra/installation (rôle dns). Image figée par empreinte ; aucune récursion (DNS-11).
[Unit]
Description=PowerDNS faisant autorité ($INV_DNS_FONCTION, SouverainNet)
After=network-online.target
Wants=network-online.target

[Service]
Restart=always
RestartSec=5s
ExecStartPre=-$MOTEUR rm -f souverain-pdns
ExecStart=$MOTEUR run --rm --pull=never --name souverain-pdns --network host \\
  -v /etc/souverain/dns/pdns.conf:/etc/powerdns/pdns.conf:ro -v /var/lib/souverain/pdns:/var/lib/powerdns $PDNS_IMAGE
ExecStop=$MOTEUR stop -t 10 souverain-pdns

[Install]
WantedBy=multi-user.target
UNIT
  service_converger souverain-pdns
}

dns_certificat() {
  [ -n "$INV_DNS_FRONTAL_ADRESSE" ] || return 0
  local d
  d=$(chemin /etc/souverain/dns)
  if [ "$INV_DNS_CERT_PROVISOIRE" = oui ]; then
    if [ "$SIMULER" = 1 ]; then
      journal SIMULER "générerait un certificat PROVISOIRE auto-signé (30 jours) pour le frontal si absent ou proche de l'échéance (à remplacer par celui de la PKI)"
      return 0
    fi
    command -v openssl >/dev/null || die "$E_PREREQUIS" "openssl absent"
    mkdir -p "$d"
    chmod 0750 "$d"
    if [ ! -s "$d/cert.pem" ] || ! openssl x509 -checkend 604800 -noout -in "$d/cert.pem" >/dev/null 2>&1; then
      openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 30 -subj "/CN=resolution.$INV_DOMAINE" \
        -addext "subjectAltName=DNS:resolution.$INV_DOMAINE,IP:$INV_DNS_FRONTAL_ADRESSE" \
        -keyout "$d/cle.pem" -out "$d/cert.pem" 2>/dev/null
      chmod 0644 "$d/cert.pem" "$d/cle.pem"
      CHANGE=1
      journal ALERTE "certificat PROVISOIRE auto-signé posé pour le frontal : à remplacer par un certificat de la PKI du MOA (INF-05)"
    else
      journal INFO "certificat provisoire encore valide"
    fi
  else
    local c k
    c=$(secret_fourni dnsdist-cert.pem "certificat du frontal délivré par la PKI du MOA")
    k=$(secret_fourni dnsdist-cle.pem "clé privée du frontal, fournie par le MOA")
    if [ "$SIMULER" != 1 ]; then
      mkdir -p "$d"
      chmod 0750 "$d"
      ecrire_fichier /etc/souverain/dns/cert.pem 0644 <"$(chemin "$c")"
      ecrire_fichier /etc/souverain/dns/cle.pem 0644 <"$(chemin "$k")"
    fi
  fi
}

dns_dnsdist_conf() {
  [ -n "$INV_DNS_FRONTAL_ADRESSE" ] || return 0
  local exts zones sec json outil
  outil=$DEPOT/apps/api/dist/outils/dnsdist-conf.js
  exts=${INV_DNS_EXTENSIONS//,/\",\"}
  zones=${exts:+\"$exts\"}
  sec=$(printf '%s' "$INV_DNS_TOUS_SECONDAIRES" | sed 's#\([^,]*\)#"\1:53"#g')
  json="{\"zonesSouveraines\":[$zones],\"zoneAmorcage\":\"$INV_DOMAINE\",\"reseauxLocaux\":[$(printf '%s' "$INV_DNS_FRONTAL_RESEAUX" | sed 's#\([^,]*\)#"\1"#g')],\"secondaires\":[$sec],\"certificat\":\"/etc/dnsdist/cert.pem\",\"cle\":\"/etc/dnsdist/cle.pem\",\"debitParSource\":$INV_DNS_DEBIT}"
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "calculerait la configuration dnsdist avec apps/api/dist/outils/dnsdist-conf.js (ou utiliserait dnsdist.conf fourni par le MOA) → /etc/souverain/dns/dnsdist.conf"
    return 0
  fi
  if command -v node >/dev/null 2>&1 && [ -f "$outil" ]; then
    printf '%s' "$json" | node "$outil" | ecrire_fichier /etc/souverain/dns/dnsdist.conf 0644
  elif [ -s "$SECRETS/dnsdist.conf" ]; then
    journal ALERTE "dnsdist.conf fourni par le MOA utilisé tel quel (non recalculé ici)"
    ecrire_fichier /etc/souverain/dns/dnsdist.conf 0644 <"$SECRETS/dnsdist.conf"
  else
    die "$E_PREREQUIS" "configuration dnsdist introuvable : construire l'outil (npx tsc -b apps/api, Node 26 requis) ou déposer dnsdist.conf calculé dans $SECRETS_LOGIQUE"
  fi
}

dns_unite_dnsdist() {
  [ -n "$INV_DNS_FRONTAL_ADRESSE" ] || return 0
  local a=$INV_DNS_FRONTAL_ADRESSE
  ecrire_fichier /etc/systemd/system/souverain-dnsdist.service 0644 <<UNIT
# Écrit par infra/installation (rôle dns). Les ports ne sont publiés QUE sur l'adresse du frontal : PowerDNS reste
# sur son adresse d'autorité (aucune adresse partagée). La source des requêtes est conservée (DNS-14).
[Unit]
Description=dnsdist, frontal DNS chiffré (SouverainNet)
After=network-online.target souverain-pdns.service
Wants=network-online.target

[Service]
Restart=always
RestartSec=5s
ExecStartPre=-$MOTEUR rm -f souverain-dnsdist
ExecStart=$MOTEUR run --rm --pull=never --name souverain-dnsdist \\
  -p $a:53:53/udp -p $a:53:53/tcp -p $a:853:853/tcp -p $a:443:443/tcp \\
  -v /etc/souverain/dns/dnsdist.conf:/etc/dnsdist/dnsdist.conf:ro \\
  -v /etc/souverain/dns/cert.pem:/etc/dnsdist/cert.pem:ro -v /etc/souverain/dns/cle.pem:/etc/dnsdist/cle.pem:ro $DNSDIST_IMAGE
ExecStop=$MOTEUR stop -t 10 souverain-dnsdist

[Install]
WantedBy=multi-user.target
UNIT
  service_converger souverain-dnsdist
}

# Résolution INTERNE du nom d'administration (INF-12 : zone interne servie localement, jamais dans la zone publique d'amorçage).
# N'existe que si l'inventaire déclare `acces_admin` : sinon rien n'est écrit. Les adresses sont celles des machines `passerelle`
# de l'inventaire. Les deux fichiers sont ceux qu'un résolveur du réseau d'administration charge (auth_zones du Recursor, comme
# la zone interne du socle) ; ils ne sont posés dans /etc/powerdns/recursor.d que si le Recursor est installé sur cette machine.
dns_acces_admin() {
  local h=$INV_ACCES_ADMIN_HOTE p yml
  [ -n "$INV_PASSERELLES" ] || die "$E_INVENTAIRE" "acces_admin : aucune machine passerelle dans l'inventaire : rien à résoudre"
  {
    printf '; Écrit par infra/installation (rôle dns) : zone INTERNE du nom d'"'"'administration. Jamais publiée.\n'
    # shellcheck disable=SC2016
    printf '$ORIGIN %s.\n$TTL 300\n' "$h"
    printf '@ IN SOA %s. exploitation.%s. 1 3600 600 86400 300\n@ IN NS %s.\n' "$h" "$INV_DOMAINE" "$h"
    for p in $INV_PASSERELLES; do printf '@ IN A %s\n' "${p#*=}"; done
  } | ecrire_fichier /etc/souverain/dns/interne/zone-admin.zone 0644
  yml=$(printf 'recursor:\n  auth_zones:\n    - zone: %s\n      file: /etc/souverain/dns/interne/zone-admin.zone\n' "$h")
  printf '# Écrit par infra/installation (rôle dns) : zone interne du nom d'"'"'administration, servie localement par le résolveur.\n%s\n' "$yml" |
    ecrire_fichier /etc/souverain/dns/interne/recursor-admin.yml 0644
  if [ -d "$(chemin /etc/powerdns/recursor.d)" ]; then
    printf '# Écrit par infra/installation (rôle dns).\n%s\n' "$yml" | ecrire_fichier /etc/powerdns/recursor.d/souverain-admin.yml 0644
  fi
  journal ALERTE "nom d'administration $h : fichiers posés dans /etc/souverain/dns/interne ; à charger par le résolveur des postes d'administration (auth_zones du Recursor) : NON VÉRIFIÉ sur machine réelle"
}

# Résolution PUBLIQUE du nom du portail des clients (D32). N'existe que si l'inventaire déclare `portail_clients` : sinon rien n'est écrit.
# INV-05 : les enregistrements publics sont créés par le réconciliateur de l'API depuis la configuration SOUVERAIN_DNS_CONFIG (clé
# `amorcage`) ; ce rôle n'écrit donc PAS dans une zone : il pose l'enregistrement PRÊT à y copier (adresses des passerelles de l'inventaire).
dns_portail_clients() {
  local h=$INV_PORTAIL_CLIENTS_HOTE p liste="" sep=""
  [ -n "$INV_PASSERELLES" ] || die "$E_INVENTAIRE" "portail_clients : aucune machine passerelle dans l'inventaire : rien à résoudre"
  for p in $INV_PASSERELLES; do
    liste="$liste$sep{\"content\":\"${p#*=}\"}"
    sep=","
  done
  printf '{"name":"%s.","type":"A","ttl":300,"records":[%s]}\n' "$h" "$liste" | ecrire_fichier /etc/souverain/dns/portail/enregistrements-portail.json 0644
  journal ALERTE "nom du portail $h : enregistrement A posé dans /etc/souverain/dns/portail/enregistrements-portail.json ; à ajouter à la clé amorcage de SOUVERAIN_DNS_CONFIG (le réconciliateur le publie, INV-05) : NON VÉRIFIÉ sur zone publique réelle"
}

role_dns() {
  a_le_role dns || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle dns dans l'inventaire"
  [ -n "${INV_DNS_FONCTION:-}" ] || die "$E_INVENTAIRE" "bloc dns absent pour $INV_MACHINE"
  # Les images et le moteur sont résolus à chaque passage (variables de l'unité) ; seuls le tirage et les écritures sont des étapes.
  dns_images
  etape dns images_tirees "dns_tirer_toutes"
  etape dns secrets dns_secrets
  etape dns configuration dns_configuration
  etape dns unite-pdns dns_unite_pdns
  etape dns certificat dns_certificat
  etape dns configuration-frontal dns_dnsdist_conf
  etape dns unite-frontal dns_unite_dnsdist
  if [ -n "${INV_ACCES_ADMIN_RESEAU:-}" ]; then etape dns acces-admin dns_acces_admin; fi
  if [ -n "${INV_PORTAIL_CLIENTS_HOTE:-}" ]; then etape dns portail-clients dns_portail_clients; fi
}

dns_tirer_toutes() {
  tirer_image "$MOTEUR" "$PDNS_IMAGE"
  [ -z "$INV_DNS_FRONTAL_ADRESSE" ] || tirer_image "$MOTEUR" "$DNSDIST_IMAGE"
}
