#!/usr/bin/env bash
# Nœud de stockage ANDROID (rôle noeud-stockage-android, ADR-07, INV-06). À sourcer, jamais à lancer.
# Un Android n'est PAS un nouveau type de stockage : c'est un nœud de plus de la couche d'objets Garage (même version et même
# empreinte que les instances de la grappe, versions.lock), avec son dossier de données SUR LA CARTE MÉMOIRE, sa zone de
# réplication et sa capacité DÉCLARÉE. Il ne porte ni k3s ni PostgreSQL. Il s'exécute dans Termux, sans accès super-utilisateur ;
# Termux est un prérequis décidé par le MOA (docs/exploitation/noeud-stockage-android.md). Aucune sonde n'est simulée : tout ce qui
# exige un appareil réel (carte, batterie, réveil) est « non vérifié » tant qu'il n'a pas été essayé sur l'appareil.
# Sécurité des données : la couche de réplication (trois copies sur trois zones de serveurs, mode cohérent) tolère la perte du
# nœud ; ce rôle ne l'affaiblit pas (aucune disposition d'un nœud isolé, aucune capacité supérieure à l'espace libre mesuré).
# shellcheck shell=bash
# shellcheck disable=SC2034,SC2153

# Préfixe des chemins SYSTÈME de l'appareil (/storage, /proc) : vide sur un appareil, un dossier pour les essais.
ANDROID_RACINE=${SOUVERAIN_ANDROID_RACINE:-}
# Seuils posés par l'installateur (valeurs sans source dans le TDR : décision du MOA, docs/suivi/coordination.md).
ANDROID_LIBRE_MIN_MO=2048
ANDROID_INTERNE_MIN_MO=512
ANDROID_ELF_ATTENDU=${SOUVERAIN_ANDROID_ELF:-b7} # e_machine EM_AARCH64 = 0xB7 ; « script » : essais seulement (faux Garage)

# Chemins logiques (préfixés par RACINE : $PREFIX de Termux sur l'appareil).
A_BIN=/bin/souverain-garage
A_DEM=/bin/souverain-garage-demarrer
A_ARR=/bin/souverain-garage-arreter
A_CONF=/etc/souverain/android/garage.toml
A_META=/var/lib/souverain/android/garage/meta
A_PID=/var/lib/souverain/android/garage.pid
A_LOG=/var/log/souverain-installation/garage-android.log
A_CARTE_ID=/var/lib/souverain/android/carte-id
A_EMPREINTE=/var/lib/souverain/android/empreinte-demarree
A_TELECHARGEMENT=/var/lib/souverain/android/garage.telechargement

android_chemin() { printf '%s%s' "$ANDROID_RACINE" "$1"; }
android_boot() { printf '%s' "${SOUVERAIN_ANDROID_BOOT:-${HOME:-/}/.termux/boot}"; }
android_donnees() { printf '%s/garage/data' "$(android_chemin "$INV_ANDROID_CARTE")"; }
android_marque() { printf '%s/garage/.souverain-carte' "$(android_chemin "$INV_ANDROID_CARTE")"; }
android_garage() { "$(chemin "$A_BIN")" -c "$(chemin "$A_CONF")" "$@"; }

# 100G → Mio (binaire : plus grand que le décimal de Garage, donc le contrôle d'espace est plus strict).
android_mo() {
  local n=${1%[MGT]} u=${1: -1}
  [[ "$n" =~ ^[0-9]+$ ]] || return 1
  case "$u" in
    M) echo "$n" ;;
    G) echo $((n * 1024)) ;;
    T) echo $((n * 1048576)) ;;
    *) return 1 ;;
  esac
}

android_libre_mo() { # chemin → espace libre en Mio, mesuré
  df -Pk "$1" 2>/dev/null | awk 'NR == 2 { print int($4 / 1024) }'
}

android_est_termux() { [ -n "${TERMUX_VERSION:-}" ] || case "${PREFIX:-}" in */com.termux/*) return 0 ;; *) return 1 ;; esac; }

# --- Contrôles préalables (réels : jamais en simulation, qui ne touche pas à la machine) --------------------------------------

android_controler_environnement() {
  android_est_termux || die "$E_PREREQUIS" "ce rôle s'exécute dans Termux, sur l'appareil Android lui-même (TERMUX_VERSION absent) : environnement non pris en charge"
  local c
  for c in sha256sum awk od head df mktemp install; do
    command -v "$c" >/dev/null 2>&1 || die "$E_PREREQUIS" "commande absente : $c (Termux : pkg install coreutils gawk)"
  done
}

android_controler_architecture() {
  local arch bits
  arch=$(uname -m)
  case "$arch" in
    aarch64 | arm64) ;;
    armv7* | armv8l | armv6* | arm | i?86) die "$E_PREFLIGHT" "architecture « $arch » : appareil 32 bits refusé (Garage figé pour arm64 seulement)" ;;
    x86_64) die "$E_PREFLIGHT" "architecture x86_64 : seul l'arm64 est pris en charge pour un Android (binaire figé arm64)" ;;
    *) die "$E_PREFLIGHT" "architecture « $arch » non prise en charge (arm64 exigé)" ;;
  esac
  bits=$(getconf LONG_BIT 2>/dev/null || echo 64)
  [ "$bits" = 64 ] || die "$E_PREFLIGHT" "espace utilisateur 32 bits (LONG_BIT=$bits) sur un noyau arm64 : refusé (Termux 64 bits exigé)"
}

android_controler_carte() {
  local carte=$INV_ANDROID_CARTE volume essai
  case "$carte" in
    /storage/emulated | /storage/emulated/* | /storage/self | /storage/self/* | /sdcard | /sdcard/* | *..*)
      die "$E_PREFLIGHT" "chemin « $carte » hors carte mémoire : les données ne vont JAMAIS sur le stockage interne de l'appareil"
      ;;
    /storage/?*/?*) ;;
    *) die "$E_PREFLIGHT" "chemin « $carte » hors carte mémoire : un dossier sous /storage/<volume>/ est exigé" ;;
  esac
  volume=${carte#/storage/}
  volume=/storage/${volume%%/*}
  [ -d "$(android_chemin "$volume")" ] || die "$E_PREFLIGHT" "carte mémoire absente : le volume $volume n'est pas monté (carte retirée ou mal insérée). Rien n'est écrit"
  essai=$(android_chemin "$carte")
  if ! mkdir -p "$essai" 2>/dev/null || [ ! -w "$essai" ] || ! : >"$essai/.souverain-ecriture" 2>/dev/null; then
    die "$E_PREFLIGHT" "autorisation de stockage refusée sur $carte : lancer « termux-setup-storage », accepter l'accès au stockage, puis relancer"
  fi
  rm -f "$essai/.souverain-ecriture"
}

android_controler_espace() {
  local voulu libre utilise=0 effectif interne d
  voulu=$(android_mo "$INV_ANDROID_CAPACITE") || die "$E_INVENTAIRE" "capacité « $INV_ANDROID_CAPACITE » illisible"
  libre=$(android_libre_mo "$(android_chemin "$INV_ANDROID_CARTE")")
  [[ "$libre" =~ ^[0-9]+$ ]] || die "$E_PREFLIGHT" "espace libre de la carte illisible (df) : refusé"
  d=$(android_donnees)
  # Une réexécution compte ce que Garage occupe déjà : la capacité déclarée se compare à libre + déjà occupé.
  if [ -d "$d" ]; then utilise=$(($(du -sk "$d" 2>/dev/null | awk '{ print $1 }') / 1024)); fi
  effectif=$((libre + utilise))
  [ "$libre" -ge "$ANDROID_LIBRE_MIN_MO" ] || [ "$utilise" -gt 0 ] || die "$E_PREFLIGHT" "espace libre insuffisant sur la carte : $libre Mio libres, $ANDROID_LIBRE_MIN_MO Mio au moins exigés"
  [ "$voulu" -le "$effectif" ] || die "$E_PREFLIGHT" "capacité déclarée $INV_ANDROID_CAPACITE ($voulu Mio) supérieure à l'espace libre mesuré ($effectif Mio) : jamais plus que l'espace libre (corriger l'inventaire)"
  [ "$((voulu * 10))" -le "$((effectif * 9))" ] || journal ALERTE "capacité déclarée $INV_ANDROID_CAPACITE : plus de 90 % de l'espace libre mesuré ($effectif Mio) ; la carte sera pleine"
  interne=$(android_libre_mo "$(chemin /var)")
  [ -n "$interne" ] || interne=$(android_libre_mo "$(chemin /)")
  [ "${interne:-0}" -ge "$ANDROID_INTERNE_MIN_MO" ] || die "$E_PREFLIGHT" "stockage interne : ${interne:-0} Mio libres, $ANDROID_INTERNE_MIN_MO Mio exigés (binaire et métadonnées de Garage)"
  journal INFO "espace : $libre Mio libres sur la carte (capacité déclarée $INV_ANDROID_CAPACITE), $interne Mio libres en interne"
}

android_prerequis() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "contrôlerait : environnement Termux, architecture arm64 64 bits (32 bits refusé), carte mémoire présente et autorisation de stockage ($INV_ANDROID_CARTE), espace libre ≥ capacité déclarée ($INV_ANDROID_CAPACITE) et ≥ $ANDROID_LIBRE_MIN_MO Mio"
    return 0
  fi
  android_controler_environnement
  android_controler_architecture
  android_controler_carte
  android_controler_espace
}

# --- Binaire Garage arm64, figé par empreinte ----------------------------------------------------------------------------------

android_elf_machine() { # fichier → e_machine (hex, 1er octet) ou pas-elf ; « classe64 » vérifié à part
  local magic
  magic=$(head -c4 "$1" 2>/dev/null | od -An -tx1 | tr -d ' \n')
  if [ "$magic" != 7f454c46 ]; then
    if [ "$(head -c2 "$1" 2>/dev/null)" = '#!' ]; then echo script; else echo pas-elf; fi
    return 0
  fi
  [ "$(od -An -tx1 -j4 -N1 "$1" | tr -d ' \n')" = 02 ] || { echo elf32; return 0; }
  od -An -tx1 -j18 -N1 "$1" | tr -d ' \n'
}

android_binaire_verrou() { # → somme (sha256 du binaire arm64 figé) ; refus « version à figer par le MOA » sinon
  local v vg somme
  version_a_figer_moa garage-android "Garage arm64, nœud de stockage Android" "ADR-07, INV-06" >/dev/null
  v=$(version_figee garage-android)
  vg=$(version_figee garage)
  [ "$v" = "$vg" ] || die "$E_VERSION" "garage-android $v ≠ garage $vg : tous les nœuds de la couche d'objets ont la même version (INV-06)"
  somme=$(lire_verrou garage-android sha256)
  [[ "$somme" =~ ^[0-9a-f]{64}$ ]] || die "$E_VERSION" "version à figer par le MOA : [garage-android] sans sha256 du binaire arm64 (64 hexadécimaux exigés dans $VERSIONS_LOCK). L'installateur n'invente aucune somme (ENG-01)"
  printf '%s' "$somme"
}

android_binaire() {
  local somme fichier source url tmp reel bin machine
  somme=$(android_binaire_verrou)
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "installerait le binaire Garage arm64 $(version_figee garage-android) ($A_BIN) après vérification de sa somme sha256 contre versions.lock ; refus si la somme diffère"
    return 0
  fi
  bin=$(chemin "$A_BIN")
  if [ -f "$bin" ] && [ "$(somme_sha256 "$bin")" = "$somme" ]; then
    journal INFO "binaire Garage arm64 déjà en place (somme conforme)"
    return 0
  fi
  fichier=$(lire_verrou garage-android fichier)
  source=$(lire_verrou garage-android source)
  [ -n "$fichier" ] || fichier=$(basename "${source:-garage-aarch64}")
  url=""
  case "$source" in https://*) url=$source ;; *) [ -z "${INV_SOURCES_BINAIRES:-}" ] || url=$INV_SOURCES_BINAIRES/$fichier ;; esac
  if [ -z "$url" ] && { [ -z "${INV_SOURCES_LOCALES:-}" ] || [ ! -f "$(chemin "$INV_SOURCES_LOCALES")/$fichier" ]; }; then
    die "$E_PREREQUIS" "binaire Garage arm64 introuvable : déposer « $fichier » dans le dossier local (sources.dossier_local) ou déclarer sources.binaires (préparation : infra/installation/preparer-garage-android.sh)"
  fi
  mkdir -p "$(dirname "$(chemin "$A_TELECHARGEMENT")")"
  tmp=$(chemin "$A_TELECHARGEMENT")
  rm -f "$tmp"
  recuperer "$url" "$fichier" "$tmp"
  machine=$(android_elf_machine "$tmp")
  if [ "$machine" != "$ANDROID_ELF_ATTENDU" ]; then
    rm -f "$tmp"
    die "$E_SOMME" "le fichier $fichier n'est pas un exécutable ELF arm64 64 bits (trouvé : $machine) : refusé"
  fi
  reel=$(somme_sha256 "$tmp")
  if [ "$reel" != "$somme" ]; then
    rm -f "$tmp"
    die "$E_SOMME" "somme de contrôle fausse pour $fichier : attendue $somme, obtenue $reel (fichier refusé, rien n'est installé)"
  fi
  mkdir -p "$(dirname "$bin")"
  [ ! -f "$bin" ] || cp -p "$bin" "$bin.precedent"
  install -m 0755 "$tmp" "$bin.nouveau"
  mv -f "$bin.nouveau" "$bin"
  rm -f "$tmp"
  CHANGE=1
  journal INFO "binaire Garage arm64 installé ($A_BIN, somme vérifiée contre versions.lock)"
  "$bin" --version 2>/dev/null | grep -qF "$(version_figee garage-android)" || die 1 "le binaire installé n'annonce pas la version figée $(version_figee garage-android) (exécutable sur cet appareil ?)"
}

# --- Secrets, configuration, scripts ---------------------------------------------------------------------------------------------

android_secrets() {
  # Le secret RPC est CELUI de la grappe (un autre créerait une grappe séparée) : fourni par le MOA, jamais généré ici.
  secret_fourni garage-rpc "secret RPC de la grappe Garage : le MÊME que celui des instances (Secret garage-secrets, clé rpc_secret)" >/dev/null
  # Jetons propres à ce nœud : tirés sur place, jamais dans le dépôt.
  secret_local garage-android-admin 32 hex >/dev/null
  secret_local garage-android-metriques 32 hex >/dev/null
  [ "$SIMULER" = 1 ] && return 0
  local f
  f=$SECRETS/garage-rpc
  [[ "$(tr -d '\n' <"$f")" =~ ^[0-9a-f]{64}$ ]] || die "$E_PREREQUIS" "le secret RPC garage-rpc doit être 64 caractères hexadécimaux (celui de la grappe) : refusé"
  for f in garage-rpc garage-android-admin garage-android-metriques; do chmod 0600 "$SECRETS/$f"; done
}

android_configuration() {
  local donnees meta
  donnees=$(android_donnees)
  meta=$(chemin "$A_META")
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "créerait les données de Garage SUR LA CARTE ($donnees), les métadonnées en interne ($A_META), puis écrirait $A_CONF (RPC $INV_ADRESSE:$INV_ANDROID_PORT_RPC ; S3 et administration sur la boucle locale seulement)"
  else
    mkdir -p "$donnees" "$meta"
    chmod 0700 "$meta"
    android_marquer_carte
  fi
  ecrire_fichier "$A_CONF" 0600 <<CONF
# Écrit par infra/installation (rôle noeud-stockage-android). Aucun secret ici : seuls des chemins de fichiers de secrets.
# Données sur la carte mémoire ; métadonnées (SQLite) sur le stockage interne, plus rapide et plus sûr que la carte.
metadata_dir = "$meta"
data_dir = "$donnees"
db_engine = "sqlite"
metadata_fsync = true
data_fsync = true

# Mêmes réglages que la grappe (DAT-09) : trois copies, mode cohérent.
replication_factor = 3
consistency_mode = "consistent"

rpc_bind_addr = "$INV_ADRESSE:$INV_ANDROID_PORT_RPC"
rpc_public_addr = "$INV_ADRESSE:$INV_ANDROID_PORT_RPC"
rpc_secret_file = "$SECRETS/garage-rpc"

# Aucun client ne s'adresse à un Android : S3 et administration n'écoutent que sur la boucle locale de l'appareil.
[s3_api]
s3_region = "souverain"
api_bind_addr = "127.0.0.1:$INV_ANDROID_PORT_S3"

[admin]
api_bind_addr = "127.0.0.1:$INV_ANDROID_PORT_ADMIN"
admin_token_file = "$SECRETS/garage-android-admin"
metrics_token_file = "$SECRETS/garage-android-metriques"
CONF
}

# Marque de la carte : écrite une fois sur la carte, copiée en interne. Garage ne démarre que si la carte présente est celle
# qui a été installée (une carte absente, vidée ou remplacée ferait croire à la grappe qu'un nœud neuf a perdu ses données).
android_marquer_carte() {
  local m interne
  m=$(android_marque)
  interne=$(chemin "$A_CARTE_ID")
  mkdir -p "$(dirname "$interne")"
  if [ ! -f "$m" ] && [ ! -f "$interne" ]; then
    printf 'souverain-android %s %s\n' "$INV_MACHINE" "$(head -c16 /dev/urandom | od -An -tx1 | tr -d ' \n')" >"$m"
    cp "$m" "$interne"
    journal INFO "carte marquée (identifiant tiré sur place)"
  elif [ -f "$m" ] && [ ! -f "$interne" ]; then
    cp "$m" "$interne"
    journal INFO "carte déjà marquée : identifiant repris en interne"
  elif [ ! -f "$m" ]; then
    die "$E_PREFLIGHT" "la carte présente n'est pas celle qui a été installée (marque absente de $INV_ANDROID_CARTE) : Garage n'est pas démarré. Remettre la carte d'origine ; pour une carte neuve, retirer le nœud de la grappe d'abord (docs/exploitation/noeud-stockage-android.md)"
  elif ! cmp -s "$m" "$interne"; then
    die "$E_PREFLIGHT" "la carte présente n'est pas celle qui a été installée (marque différente) : Garage n'est pas démarré"
  fi
}

android_scripts() {
  local sh=${PREFIX:-/data/data/com.termux/files/usr}/bin/sh
  local donnees marque
  donnees=$(android_donnees)
  marque=$(android_marque)
  ecrire_fichier "$A_DEM" 0755 <<DEM
#!$sh
# Écrit par infra/installation (rôle noeud-stockage-android) : démarre Garage si (et seulement si) la carte installée est présente.
set -eu
PID='$(chemin "$A_PID")'
LOG='$(chemin "$A_LOG")'
mkdir -p "\$(dirname "\$LOG")" "\$(dirname "\$PID")"
if [ -f "\$PID" ] && kill -0 "\$(cat "\$PID")" 2>/dev/null; then echo "Garage déjà actif (pid \$(cat "\$PID"))"; exit 0; fi
if [ ! -d '$donnees' ]; then echo "\$(date -u +%Y-%m-%dT%H:%M:%SZ) carte absente : Garage non démarré" >>"\$LOG"; echo "carte absente : Garage non démarré" >&2; exit 3; fi
if ! cmp -s '$marque' '$(chemin "$A_CARTE_ID")' 2>/dev/null; then echo "\$(date -u +%Y-%m-%dT%H:%M:%SZ) carte différente de celle installée : Garage non démarré" >>"\$LOG"; echo "carte différente : Garage non démarré" >&2; exit 4; fi
# Évite l'endormissement du processus (Termux) ; l'exemption d'optimisation de batterie se règle dans Android (guide).
if command -v termux-wake-lock >/dev/null 2>&1; then termux-wake-lock || true; fi
RUST_LOG=garage=info nohup '$(chemin "$A_BIN")' -c '$(chemin "$A_CONF")' server >>"\$LOG" 2>&1 &
echo \$! >"\$PID"
echo "Garage démarré (pid \$!)"
DEM
  ecrire_fichier "$A_ARR" 0755 <<ARR
#!$sh
# Écrit par infra/installation (rôle noeud-stockage-android) : arrêt PROPRE de Garage (SIGTERM, attente), à lancer avant de retirer la carte.
set -eu
PID='$(chemin "$A_PID")'
if [ ! -f "\$PID" ] || ! kill -0 "\$(cat "\$PID")" 2>/dev/null; then echo "Garage n'est pas actif"; rm -f "\$PID"; exit 0; fi
p=\$(cat "\$PID")
kill -TERM "\$p"
n=0
while kill -0 "\$p" 2>/dev/null; do
  n=\$((n + 1))
  if [ "\$n" -gt 60 ]; then echo "Garage ne s'est pas arrêté en 60 s : le laisser finir (kill -KILL seulement en dernier recours)" >&2; exit 1; fi
  sleep 1
done
rm -f "\$PID"
if command -v termux-wake-unlock >/dev/null 2>&1; then termux-wake-unlock || true; fi
echo "Garage arrêté proprement : la carte peut être retirée"
ARR
  # Démarrage à l'allumage de l'appareil : Termux:Boot (application à installer et à ouvrir une fois).
  mkdir_boot
  ecrire_boot
}

mkdir_boot() {
  [ "$SIMULER" = 1 ] && return 0
  mkdir -p "$(android_boot)"
}

ecrire_boot() {
  local boot sh tmp
  boot=$(android_boot)/souverain-garage.sh
  sh=${PREFIX:-/data/data/com.termux/files/usr}/bin/sh
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "écrirait $boot (script de démarrage Termux:Boot : relance Garage à l'allumage de l'appareil)"
    return 0
  fi
  tmp=$(mktemp)
  printf '#!%s\n# Écrit par infra/installation (noeud-stockage-android) : relance Garage à l'"'"'allumage (Termux:Boot).\nexec %s %s\n' "$sh" "$sh" "$(chemin "$A_DEM")" >"$tmp"
  if [ -f "$boot" ] && cmp -s "$tmp" "$boot" && [ -x "$boot" ]; then
    journal INFO "inchangé $boot"
    rm -f "$tmp"
  else
    install -m 0755 "$tmp" "$boot"
    rm -f "$tmp"
    CHANGE=1
    journal INFO "écrit $boot"
  fi
}

# --- Démarrage et jonction ---------------------------------------------------------------------------------------------------------

android_vivant() { local p; p=$(chemin "$A_PID"); [ -f "$p" ] && kill -0 "$(cat "$p")" 2>/dev/null; }

android_demarrer() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "démarrerait Garage (verrou de réveil Termux, démarrage à l'allumage) puis attendrait que son RPC réponde ; ne le redémarre que si sa configuration ou son binaire ont changé"
    return 0
  fi
  local empreinte courant t=0
  empreinte=$(cat "$(chemin "$A_CONF")" "$(chemin "$A_BIN")" | sha256sum | cut -d' ' -f1)
  courant=$(cat "$(chemin "$A_EMPREINTE")" 2>/dev/null || true)
  if android_vivant && [ "$courant" = "$empreinte" ]; then
    journal INFO "Garage déjà actif, inchangé"
  else
    if android_vivant; then
      sh "$(chemin "$A_ARR")" >/dev/null
      journal INFO "Garage arrêté pour prendre la configuration ou le binaire modifiés"
    fi
    sh "$(chemin "$A_DEM")" >/dev/null || die 1 "Garage n'a pas démarré (voir $A_LOG)"
    printf '%s\n' "$empreinte" >"$(chemin "$A_EMPREINTE")"
    journal INFO "Garage démarré"
  fi
  until android_garage status >/dev/null 2>&1; do
    t=$((t + 2))
    [ "$t" -le "${SOUVERAIN_ANDROID_ATTENTE:-60}" ] || die 1 "le RPC de Garage ne répond pas après ${SOUVERAIN_ANDROID_ATTENTE:-60} s (voir $A_LOG)"
    sleep 2
  done
  command -v termux-wake-lock >/dev/null 2>&1 || journal ALERTE "termux-wake-lock absent : l'appareil peut endormir Garage (installer Termux à jour, F-Droid)"
}

android_id() { android_garage node id -q 2>/dev/null | tr -d '\r' | tail -n 1; }

android_statut() { android_garage status 2>/dev/null | tr -d '\r'; }

# Nœuds en bonne santé (hors le nôtre) : section « HEALTHY NODES » de « garage status ».
android_pairs() { # identifiant court
  android_statut | awk -v moi="$1" '/HEALTHY NODES/ { d = 1; next } /FAILED NODES|=====/ { d = 0 } d && $1 ~ /^[0-9a-f]{16}$/ && $1 != moi { n++ } END { print n + 0 }'
}

# Ligne de notre nœud dans la disposition APPLIQUÉE (section « CURRENT CLUSTER LAYOUT »).
android_role_dispose() { # identifiant court
  android_garage layout show 2>/dev/null | tr -d '\r' | awk -v id="$1" '/CURRENT CLUSTER LAYOUT/ { d = 1; next } /STAGED ROLE CHANGES|NEW CLUSTER LAYOUT/ { d = 0 } d && $1 == id { print; exit }'
}

android_version_disposition() {
  android_garage layout show 2>/dev/null | tr -d '\r' | sed -n 's/^Current cluster layout version: *//p' | head -n 1
}

android_en_attente() { # changements de disposition déjà en attente (d'un autre) : nombre de lignes
  android_garage layout show 2>/dev/null | tr -d '\r' | awk '/STAGED ROLE CHANGES/ { d = 1; next } /NEW CLUSTER LAYOUT|=====/ { d = 0 } d && $1 ~ /^[0-9a-f]{16}$/ { n++ } END { print n + 0 }'
}

android_commande_jonction() { # identité longue
  printf 'garage node connect %s\ngarage layout assign %s -z %s -c %s\ngarage layout apply --version <N+1>\n' "$1" "${1%%@*}" "$INV_ANDROID_ZONE" "$INV_ANDROID_CAPACITE"
}

android_rejoindre() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "se connecterait à la grappe ($INV_ANDROID_GRAPPE) puis, SEULEMENT si la disposition de la grappe est reçue, assignerait ce nœud (zone $INV_ANDROID_ZONE, capacité $INV_ANDROID_CAPACITE) et appliquerait la disposition (garage layout), comme le rôle stockage-objets"
    return 0
  fi
  local long id t=0 pairs ligne version
  long=$(android_id)
  [[ "$long" =~ ^[0-9a-f]{64}@ ]] || die 1 "identité du nœud Garage illisible (garage node id)"
  id=${long:0:16}
  if [ -z "$INV_ANDROID_GRAPPE" ]; then
    journal ALERTE "aucune adresse de grappe déclarée (android.grappe) : ce nœud n'est PAS joint. Depuis une instance de la grappe, exécuter :"
    android_commande_jonction "$long" | while IFS= read -r l; do journal ALERTE "  $l"; done
    return 0
  fi
  case "$INV_ANDROID_GRAPPE" in
    0000000000000000000000000000000000000000000000000000000000000000@*) die "$E_VERSION" "identité de grappe d'exemple (android.grappe) : la remplacer par « garage node id » d'une instance de la grappe" ;;
  esac
  android_garage node connect "$INV_ANDROID_GRAPPE" >/dev/null 2>&1 || die 1 "connexion refusée à la grappe ($INV_ANDROID_GRAPPE) : adresse joignable ? secret RPC identique ? pare-feu ?"
  until pairs=$(android_pairs "$id") && [ "${pairs:-0}" -ge 1 ]; do
    t=$((t + 2))
    [ "$t" -le "${SOUVERAIN_ANDROID_ATTENTE:-60}" ] || die 1 "aucun pair de la grappe en bonne santé après ${SOUVERAIN_ANDROID_ATTENTE:-60} s : jonction abandonnée"
    sleep 2
  done
  t=0
  # Garde-fou : jamais de disposition d'un nœud isolé (elle créerait une grappe séparée, avec ses propres données).
  until version=$(android_version_disposition) && [ "${version:-0}" -ge 1 ] 2>/dev/null; do
    t=$((t + 2))
    [ "$t" -le "${SOUVERAIN_ANDROID_ATTENTE:-60}" ] || die 1 "la disposition de la grappe n'est pas reçue (version ${version:-0}) : aucune disposition n'est créée depuis un nœud isolé"
    sleep 2
  done
  ligne=$(android_role_dispose "$id")
  if [ -n "$ligne" ]; then
    local zone
    zone=$(awk '{ print $3 }' <<<"$ligne")
    if [ "$zone" = "$INV_ANDROID_ZONE" ]; then journal INFO "disposition déjà en place pour ce nœud (zone $zone) : inchangée"
    else journal ALERTE "ce nœud est en zone $zone dans la disposition, l'inventaire dit $INV_ANDROID_ZONE : la disposition n'est pas modifiée en silence"; fi
    return 0
  fi
  [ "$(android_en_attente)" = 0 ] || die 1 "des changements de disposition sont déjà en attente dans la grappe : ne pas les appliquer à son insu (garage layout show)"
  android_garage layout assign "$id" -z "$INV_ANDROID_ZONE" -c "$INV_ANDROID_CAPACITE" >/dev/null 2>&1 || die 1 "garage layout assign refusé"
  android_garage layout apply --version "$((version + 1))" >/dev/null 2>&1 || die 1 "la disposition de Garage n'a pas pu être appliquée (garage layout apply)"
  journal INFO "nœud $id ajouté à la disposition : zone $INV_ANDROID_ZONE, capacité $INV_ANDROID_CAPACITE (version $((version + 1)))"
}

# --- Vérification (aucune sonde simulée) ---------------------------------------------------------------------------------------------

# android_sondes ok echec ignore : trois fonctions de rapport (celles de verifier-installation.sh, ou celles du rôle).
android_sondes() {
  local ok=$1 echec=$2 ignore=$3 id pairs ligne d m
  if android_vivant; then "$ok" garage-android-processus "Garage actif (pid $(cat "$(chemin "$A_PID")"))"; else "$echec" garage-android-processus "Garage n'est pas actif ($(chemin "$A_DEM") pour le démarrer)"; return 0; fi
  id=$(android_id)
  id=${id:0:16}
  pairs=$(android_pairs "$id")
  if [ "${pairs:-0}" -ge 1 ]; then "$ok" garage-android-pairs "$pairs pair(s) de la grappe en bonne santé"; else "$echec" garage-android-pairs "aucun pair de la grappe joint"; fi
  ligne=$(android_role_dispose "$id")
  if [ -z "$ligne" ]; then "$echec" garage-android-disposition "ce nœud n'a pas de rôle dans la disposition de la grappe (jonction à finir)"
  elif [ "$(awk '{ print $3 }' <<<"$ligne")" = "$INV_ANDROID_ZONE" ]; then "$ok" garage-android-disposition "nœud en disposition, zone $INV_ANDROID_ZONE"
  else "$echec" garage-android-disposition "zone de la disposition ≠ zone de l'inventaire ($INV_ANDROID_ZONE)"; fi
  d=$(android_donnees)
  m=$(android_marque)
  if [ -d "$d" ] && case "$(cd "$d" && pwd -P)" in "$(cd "$(android_chemin "$INV_ANDROID_CARTE")" && pwd -P)"/*) true ;; *) false ;; esac && cmp -s "$m" "$(chemin "$A_CARTE_ID")"; then
    "$ok" garage-android-carte "données de Garage sur la carte ($INV_ANDROID_CARTE), marque conforme"
  else "$echec" garage-android-carte "données absentes de la carte ou carte différente de celle installée"; fi
  if [ "$(stat -c %a "$SECRETS/garage-rpc" 2>/dev/null)" = 600 ] && ! grep -qF "$(cat "$SECRETS/garage-rpc" 2>/dev/null)" "$(chemin "$A_CONF")"; then
    "$ok" garage-android-secrets "secrets en mode 0600, aucun secret dans la configuration"
  else "$echec" garage-android-secrets "secret RPC absent, en mode trop ouvert ou recopié dans la configuration"; fi
  if [ -x "$(android_boot)/souverain-garage.sh" ]; then "$ok" garage-android-allumage "script de démarrage Termux:Boot présent"; else "$echec" garage-android-allumage "script de démarrage absent ($(android_boot)/souverain-garage.sh)"; fi
  if command -v termux-wake-lock >/dev/null 2>&1; then "$ok" garage-android-reveil "termux-wake-lock disponible"; else "$ignore" garage-android-reveil "termux-wake-lock absent"; fi
  "$ignore" garage-android-batterie "l'exemption d'optimisation de batterie de Termux ne se vérifie pas sans adb : à régler dans Android (guide, non vérifié)"
}

android_verifier() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "vérifierait : Garage actif, au moins un pair de la grappe, nœud en disposition (zone $INV_ANDROID_ZONE), données SUR la carte avec la marque installée, secrets 0600 absents de la configuration, script de démarrage présent"
    return 0
  fi
  local rapport="" echecs=0
  # shellcheck disable=SC2329
  r_ok() { journal INFO "OK $1 : $2"; }
  # shellcheck disable=SC2329
  r_echec() {
    # Sans adresse de grappe déclarée, la jonction se fait côté grappe : non joint = alerte forte, pas une panne de l'installation.
    if [ -z "${INV_ANDROID_GRAPPE:-}" ] && { [ "$1" = garage-android-pairs ] || [ "$1" = garage-android-disposition ]; }; then
      journal ALERTE "NON JOINT $1 : $2"
      return 0
    fi
    journal ERREUR "ECHEC $1 : $2"
    echecs=$((echecs + 1))
  }
  # shellcheck disable=SC2329
  r_ignore() { journal ALERTE "IGNORÉ $1 : $2"; }
  android_sondes r_ok r_echec r_ignore
  [ "$echecs" = 0 ] || die 1 "vérification du nœud Android : $echecs échec(s) (voir ci-dessus)${rapport}"
}

# --- Désinstallation (garde les données et les secrets) -------------------------------------------------------------------------------

android_retirer_de_la_disposition() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "retirerait ce nœud de la disposition de la grappe (garage layout remove), Garage restant actif pendant le transfert des données"; return 0; fi
  android_vivant || die "$E_PREREQUIS" "Garage doit être actif et joint à la grappe pour être retiré de la disposition (relancer $(chemin "$A_DEM"))"
  local id version
  id=$(android_id)
  id=${id:0:16}
  [ -n "$(android_role_dispose "$id")" ] || { journal INFO "ce nœud n'est pas dans la disposition : rien à retirer"; return 0; }
  [ "$(android_en_attente)" = 0 ] || die 1 "des changements de disposition sont déjà en attente dans la grappe : ne pas les appliquer à son insu"
  version=$(android_version_disposition)
  android_garage layout remove "$id" >/dev/null 2>&1 || die 1 "garage layout remove refusé"
  android_garage layout apply --version "$((version + 1))" >/dev/null 2>&1 || die 1 "la disposition n'a pas pu être appliquée"
  journal ALERTE "nœud retiré de la disposition (version $((version + 1))) : Garage recopie ses données sur les autres nœuds ; ATTENDRE la fin (garage status : file de resynchronisation vide) avant de retirer la carte"
}

android_desinstaller() { # utilise RETIRER_GRAPPE, PURGER, CONFIRMER (desinstaller.sh)
  [ "${PURGER:-0}" != 1 ] || [ "${CONFIRMER:-0}" = 1 ] || die "$E_USAGE" "--purger-donnees exige --confirmer-destruction (suppression irréversible des données de la carte) : rien n'a été fait"
  [ "${RETIRER_GRAPPE:-0}" != 1 ] || android_retirer_de_la_disposition
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "arrêterait Garage proprement, retirerait le script de démarrage, la configuration et les scripts ; GARDE les données de la carte, les métadonnées et les secrets"
    [ "${PURGER:-0}" != 1 ] || journal SIMULER "purgerait les données de Garage sur la carte (irréversible)"
    return 0
  fi
  if android_vivant; then sh "$(chemin "$A_ARR")" >/dev/null || journal ALERTE "arrêt de Garage incomplet"; fi
  rm -f "$(android_boot)/souverain-garage.sh" "$(chemin "$A_CONF")" "$(chemin "$A_DEM")" "$(chemin "$A_ARR")" "$(chemin "$A_EMPREINTE")" "$(chemin "$A_PID")"
  journal INFO "Garage arrêté, script de démarrage, configuration et scripts retirés ; données (carte), métadonnées et secrets conservés"
  if [ "${PURGER:-0}" = 1 ]; then
    local d
    d=$(android_donnees)
    case "$d" in */garage/data) ;; *) die 1 "chemin de données inattendu : $d (purge refusée)" ;; esac
    rm -rf "${d:?}" "$(chemin "$A_META")" "$(android_marque)" "$(chemin "$A_CARTE_ID")"
    journal ALERTE "données de Garage purgées de la carte ($d) : à ne faire qu'après le retrait du nœud de la disposition"
  fi
}
