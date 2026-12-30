#!/usr/bin/env bash
# Sondes APRÈS installation : services, ports, résolution DNS, HTTPS, santé de l'API, par rôle de la machine.
# Ne modifie rien. Code de sortie 0 (aucun ECHEC) ou 1. Une sonde qui exige une machine réelle, un service ou un outil
# absent est IGNORÉE avec son motif, jamais comptée « réussie » (ENG-07).
#
# Usage : verifier-installation.sh --inventaire inventaire.yaml [--machine nom] [--role r1,r2]
# Sondes par rôle :
#   socle            chrony, pdns-recursor, tangd.socket actifs ; ports 53, 123/udp, 7500 ; résolution interne ; annonce Tang
#   serveur-controle k3s, keepalived actifs ; port 6443 ; nœud Ready ; adresse virtuelle de l'API
#   noeud-travail    k3s-agent actif ; port 10250
#   dns              souverain-pdns (et souverain-dnsdist) actifs ; ports ; réponse DNS de chaque service
#   passerelle       souverain-passerelle actif ; ports 80 et 443 ; socket d'administration en mode 0700 ; HTTPS ; avec portail_clients : lien public, page, console et plateforme introuvables (404)
#   identite         souverain-keycloak actif ; port 8443 ; document de découverte du realm plateforme
#   plateforme       déploiements API et panneau prêts ; base prête ; réponse de l'API (401 sans jeton) et du panneau
#   dhcp             kea-dhcp4-server actif ; port 67/udp ; configuration installée acceptée par kea-dhcp4 -t
#   registre-images  souverain-registre actif ; port 5000 ; /v2/ répond 200
#   stockage-blocs   StorageClass longhorn à N répliques ; gestionnaires Longhorn prêts sur les machines porteuses
#   stockage-objets  N instances Garage prêtes, toutes en disposition, au moins 3 zones, sur des nœuds distincts
#   noeud-stockage-poste-*  Garage actif, pairs, nœud en disposition, données dans le dossier déclaré, secrets, démarrage (sur le poste seulement)
#   noeud-stockage-android  Garage actif, pairs de la grappe, nœud en disposition, données sur la carte, secrets, démarrage (dans Termux seulement)
#   bases-postgres   grappe mutualisée : N instances prêtes sur des nœuds distincts, durabilité synchrone
#   bases-mariadb    grappe Galera : condition Ready, N membres sur des nœuds distincts
#   admission        contrôleurs Kyverno prêts, politique de signatures présente (clés cosign : signalé, jamais déduit)
#   pki              souverain-pki actif ; port 9000 ; /health répond 200
#   site-sauvegarde  souverain-garage-site, minuteries ZFS (instantanés horaires, purge) actifs ; ports 3900 ; santé de Garage ; ZFS : IGNORÉ sans zfs
#   supervision      Prometheus, Alertmanager, Loki, Grafana, deux agents Alloy actifs ; ports ; endpoints de disponibilité
#   antivirus        souverain-clamav actif ; port 3310 ; clamd répond PONG et annonce la version figée de ClamAV
#   falco            souverain-falco actif (la détection d'un événement réel n'est PAS sondée : SEC-12)
#   constructeur     espace construction-sources, refus par défaut du réseau, compte de service sans jeton (BuildKit, ADR-55)
#   proxy-sortie     déploiement proxy-sortie prêt, Secret proxy-sortie-pg et refus par défaut (politique réseau) présents
#   gvisor           runsc installé (version figée), RuntimeClass gvisor, étiquette de nœud
# Variables d'essai : SOUVERAIN_RACINE, SOUVERAIN_SS, SOUVERAIN_CURL, SOUVERAIN_DIG, SOUVERAIN_KUBECTL (kubectl d'une grappe d'essai).
set -euo pipefail
INSTALL_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export INSTALL_DIR
# shellcheck source=lib/commun.sh
. "$INSTALL_DIR/lib/commun.sh"
# shellcheck source=lib/donnees.sh
. "$INSTALL_DIR/lib/donnees.sh"
# shellcheck source=lib/garage.sh
. "$INSTALL_DIR/lib/garage.sh"
# shellcheck source=lib/android.sh
. "$INSTALL_DIR/lib/android.sh"
# shellcheck source=lib/poste.sh
. "$INSTALL_DIR/lib/poste.sh"

SS=${SOUVERAIN_SS:-ss}
CURL=${SOUVERAIN_CURL:-curl}
DIG=${SOUVERAIN_DIG:-dig}
INVENTAIRE=""
MACHINE=""
ROLES=""
while [ $# -gt 0 ]; do
  case "$1" in
    --inventaire) INVENTAIRE=${2:-}; shift 2 ;;
    --machine) MACHINE=${2:-}; shift 2 ;;
    --role) ROLES=${2:-}; shift 2 ;;
    -h | --help) sed -n '2,31p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "usage : verifier-installation.sh --inventaire f [--machine m] [--role r1,r2]" >&2; exit "$E_USAGE" ;;
  esac
done
[ -n "$INVENTAIRE" ] || { echo "usage : verifier-installation.sh --inventaire f [--machine m] [--role r1,r2]" >&2; exit "$E_USAGE"; }
[ -n "$MACHINE" ] || MACHINE=$(hostname -s)
charger_inventaire "$INVENTAIRE" "$MACHINE"
ROLES=${ROLES//,/ }
[ -n "$ROLES" ] || ROLES=$INV_ROLES

NB_ECHECS=0
NB_OK=0
NB_IGNORES=0
ok() { printf 'OK      %s : %s\n' "$1" "$2"; NB_OK=$((NB_OK + 1)); }
echec() { printf 'ECHEC   %s : %s\n' "$1" "$2"; NB_ECHECS=$((NB_ECHECS + 1)); }
ignore() { printf 'IGNORÉ  %s : %s\n' "$1" "$2"; NB_IGNORES=$((NB_IGNORES + 1)); }

service_actif() { # unité
  if ! command -v systemctl >/dev/null 2>&1 || [ ! -d /run/systemd/system ]; then ignore "service-$1" "pas de systemd actif sur cette machine"; return 0; fi
  if systemctl is-active --quiet "$1"; then ok "service-$1" actif; else echec "service-$1" "inactif (voir journalctl -u $1)"; fi
}

ecoute() { # proto port [adresse]
  if ! command -v "$SS" >/dev/null 2>&1; then ignore "port-$1-$2" "ss absent (paquet iproute2)"; return 0; fi
  local opt=-ltn
  [ "$1" = udp ] && opt=-lun
  local locales
  locales=$("$SS" -H $opt 2>/dev/null | awk '{ print $4 }' || true)
  if grep -Eq ":${2}\$" <<<"$locales"; then ok "port-$1-$2" "en écoute"; else echec "port-$1-$2" "personne n'écoute sur $1/$2"; fi
}

requete_dns() { # nom serveur type
  if ! command -v "$DIG" >/dev/null 2>&1; then ignore "dns-$1@$2" "dig absent (paquet bind9-dnsutils)"; return 0; fi
  local sortie
  sortie=$("$DIG" +time=3 +tries=1 +noall +comments "@$2" "$1" "${3:-SOA}" 2>&1 || true)
  case "$sortie" in
    *'status: NOERROR'*) ok "dns-$1@$2" "réponse NOERROR" ;;
    *'status: NXDOMAIN'* | *'status: REFUSED'*) echec "dns-$1@$2" "le serveur répond mais ne sert pas ce nom ($(printf '%s' "$sortie" | grep -o 'status: [A-Z]*' | head -n 1))" ;;
    *) echec "dns-$1@$2" "aucune réponse DNS" ;;
  esac
}

code_http() { # url [options curl…] → code
  command -v "$CURL" >/dev/null 2>&1 || { echo absent; return 0; }
  local u=$1
  shift
  "$CURL" -sS -o /dev/null -m 8 -w '%{http_code}' "$@" "$u" 2>/dev/null || true
}


sonde_socle() {
  local u
  for u in chrony pdns-recursor tangd.socket; do service_actif "$u"; done
  ecoute tcp 53
  ecoute udp 53
  ecoute udp 123
  ecoute tcp 7500
  requete_dns registre.site.souverain.internal "$INV_ADRESSE" A
  local c
  c=$(code_http "http://$INV_ADRESSE:7500/adv")
  case "$c" in 200) ok tang-annonce "annonce Tang servie (200)" ;; absent) ignore tang-annonce "curl absent" ;; *) echec tang-annonce "annonce Tang : code HTTP $c (200 attendu)" ;; esac
}

sonde_serveur_controle() {
  service_actif k3s
  service_actif keepalived
  ecoute tcp 6443
  if [ -x "$(chemin /usr/local/bin/k3s)" ] && [ -d /run/systemd/system ]; then
    local noeuds
    noeuds=$(kc get node "$INV_MACHINE" --no-headers 2>/dev/null || true)
    if grep -q ' Ready ' <<<"$noeuds"; then ok noeud-pret "$INV_MACHINE est Ready"; else echec noeud-pret "$INV_MACHINE n'est pas Ready (kubectl get nodes)"; fi
  else ignore noeud-pret "k3s ou systemd absent"; fi
  local c
  c=$(code_http "https://$INV_VIP:6443/readyz" -k)
  case "$c" in 200 | 401 | 403) ok api-virtuelle "l'adresse virtuelle $INV_VIP répond (HTTP $c)" ;; absent) ignore api-virtuelle "curl absent" ;; *) echec api-virtuelle "adresse virtuelle $INV_VIP:6443 muette (HTTP $c) : keepalived, ou ce serveur n'est pas le porteur et aucun autre ne répond" ;; esac
}

sonde_noeud_travail() {
  service_actif k3s-agent
  ecoute tcp 10250
}

sonde_dns() {
  service_actif souverain-pdns
  ecoute tcp 53
  ecoute udp 53
  requete_dns "$INV_DOMAINE" "$INV_DNS_ADRESSE" SOA
  if [ -n "${INV_DNS_FRONTAL_ADRESSE:-}" ]; then
    service_actif souverain-dnsdist
    ecoute tcp 853
    ecoute tcp 443
    requete_dns "$INV_DOMAINE" "$INV_DNS_FRONTAL_ADRESSE" SOA
  fi
}

sonde_passerelle() {
  service_actif souverain-passerelle
  ecoute tcp 80
  ecoute tcp 443
  local d mode
  d=$(chemin /run/souverain-passerelle)
  if [ -d "$d" ]; then
    mode=$(stat -c %a "$d")
    if [ "$mode" = 700 ]; then ok passerelle-socket "dossier de la socket d'administration en mode 700"; else echec passerelle-socket "dossier de la socket en mode $mode (700 exigé)"; fi
  else ignore passerelle-socket "dossier de la socket absent (service non démarré ici)"; fi
  local c
  c=$(code_http "https://$INV_DOMAINE/" -k --resolve "$INV_DOMAINE:443:127.0.0.1")
  case "$c" in
    absent) ignore https "curl absent" ;;
    000) echec https "aucune réponse HTTPS de $INV_DOMAINE sur cette passerelle (aucun site servi tant qu'aucune configuration n'a été appliquée par l'API : normal juste après l'installation)" ;;
    5??) echec https "HTTPS de $INV_DOMAINE : erreur serveur $c" ;;
    *) ok https "HTTPS de $INV_DOMAINE répond (HTTP $c)" ;;
  esac
  if [ -n "${INV_ACCES_ADMIN_RESEAU:-}" ]; then
    # INF-05 : l'hôte d'administration doit REFUSER (403) une source hors du réseau déclaré ; la sonde part de cette machine
    # (127.0.0.1, hors du réseau d'administration). Une réponse autre que 403 = exposé hors liste blanche : ECHEC.
    c=$(code_http "https://$INV_ACCES_ADMIN_HOTE/" -k --resolve "$INV_ACCES_ADMIN_HOTE:443:127.0.0.1")
    case "$c" in
      absent) ignore admin-liste-blanche "curl absent" ;;
      403) ok admin-liste-blanche "$INV_ACCES_ADMIN_HOTE refuse (403) les sources hors de $INV_ACCES_ADMIN_RESEAU" ;;
      000) ignore admin-liste-blanche "aucune réponse HTTPS de $INV_ACCES_ADMIN_HOTE (route du panneau pas encore appliquée par l'API : une sonde ignorée n'est pas une preuve)" ;;
      *) echec admin-liste-blanche "$INV_ACCES_ADMIN_HOTE répond HTTP $c à une source hors de $INV_ACCES_ADMIN_RESEAU (403 attendu) : le panneau est exposé hors liste blanche" ;;
    esac
  fi
  if [ -n "${INV_PORTAIL_CLIENTS_HOTE:-}" ]; then
    # D32 : le lien public du portail des clients. Affiché (c'est le lien à donner aux clients) ; la page répond ; la console et les
    # routes de plateforme y restent INTROUVABLES (404). Une réponse autre = exposition de trop : ECHEC.
    ok portail-lien "lien public des clients : https://$INV_PORTAIL_CLIENTS_HOTE/"
    c=$(code_http "https://$INV_PORTAIL_CLIENTS_HOTE/" -k --resolve "$INV_PORTAIL_CLIENTS_HOTE:443:127.0.0.1")
    case "$c" in
      absent) ignore portail-page "curl absent" ;;
      200) ok portail-page "$INV_PORTAIL_CLIENTS_HOTE sert la page du portail (HTTP 200)" ;;
      000) ignore portail-page "aucune réponse HTTPS de $INV_PORTAIL_CLIENTS_HOTE (route du portail pas encore appliquée par l'API : une sonde ignorée n'est pas une preuve)" ;;
      *) echec portail-page "$INV_PORTAIL_CLIENTS_HOTE répond HTTP $c à la racine (200 attendu)" ;;
    esac
    for chemin in /index.html /plateforme/ /api/v1/audit; do
      c=$(code_http "https://$INV_PORTAIL_CLIENTS_HOTE$chemin" -k --resolve "$INV_PORTAIL_CLIENTS_HOTE:443:127.0.0.1")
      case "$c" in
        absent | 000) ignore "portail-ferme$chemin" "pas de réponse de $INV_PORTAIL_CLIENTS_HOTE$chemin (une sonde ignorée n'est pas une preuve)" ;;
        404) ok "portail-ferme$chemin" "$INV_PORTAIL_CLIENTS_HOTE$chemin est introuvable (404) : la console et la plateforme ne sont pas servies sur le lien public" ;;
        *) echec "portail-ferme$chemin" "$INV_PORTAIL_CLIENTS_HOTE$chemin répond HTTP $c (404 attendu) : exposé sur le lien public" ;;
      esac
    done
  fi
}

sonde_identite() {
  service_actif souverain-keycloak
  ecoute tcp 8443
  local c
  c=$(code_http "https://$INV_KC_HOTE:8443/realms/plateforme/.well-known/openid-configuration" -k --resolve "$INV_KC_HOTE:8443:127.0.0.1")
  case "$c" in 200) ok realm-plateforme "document de découverte du realm plateforme servi" ;; absent) ignore realm-plateforme "curl absent" ;; *) echec realm-plateforme "realm plateforme : HTTP $c (200 attendu ; import du realm ?)" ;; esac
}

sonde_plateforme() {
  if ! [ -x "$(chemin /usr/local/bin/k3s)" ] || [ ! -d /run/systemd/system ]; then
    ignore plateforme "k3s ou systemd absent : sondes de la grappe non exécutées"
    return 0
  fi
  local n
  for n in souverain-api souverain-panneau; do
    if [ "$(kc -n souverain-controle get deployment "$n" -o jsonpath='{.status.readyReplicas}' 2>/dev/null || true)" -ge 1 ] 2>/dev/null; then ok "deploiement-$n" "au moins une réplique prête"
    else echec "deploiement-$n" "aucune réplique prête"; fi
  done
  local phase
  phase=$(kc -n souverain-controle get cluster souverain-controle-pg -o jsonpath='{.status.phase}' 2>/dev/null || true)
  if grep -qi 'healthy' <<<"$phase"; then ok base-plan-de-controle "grappe PostgreSQL saine"
  else echec base-plan-de-controle "grappe PostgreSQL du plan de contrôle non saine"; fi
  local ip c
  ip=$(kc -n souverain-controle get service souverain-api -o jsonpath='{.spec.clusterIP}' 2>/dev/null || true)
  if [ -n "$ip" ]; then
    # L'API n'a pas de route de santé dédiée : une requête sans jeton sur /api/v1/jobs répond 401 (variables-api.md §4).
    c=$(code_http "http://$ip:8080/api/v1/jobs")
    case "$c" in 401 | 200) ok api-sante "l'API répond (HTTP $c, authentification exigée)" ;; absent) ignore api-sante "curl absent" ;; *) echec api-sante "l'API ne répond pas comme attendu (HTTP $c ; 401 attendu sans jeton)" ;; esac
  else echec api-sante "Service souverain-api introuvable"; fi
  ip=$(kc -n souverain-controle get service souverain-panneau -o jsonpath='{.spec.clusterIP}' 2>/dev/null || true)
  if [ -n "$ip" ]; then
    c=$(code_http "http://$ip:8080/sante")
    case "$c" in 200) ok panneau-sante "le panneau répond (200)" ;; absent) ignore panneau-sante "curl absent" ;; *) echec panneau-sante "panneau : HTTP $c (200 attendu)" ;; esac
  else ignore panneau-sante "Service souverain-panneau introuvable (rôle installé sans Service ?)"; fi
}

# La grappe est joignable : kubectl du binaire k3s avec systemd, ou le kubectl désigné pour un essai.
grappe_joignable() { [ -n "${SOUVERAIN_KUBECTL:-}" ] || { [ -x "$(chemin /usr/local/bin/k3s)" ] && [ -d /run/systemd/system ]; }; }

sonde_dhcp() {
  service_actif kea-dhcp4-server
  ecoute udp 67
  if command -v kea-dhcp4 >/dev/null 2>&1 && [ -f "$(chemin /etc/kea/kea-dhcp4.conf)" ]; then
    if kea-dhcp4 -t "$(chemin /etc/kea/kea-dhcp4.conf)" >/dev/null 2>&1; then ok kea-configuration "configuration installée acceptée par kea-dhcp4 -t"
    else echec kea-configuration "configuration installée refusée par kea-dhcp4 -t"; fi
  else ignore kea-configuration "kea-dhcp4 ou sa configuration absents"; fi
}

sonde_registre_images() {
  service_actif souverain-registre
  ecoute tcp 5000
  local c sch=https
  [ "${INV_REGISTRE_TLS:-oui}" = oui ] || sch=http
  c=$(code_http "$sch://127.0.0.1:5000/v2/" -k)
  case "$c" in 200) ok registre-v2 "le registre répond (200 sur /v2/)" ;; absent) ignore registre-v2 "curl absent" ;; *) echec registre-v2 "/v2/ : HTTP $c (200 attendu)" ;; esac
}

sonde_stockage_blocs() {
  grappe_joignable || { ignore stockage-blocs "grappe non joignable (k3s ou systemd absent) : sondes non exécutées"; return 0; }
  local n prets
  n=$(kc get storageclass longhorn -o jsonpath='{.parameters.numberOfReplicas}' 2>/dev/null || true)
  if [ "$n" = "${INV_BLOCS_REPLIQUES:-3}" ]; then ok storageclass-longhorn "$n répliques par volume"
  else echec storageclass-longhorn "numberOfReplicas « $n », ${INV_BLOCS_REPLIQUES:-3} attendues"; fi
  prets=$(kc -n longhorn-system get daemonset longhorn-manager -o jsonpath='{.status.numberReady}' 2>/dev/null || true)
  if [ "${prets:-0}" -ge "${INV_BLOCS_REPLIQUES:-3}" ] 2>/dev/null; then ok longhorn-gestionnaires "$prets gestionnaires prêts"
  else echec longhorn-gestionnaires "${prets:-0} gestionnaire(s) prêt(s) (au moins ${INV_BLOCS_REPLIQUES:-3} attendus)"; fi
}

sonde_stockage_objets() {
  grappe_joignable || { ignore stockage-objets "grappe non joignable (k3s ou systemd absent) : sondes non exécutées"; return 0; }
  local prets statut
  prets=$(kc -n objets get statefulset garage -o jsonpath='{.status.readyReplicas}' 2>/dev/null || true)
  if [ "${prets:-0}" -ge "${INV_OBJETS_REPLIQUES:-3}" ] 2>/dev/null; then ok garage-instances "$prets instances prêtes"
  else echec garage-instances "${prets:-0} instance(s) prête(s), ${INV_OBJETS_REPLIQUES:-3} attendues"; fi
  statut=$(garage_statut garage-0 || true)
  if [ -z "$statut" ]; then echec garage-disposition "« garage status » illisible"
  elif grep -q 'NO ROLE ASSIGNED' <<<"$statut"; then echec garage-disposition "une instance n'a pas de rôle dans la disposition (DAT-09)"
  else ok garage-disposition "toutes les instances ont un rôle ($(grep -cE '^[0-9a-f]{16} ' <<<"$statut") instances)"; fi
  local d
  d=$(donnees_dispersion objets app=garage)
  if [ "${d%% *}" -ge "${INV_OBJETS_REPLIQUES:-3}" ] 2>/dev/null; then ok garage-noeuds "instances sur ${d%% *} nœuds distincts, ${d##* } zones"
  else echec garage-noeuds "${d%% *} nœud(s) distinct(s) pour ${INV_OBJETS_REPLIQUES:-3} instances (CLU-09)"; fi
}

sonde_noeud_stockage_android() {
  if ! android_est_termux; then ignore noeud-stockage-android "à exécuter dans Termux sur l'appareil (./installer-android.sh verifier <fiche>) : sondes non exécutées"; return 0; fi
  android_sondes ok echec ignore
}

# Postes d'administrateurs (Linux, Windows dans WSL2, macOS dans Colima) : sondes du rôle, à exécuter sur le poste lui-même.
sonde_poste() { # système
  POSTE_SYSTEME=$1
  if [ ! -x "$(chemin "$P_BIN")" ]; then ignore "noeud-stockage-poste-$1" "à exécuter sur le poste (./installer-noeud-$1 verifier <fiche>) : Garage absent de cette machine, sondes non exécutées"; return 0; fi
  poste_sondes ok echec ignore
}
sonde_noeud_stockage_poste_linux() { sonde_poste linux; }
sonde_noeud_stockage_poste_windows() { sonde_poste windows; }
sonde_noeud_stockage_poste_macos() { sonde_poste macos; }

sonde_bases_postgres() {
  grappe_joignable || { ignore bases-postgres "grappe non joignable (k3s ou systemd absent) : sondes non exécutées"; return 0; }
  local prets d
  prets=$(kc -n donnees get cluster pg-mutualisee-1 -o jsonpath='{.status.readyInstances}' 2>/dev/null || true)
  if [ "${prets:-0}" -ge "${INV_POSTGRES_INSTANCES:-3}" ] 2>/dev/null; then ok pg-instances "$prets instances prêtes"
  else echec pg-instances "${prets:-0} instance(s) prête(s), ${INV_POSTGRES_INSTANCES:-3} attendues"; fi
  d=$(donnees_dispersion donnees cnpg.io/cluster=pg-mutualisee-1)
  if [ "${d%% *}" -ge "${INV_POSTGRES_INSTANCES:-3}" ] 2>/dev/null; then ok pg-noeuds "instances sur ${d%% *} nœuds distincts, ${d##* } zones"
  else echec pg-noeuds "${d%% *} nœud(s) distinct(s) pour ${INV_POSTGRES_INSTANCES:-3} instances (CLU-09)"; fi
  if [ "$(kc -n donnees get cluster pg-mutualisee-1 -o jsonpath='{.spec.postgresql.synchronous.dataDurability}' 2>/dev/null || true)" = required ]; then ok pg-synchrone "durabilité synchrone « required »"
  else echec pg-synchrone "durabilité synchrone « required » absente (DAT-03)"; fi
}

sonde_bases_mariadb() {
  grappe_joignable || { ignore bases-mariadb "grappe non joignable (k3s ou systemd absent) : sondes non exécutées"; return 0; }
  local d
  if [ "$(kc -n souverain-donnees get mariadb mariadb-mutualisee -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null || true)" = True ]; then ok galera-prete "grappe Galera Ready"
  else echec galera-prete "grappe Galera non Ready"; fi
  d=$(donnees_dispersion souverain-donnees app.kubernetes.io/instance=mariadb-mutualisee)
  if [ "${d%% *}" -ge "${INV_MARIADB_MEMBRES:-3}" ] 2>/dev/null; then ok galera-noeuds "membres sur ${d%% *} nœuds distincts, ${d##* } zones"
  else echec galera-noeuds "${d%% *} nœud(s) distinct(s) pour ${INV_MARIADB_MEMBRES:-3} membres (CLU-09)"; fi
}

sonde_admission() {
  grappe_joignable || { ignore admission "grappe non joignable (k3s ou systemd absent) : sondes non exécutées"; return 0; }
  local dep prets
  for dep in kyverno-admission-controller kyverno-background-controller kyverno-cleanup-controller kyverno-reports-controller; do
    prets=$(kc -n kyverno get deployment "$dep" -o jsonpath='{.status.readyReplicas}' 2>/dev/null || true)
    if [ "${prets:-0}" -ge 1 ] 2>/dev/null; then ok "kyverno-$dep" "au moins une réplique prête"; else echec "kyverno-$dep" "aucune réplique prête"; fi
  done
  if kc get imagevalidatingpolicies.policies.kyverno.io souverain-signatures-images >/dev/null 2>&1; then ok politique-signatures "politique de signatures présente"
  else echec politique-signatures "politique souverain-signatures-images absente"; fi
  if [ -z "$(kc -n kube-system get configmap souverain-cles-cosign -o jsonpath='{.data.cle-1}' 2>/dev/null || true)" ]; then
    ignore cles-cosign "aucune clé posée : Kyverno refuse toute image de locataire (échec fermé) jusqu'à la pose des clés par le plan de contrôle"
  else ok cles-cosign "au moins une clé cosign posée"; fi
}

sonde_pki() {
  service_actif souverain-pki
  ecoute tcp 9000
  local c
  c=$(code_http "https://$INV_ADRESSE:9000/health" -k)
  case "$c" in 200) ok pki-sante "step-ca répond (200 sur /health)" ;; absent) ignore pki-sante "curl absent" ;; *) echec pki-sante "/health : HTTP $c (200 attendu)" ;; esac
}

sonde_site_sauvegarde() {
  local u
  for u in souverain-garage-site zfs-instantanes-creer.timer zfs-instantanes-purger.timer; do service_actif "$u"; done
  ecoute tcp 3900
  local c
  c=$(code_http "http://127.0.0.1:3903/health")
  case "$c" in 200) ok garage-site-sante "Garage du site répond (200)" ;; absent) ignore garage-site-sante "curl absent" ;; *) echec garage-site-sante "santé de Garage : HTTP $c (200 attendu)" ;; esac
  if command -v zfs >/dev/null 2>&1 && [ -z "$RACINE" ] && [ -n "${INV_SITE_JEUX:-}" ]; then
    local ds
    for ds in $INV_SITE_JEUX; do
      if grep -q 'sauv-purge' < <(zfs allow "$ds" 2>/dev/null); then ok "zfs-delegation-$ds" "délégation posée (sauv-purge)"; else echec "zfs-delegation-$ds" "aucune délégation ZFS sur $ds"; fi
    done
  else ignore zfs-delegation "zfs absent ou arborescence d'essai : délégation non sondée"; fi
}

sonde_supervision() {
  local u c
  for u in souverain-prometheus souverain-alertmanager souverain-loki souverain-alloy-noeud souverain-alloy-journaux souverain-grafana rapport-mensuel.timer; do service_actif "$u"; done
  ecoute tcp 9090
  ecoute tcp 9093
  ecoute tcp 3100
  ecoute tcp 3000
  for u in "http://127.0.0.1:9090/-/ready" "http://127.0.0.1:9093/-/ready" "http://127.0.0.1:3100/ready" "http://$INV_ADRESSE:3000/api/health"; do
    c=$(code_http "$u")
    case "$c" in 200) ok "pret-$u" "répond (200)" ;; absent) ignore "pret-$u" "curl absent" ;; *) echec "pret-$u" "HTTP $c (200 attendu)" ;; esac
  done
}

sonde_antivirus() {
  service_actif souverain-clamav
  local a=${INV_AV_ECOUTE:-$INV_ADRESSE} v
  ecoute tcp 3310
  if command -v python3 >/dev/null 2>&1 && v=$(python3 -I "$INSTALL_DIR/lib/complements.py" clamd "$a" 3310 VERSION 2>/dev/null); then
    case "$v" in "ClamAV $(version_figee clamav)"*) ok clamd-version "clamd annonce $v" ;; *) echec clamd-version "clamd annonce « $v » : ClamAV $(version_figee clamav) figé attendu" ;; esac
  else ignore clamd-version "clamd ne répond pas ici (service non démarré ?) ou python3 absent"; fi
}

sonde_falco() {
  service_actif souverain-falco
  ignore falco-detection "la détection d'un événement réel exige un noyau réel (SEC-12) : non sondée"
}

sonde_constructeur() {
  grappe_joignable || { ignore constructeur "grappe non joignable (k3s ou systemd absent) : sondes non exécutées"; return 0; }
  if kc get namespace construction-sources >/dev/null 2>&1; then ok constructeur-espace "espace construction-sources présent"; else echec constructeur-espace "espace construction-sources absent"; fi
  if kc -n construction-sources get networkpolicy refus-par-defaut >/dev/null 2>&1; then ok constructeur-refus "refus par défaut du réseau présent (APP-05)"; else echec constructeur-refus "politique refus-par-defaut absente"; fi
  if [ "$(kc -n construction-sources get serviceaccount constructeur -o jsonpath='{.automountServiceAccountToken}' 2>/dev/null || true)" = false ]; then ok constructeur-sans-jeton "compte de service sans jeton"; else echec constructeur-sans-jeton "compte de service constructeur absent ou montant un jeton"; fi
}

sonde_proxy_sortie() {
  grappe_joignable || { ignore proxy-sortie "grappe non joignable (k3s ou systemd absent) : sondes non exécutées"; return 0; }
  local prets
  prets=$(kc -n souverain-sortie get deployment proxy-sortie -o jsonpath='{.status.readyReplicas}' 2>/dev/null || true)
  if [ "${prets:-0}" -ge 1 ] 2>/dev/null; then ok proxy-sortie-pret "au moins une réplique prête"; else echec proxy-sortie-pret "aucune réplique prête"; fi
  if kc -n souverain-sortie get secret proxy-sortie-pg >/dev/null 2>&1; then ok proxy-sortie-secret "Secret proxy-sortie-pg présent"; else echec proxy-sortie-secret "Secret proxy-sortie-pg absent"; fi
  if kc -n souverain-sortie get networkpolicy refus-entrant >/dev/null 2>&1; then ok proxy-sortie-refus "refus par défaut en entrée présent (SVC-11)"; else echec proxy-sortie-refus "politique refus-entrant absente"; fi
}

sonde_gvisor() {
  if [ -x "$(chemin /usr/local/bin/runsc)" ]; then ok runsc-present "runsc installé"; else echec runsc-present "runsc absent de /usr/local/bin"; fi
  if grappe_joignable; then
    if kc get runtimeclass gvisor >/dev/null 2>&1; then ok runtimeclass-gvisor "RuntimeClass gvisor présente"; else echec runtimeclass-gvisor "RuntimeClass gvisor absente (infra/platform/admission/classe-gvisor.yaml)"; fi
    if [ "$(kc get node "$INV_MACHINE" -o jsonpath='{.metadata.labels.souverain\.internal/gvisor}' 2>/dev/null || true)" = true ]; then ok etiquette-gvisor "nœud étiqueté"; else echec etiquette-gvisor "nœud $INV_MACHINE sans l'étiquette souverain.internal/gvisor=true"; fi
  else ignore gvisor-grappe "grappe non joignable : RuntimeClass et étiquette non sondées"; fi
  ignore gvisor-isolation "l'isolation effective d'un pod exige un nœud réel : non sondée (APP-14)"
}

for r in $ROLES; do
  a_le_role "$r" || { echo "rôle $r non attribué à $INV_MACHINE" >&2; exit "$E_USAGE"; }
  printf '== %s ==\n' "$r"
  "sonde_${r//-/_}"
done
if [ "$NB_ECHECS" -gt 0 ]; then
  printf 'VERDICT : ÉCHEC (%d échec(s), %d réussie(s), %d ignorée(s))\n' "$NB_ECHECS" "$NB_OK" "$NB_IGNORES"
  exit 1
fi
printf 'VERDICT : CONFORME (%d réussie(s), %d ignorée(s) — une sonde ignorée n'"'"'est pas une preuve)\n' "$NB_OK" "$NB_IGNORES"
