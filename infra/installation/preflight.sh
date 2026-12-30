#!/usr/bin/env bash
# Contrôles d'une machine AVANT installation (INF-01, INF-08, INF-12) : système, processeur, mémoire, disques,
# noyau, ports, horloge, résolution de noms, droits. Ne modifie rien. Verdict clair, code de sortie 0 (prêt, avec ou
# sans alertes) ou 6 (refusé).
#
# Usage : preflight.sh [--role r1,r2,…] [--laboratoire] [--inventaire fichier --machine nom]
# Seuils (TDR §5.3, profils de machine) : processeur et mémoire du plus exigeant des rôles demandés ; la mémoire
# visible par le système est tolérée jusqu'à 90 % de la valeur nominale. Mode --laboratoire : seuils minimaux de
# fonctionnement, verdict marqué « laboratoire » (INF-01 : un serveur seul n'est pas la production).
# Valeurs sans source dans le TDR (décision MOA) : espace libre de /var/lib (50 Go en production, 10 Go en
# laboratoire), noyau ≥ 5.15, écart d'horloge toléré à l'installation.
# Variables d'essai : SOUVERAIN_PROC (/proc), SOUVERAIN_OS_RELEASE (/etc/os-release), SOUVERAIN_SS (ss),
# SOUVERAIN_NOYAU, SOUVERAIN_ARCH, SOUVERAIN_CGROUP_TYPE, SOUVERAIN_DISQUE_LIBRE_GO (valeurs lues sinon sur la machine),
# SOUVERAIN_RACINE (préfixe), SOUVERAIN_PREFLIGHT_SANS_RACINE=1 (n'exige pas les droits de super-utilisateur).
set -euo pipefail
INSTALL_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export INSTALL_DIR
# shellcheck source=lib/commun.sh
. "$INSTALL_DIR/lib/commun.sh"

PROC=${SOUVERAIN_PROC:-/proc}
OS_RELEASE=${SOUVERAIN_OS_RELEASE:-/etc/os-release}
SS=${SOUVERAIN_SS:-ss}
ROLES_DEMANDES=""
LABO=0
INVENTAIRE=""
MACHINE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --role) ROLES_DEMANDES=${2:?--role exige une valeur}; shift 2 ;;
    --laboratoire) LABO=1; shift ;;
    --inventaire) INVENTAIRE=${2:?}; shift 2 ;;
    --machine) MACHINE=${2:?}; shift 2 ;;
    -h | --help) sed -n '2,13p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "usage : preflight.sh [--role r1,r2] [--laboratoire] [--inventaire f --machine m]" >&2; exit "$E_USAGE" ;;
  esac
done
ROLES_DEMANDES=${ROLES_DEMANDES//,/ }
for r in $ROLES_DEMANDES; do
  case "$r" in
    socle | dhcp | registre-images | serveur-controle | noeud-travail | dns | passerelle | identite | stockage-blocs | stockage-objets | noeud-stockage-android | noeud-stockage-poste-linux | noeud-stockage-poste-windows | noeud-stockage-poste-macos | bases-postgres | bases-mariadb | admission | plateforme | pki | site-sauvegarde | gvisor | falco | antivirus | constructeur | proxy-sortie | supervision) ;;
    *) echo "rôle inconnu : $r" >&2; exit "$E_USAGE" ;;
  esac
done

NB_ERREURS=0
NB_ALERTES=0
ok() { printf 'OK      %s : %s\n' "$1" "$2"; }
alerte() { printf 'ALERTE  %s : %s\n' "$1" "$2"; NB_ALERTES=$((NB_ALERTES + 1)); }
erreur() { printf 'ERREUR  %s : %s\n' "$1" "$2"; NB_ERREURS=$((NB_ERREURS + 1)); }

if [ -n "$INVENTAIRE" ]; then
  [ -n "$MACHINE" ] || MACHINE=$(hostname -s)
  charger_inventaire "$INVENTAIRE" "$MACHINE"
  [ -n "$ROLES_DEMANDES" ] || ROLES_DEMANDES=$INV_ROLES
fi
[ -n "$ROLES_DEMANDES" ] || ROLES_DEMANDES="socle dhcp registre-images pki site-sauvegarde serveur-controle noeud-travail gvisor falco dns passerelle identite stockage-blocs stockage-objets noeud-stockage-android noeud-stockage-poste-linux noeud-stockage-poste-windows noeud-stockage-poste-macos bases-postgres bases-mariadb admission antivirus constructeur plateforme proxy-sortie supervision"

# Un nœud de stockage Android n'est pas une machine de serveur (ni Ubuntu, ni systemd, ni super-utilisateur) : ses contrôles (Termux,
# architecture arm64 64 bits, carte, autorisation de stockage, espace libre) sont ceux du rôle lui-même, exécutés sur l'appareil.
if [ "${ROLES_DEMANDES// /}" = noeud-stockage-android ]; then
  ok noeud-stockage-android "contrôles propres à l'appareil (architecture, carte, espace) : ./installer-android.sh controler <fiche> sur l'Android lui-même"
  printf 'VERDICT : PRÊT (contrôles du poste ignorés : rôle noeud-stockage-android, exécuté dans Termux)\n'
  exit 0
fi

# Un poste d'administrateur n'est pas une machine de serveur non plus : ses contrôles (système, architecture, dossier de données, espace
# libre ; WSL2 ou Colima pour Windows et macOS) sont ceux du rôle lui-même, exécutés sur le poste (installer-noeud-<système> controler).
if [ "${ROLES_DEMANDES// /}" = noeud-stockage-poste-linux ] || [ "${ROLES_DEMANDES// /}" = noeud-stockage-poste-windows ] || [ "${ROLES_DEMANDES// /}" = noeud-stockage-poste-macos ]; then
  ok "${ROLES_DEMANDES// /}" "contrôles propres au poste (système, architecture, dossier, espace) : ./installer-noeud-<linux|windows|macos> controler <fiche> sur le poste lui-même"
  printf 'VERDICT : PRÊT (contrôles du poste ignorés : rôle %s, exécuté sur le poste de l'"'"'administrateur)\n' "${ROLES_DEMANDES// /}"
  exit 0
fi

# --- Seuils ------------------------------------------------------------------------------------------------------
seuil_coeurs=0
seuil_mem_go=0
for r in $ROLES_DEMANDES; do
  case "$r" in
    socle | dhcp | registre-images) c=4 m=16 ;;
    serveur-controle | identite | plateforme | stockage-blocs | stockage-objets | bases-postgres | bases-mariadb | admission) c=8 m=32 ;;
    noeud-travail) c=32 m=128 ;;
    site-sauvegarde) c=8 m=64 ;; # TDR §5.3 : machine de sauvegarde, 8 cœurs, 64 Go
    dns | passerelle) c=8 m=16 ;;
    *) c=4 m=16 ;;
  esac
  [ "$c" -gt "$seuil_coeurs" ] && seuil_coeurs=$c
  [ "$m" -gt "$seuil_mem_go" ] && seuil_mem_go=$m
done
seuil_disque_go=50
if [ "$LABO" = 1 ]; then
  seuil_coeurs=2
  seuil_mem_go=4
  seuil_disque_go=10
fi

# --- Système -----------------------------------------------------------------------------------------------------
# shellcheck source=/dev/null
id_os=$(. "$OS_RELEASE" 2>/dev/null && printf '%s' "${ID:-?}")
# shellcheck source=/dev/null
version_os=$(. "$OS_RELEASE" 2>/dev/null && printf '%s' "${VERSION_ID:-?}")
visee=$(lire_verrou ubuntu version)
if [ "$id_os" = ubuntu ] && [ "$version_os" = "$visee" ]; then ok systeme "Ubuntu $version_os (version visée par versions.lock)"
else erreur systeme "Ubuntu $visee exigé (ADR-01), trouvé « $id_os $version_os »"; fi
arch=${SOUVERAIN_ARCH:-$(uname -m)}
if [ "$arch" = x86_64 ]; then ok architecture "$arch"; else erreur architecture "x86_64 exigé (binaires figés pour amd64), trouvé $arch"; fi

# --- Droits ------------------------------------------------------------------------------------------------------
if [ "$(id -u)" -eq 0 ] || [ "${SOUVERAIN_PREFLIGHT_SANS_RACINE:-0}" = 1 ]; then ok droits "super-utilisateur"
else erreur droits "l'installation exige le super-utilisateur (lancer avec sudo)"; fi

# --- Processeur, mémoire ------------------------------------------------------------------------------------------
coeurs=$(grep -c '^processor' "$PROC/cpuinfo" 2>/dev/null || true)
if [ "${coeurs:-0}" -ge "$seuil_coeurs" ]; then ok processeur "${coeurs} cœurs (≥ $seuil_coeurs)"
else erreur processeur "${coeurs:-0} cœurs, $seuil_coeurs exigés pour les rôles « ${ROLES_DEMANDES} »"; fi
mem_ko=$(awk '$1 == "MemTotal:" { print $2 }' "$PROC/meminfo" 2>/dev/null || true)
mem_min_ko=$((seuil_mem_go * 1024 * 1024 * 9 / 10))
if [ "${mem_ko:-0}" -ge "$mem_min_ko" ]; then ok memoire "$((mem_ko / 1024 / 1024)) Go visibles (≥ 90 % de $seuil_mem_go Go)"
else erreur memoire "$((${mem_ko:-0} / 1024 / 1024)) Go visibles, 90 % de $seuil_mem_go Go exigés"; fi
if [ "$(awk 'NR > 1 { n++ } END { print n + 0 }' "$PROC/swaps" 2>/dev/null)" -gt 0 ]; then
  alerte swap "swap actif : le kubelet l'accepte mal et la latence des bases en souffre (désactiver pour les rôles de grappe)"
else ok swap "aucun swap actif"; fi

# --- Disques -----------------------------------------------------------------------------------------------------
cible_df=$(chemin /var/lib)
[ -d "$cible_df" ] || cible_df=$(chemin /)
[ -d "$cible_df" ] || cible_df=/
libre_go=${SOUVERAIN_DISQUE_LIBRE_GO:-$(($(df -Pk "$cible_df" | awk 'NR == 2 { print $4 }') / 1024 / 1024))}
if [ "$libre_go" -ge "$seuil_disque_go" ]; then ok disque "$libre_go Go libres sous /var/lib (≥ $seuil_disque_go)"
else erreur disque "$libre_go Go libres sous /var/lib, $seuil_disque_go exigés"; fi
if command -v lsblk >/dev/null 2>&1; then
  n_disques=$(lsblk -dn -o TYPE 2>/dev/null | grep -c '^disk$' || true)
  if [ "${n_disques:-0}" -ge 2 ]; then ok disques "$n_disques disques (TDR §5.3 : 2 supports)"
  elif [ "$LABO" = 1 ]; then ok disques "${n_disques:-0} disque (laboratoire)"
  else alerte disques "${n_disques:-0} disque visible ; le TDR §5.3 prévoit 2 supports par machine (non vérifié sur machine réelle)"; fi
else alerte disques "lsblk absent : disques non dénombrés"; fi

# --- Noyau -------------------------------------------------------------------------------------------------------
noyau=${SOUVERAIN_NOYAU:-$(uname -r)}
maj=${noyau%%.*}
reste=${noyau#*.}
min=${reste%%[^0-9]*}
if [ "$maj" -gt 5 ] || { [ "$maj" -eq 5 ] && [ "${min:-0}" -ge 15 ]; }; then ok noyau "$noyau (≥ 5.15)"
else erreur noyau "$noyau : noyau ≥ 5.15 exigé (cgroup v2, WireGuard)"; fi
fs_cgroup=${SOUVERAIN_CGROUP_TYPE:-$(stat -fc %T /sys/fs/cgroup 2>/dev/null || echo ?)}
if [ "$fs_cgroup" = cgroup2fs ]; then ok cgroup "cgroup v2"; else erreur cgroup "cgroup v2 exigé (trouvé « $fs_cgroup »)"; fi

# --- Outils ------------------------------------------------------------------------------------------------------
for c in curl python3 sha256sum tar flock base64 awk sed; do
  if command -v "$c" >/dev/null 2>&1; then ok "outil-$c" present; else erreur "outil-$c" "absent : l'installateur en a besoin"; fi
done
if python3 -c 'import yaml' >/dev/null 2>&1; then ok python-yaml "PyYAML disponible (inventaire .yaml)"
else alerte python-yaml "PyYAML absent (paquet python3-yaml) : fournir l'inventaire en .json ou installer le paquet"; fi
for r in $ROLES_DEMANDES; do
  case "$r" in
    dns | passerelle | identite | socle | registre-images | pki | site-sauvegarde | antivirus | falco | supervision)
      if command -v podman >/dev/null 2>&1 || command -v docker >/dev/null 2>&1; then ok "moteur-conteneurs-$r" "moteur présent"
      else alerte "moteur-conteneurs-$r" "aucun moteur de conteneurs (podman ou docker) : requis pour le rôle $r, non figé dans versions.lock (décision B7)"; fi
      ;;
  esac
done
for r in $ROLES_DEMANDES; do
  case "$r" in
    pki)
      if command -v openssl >/dev/null 2>&1; then ok "outil-openssl-$r" "openssl présent (contrôle de la chaîne de PKI avant installation)"
      else erreur "outil-openssl-$r" "openssl absent : le rôle pki contrôle la chaîne déposée par le MOA (contrainte de noms critique, PKI-01)"; fi
      ;;
    site-sauvegarde)
      if command -v zfs >/dev/null 2>&1; then ok "outil-zfs-$r" "zfs présent"
      elif [ "$LABO" = 1 ]; then alerte "outil-zfs-$r" "zfs absent (paquets non figés dans versions.lock : prérequis du MOA ; laboratoire : toléré)"
      else erreur "outil-zfs-$r" "zfs absent : le MOA prépare la machine de sauvegarde et son pool ZFS (TDR §5.3) ; l'installateur ne formate rien"; fi
      ;;
    admission)
      if command -v node >/dev/null 2>&1; then ok "outil-node-$r" "node présent (rendu du manifeste Kyverno par rendre.mjs)"
      else erreur "outil-node-$r" "node absent : le rôle admission rend le manifeste Kyverno avec infra/platform/admission/kyverno/rendre.mjs (Node de versions.lock [node] et « npm ci » dans le dépôt)"; fi
      ;;
  esac
done
# --- Machine porteuse de répliques : partitions et prérequis de Longhorn (TDR §7.1, DAT-15) -----------------------------
# L'installateur ne partitionne ni ne formate jamais un disque : il vérifie que le MOA a monté, pour chaque usage déclaré
# dans l'inventaire (machines[].donnees.partitions), une partition DISTINCTE de la racine et des autres usages. Sans cela,
# la saturation d'un usage (objets, volumes, bases) priverait les autres d'espace.
MOUNTINFO=${SOUVERAIN_MOUNTINFO:-/proc/self/mountinfo}
peripherique_de() { # point de montage → major:minor, vide si ce n'est pas un point de montage
  awk -v p="$1" '$5 == p { print $3; exit }' "$MOUNTINFO" 2>/dev/null || true
}
if [ -n "$INVENTAIRE" ] && [ -n "${INV_DONNEES_PORTE:-}" ]; then
  racine_dev=$(peripherique_de /)
  vus=""
  for usage in local blocs; do
    var="INV_PART_${usage^^}"
    chemin_part=${!var:-}
    [ -n "$chemin_part" ] || continue
    dev=$(peripherique_de "$chemin_part")
    if [ -z "$dev" ]; then
      msg="$chemin_part n'est pas un point de montage : le MOA monte une partition dédiée à l'usage « $usage » avant l'installation (l'installateur ne partitionne pas)"
      if [ "$LABO" = 1 ]; then alerte "partition-$usage" "$msg (laboratoire : toléré)"; else erreur "partition-$usage" "$msg"; fi
    elif [ -n "$racine_dev" ] && [ "$dev" = "$racine_dev" ]; then
      msg="$chemin_part est sur le même périphérique que la racine ($dev) : une saturation des données priverait le système d'espace"
      if [ "$LABO" = 1 ]; then alerte "partition-$usage" "$msg (laboratoire : toléré)"; else erreur "partition-$usage" "$msg"; fi
    elif [[ " $vus " == *" $dev "* ]]; then
      erreur "partition-$usage" "$chemin_part partage son périphérique ($dev) avec un autre usage : un usage par partition"
    else
      ok "partition-$usage" "$chemin_part : partition dédiée ($dev)"
    fi
    [ -z "$dev" ] || vus="$vus $dev"
  done
  case " $INV_DONNEES_PORTE " in
    *" blocs "*)
      for c in iscsiadm mount.nfs; do
        if command -v "$c" >/dev/null 2>&1; then ok "longhorn-$c" "$c présent"
        elif [ "$LABO" = 1 ]; then alerte "longhorn-$c" "$c absent (open-iscsi et nfs-common : prérequis de Longhorn, paquets de la distribution non figés dans versions.lock — décision du MOA ; laboratoire : toléré)"
        else erreur "longhorn-$c" "$c absent : Longhorn exige open-iscsi et nfs-common sur chaque machine porteuse de volumes (paquets de la distribution, à installer par le MOA : non figés dans versions.lock)"; fi
      done
      ;;
  esac
fi
if [ -d /run/systemd/system ]; then ok systemd "actif"; else alerte systemd "pas de systemd actif : les unités seront écrites, non démarrées"; fi

# --- Horloge -----------------------------------------------------------------------------------------------------
reference=$(date -u -d 2026-11-28 +%s)
maintenant=$(date -u +%s)
if [ "$maintenant" -lt "$reference" ]; then erreur horloge "horloge antérieure au 2026-11-28 (relevé de versions.lock) : $(date -u +%FT%TZ)"
else
  synchro=""
  if command -v timedatectl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then synchro=$(timedatectl show -p NTPSynchronized --value 2>/dev/null || true); fi
  case "$synchro" in
    yes) ok horloge "synchronisée (NTP)" ;;
    no) alerte horloge "non synchronisée : le socle (chrony) l'assurera ; contrôler l'heure avant d'émettre des certificats" ;;
    *) alerte horloge "synchronisation non lisible ; heure : $(date -u +%FT%TZ)" ;;
  esac
fi

# --- Résolution de noms ------------------------------------------------------------------------------------------
if grep -qs '^nameserver' "$(chemin /etc/resolv.conf)" 2>/dev/null || [ -n "${SOUVERAIN_RESOLV_OK:-}" ]; then ok dns-client "résolveur configuré"
else alerte dns-client "aucun résolveur dans /etc/resolv.conf (le socle en fournit un)"; fi
if [ -n "$INVENTAIRE" ]; then
  hote=${INV_REGISTRE%%:*}
  if [[ "$hote" =~ ^[0-9.]+$ ]] || getent hosts "$hote" >/dev/null 2>&1; then ok dns-registre "registre d'images $hote joignable par nom ou adresse"
  else alerte dns-registre "le registre d'images « $hote » ne se résout pas encore (le socle l'installera s'il est sur ce site)"; fi
fi

# --- Ports -------------------------------------------------------------------------------------------------------
ports_du_role() { # rôle → lignes « proto port portée » (portée : * ou adresse)
  case "$1" in
    socle) printf 'tcp 53 *\nudp 53 *\nudp 123 *\ntcp 7500 *\ntcp 5000 *\nudp 67 *\n' ;;
    serveur-controle) printf 'tcp 6443 *\ntcp 2379 *\ntcp 2380 *\ntcp 10250 *\n' ;;
    noeud-travail) printf 'tcp 10250 *\n' ;;
    dns)
      a=${INV_DNS_ADRESSE:-*}
      printf 'tcp 53 %s\nudp 53 %s\ntcp 8081 %s\n' "$a" "$a" "$a"
      if [ -n "${INV_DNS_FRONTAL_ADRESSE:-}" ]; then printf 'tcp 53 %s\nudp 53 %s\ntcp 853 %s\ntcp 443 %s\n' "$INV_DNS_FRONTAL_ADRESSE" "$INV_DNS_FRONTAL_ADRESSE" "$INV_DNS_FRONTAL_ADRESSE" "$INV_DNS_FRONTAL_ADRESSE"; fi
      ;;
    passerelle) printf 'tcp 80 *\ntcp 443 *\n' ;;
    registre-images) printf 'tcp 5000 *\n' ;;
    dhcp) printf 'udp 67 *\n' ;;
    identite) printf 'tcp 8443 *\n' ;;
    pki) printf 'tcp 9000 %s\n' "${INV_ADRESSE:-*}" ;;
    antivirus) printf 'tcp 3310 %s\n' "${INV_AV_ECOUTE:-${INV_ADRESSE:-*}}" ;;
    site-sauvegarde) printf 'tcp 3900 %s\ntcp 3901 127.0.0.1\ntcp 3903 127.0.0.1\n' "${INV_SITE_ECOUTE:-${INV_ADRESSE:-*}}" ;;
    supervision) printf 'tcp 9090 127.0.0.1\ntcp 9093 127.0.0.1\ntcp 3100 127.0.0.1\ntcp 12345 127.0.0.1\ntcp 12346 127.0.0.1\ntcp 3000 %s\n' "${INV_ADRESSE:-*}" ;;
    *) : ;;
  esac
}
if ! command -v "$SS" >/dev/null 2>&1; then
  alerte ports "ss absent (paquet iproute2) : ports non contrôlés"
else
  ecoutes=$({ "$SS" -H -ltn 2>/dev/null | awk '{ print "tcp", $4 }'; "$SS" -H -lun 2>/dev/null | awk '{ print "udp", $4 }'; } || true)
  for r in $ROLES_DEMANDES; do
    if [ -d "$ETAT/etapes/$r" ]; then ok "ports-$r" "rôle déjà installé : ports non contrôlés (ils sont tenus par ses services)"; continue; fi
    pris=""
    while read -r proto port portee; do
      [ -n "${port:-}" ] || continue
      while read -r p adr; do
        [ "$p" = "$proto" ] || continue
        [ "${adr##*:}" = "$port" ] || continue
        h=${adr%:*}
        case "$h" in '*' | 0.0.0.0 | '[::]' | '::') conflit=1 ;; *) conflit=0 ;; esac
        [ "$portee" = '*' ] && conflit=1
        [ "$h" = "$portee" ] && conflit=1
        [ "$conflit" = 1 ] && pris="$pris $proto/$port($h)"
      done <<<"$ecoutes"
    done < <(ports_du_role "$r")
    if [ -z "$pris" ]; then ok "ports-$r" "ports libres"
    else erreur "ports-$r" "ports déjà occupés :$pris (systemd-resolved occupe 127.0.0.53:53 : le rôle socle le configure)"; fi
  done
fi

# --- Verdict -----------------------------------------------------------------------------------------------------
suffixe=""
[ "$LABO" = 1 ] && suffixe=" — LABORATOIRE : ne vaut pas mise en production (INF-01)"
if [ "$NB_ERREURS" -gt 0 ]; then
  printf 'VERDICT : REFUSÉ (%d erreur(s), %d alerte(s))%s\n' "$NB_ERREURS" "$NB_ALERTES" "$suffixe"
  exit "$E_PREFLIGHT"
elif [ "$NB_ALERTES" -gt 0 ]; then
  printf 'VERDICT : PRÊT AVEC ALERTES (0 erreur, %d alerte(s))%s\n' "$NB_ALERTES" "$suffixe"
else
  printf 'VERDICT : PRÊT (0 erreur, 0 alerte)%s\n' "$suffixe"
fi
