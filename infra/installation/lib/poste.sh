#!/usr/bin/env bash
# Nœud de stockage sur POSTE d'administrateur (rôles noeud-stockage-poste-linux, -windows, -macos ; ADR-07, INV-06, INV-01). À sourcer.
# Un poste n'est PAS un nouveau type de stockage : c'est un nœud de plus de la couche d'objets Garage (même version et même empreinte
# que les instances de la grappe, versions.lock), avec son dossier de données choisi par le MOA, sa zone de réplication et sa capacité
# DÉCLARÉE (jamais plus que l'espace libre mesuré). Il ne porte ni k3s ni base de données. Même logique que le nœud Android
# (lib/android.sh, dont les fonctions pures sont réutilisées) : détection et refus nets, secret de la grappe fourni par le MOA, jetons
# du nœud tirés sur place, jonction sans jamais créer de disposition depuis un nœud isolé, idempotence, désinstallation qui GARDE les
# données. Le MÊME code s'exécute :
#   - sous Linux, directement (amd64 ou arm64) ;
#   - sous Windows, DANS WSL2 (installer-noeud-windows.ps1 le lance ; POSTE_SYSTEME=windows) ;
#   - sous macOS, DANS la machine virtuelle Colima (installer-noeud-macos.sh le lance ; POSTE_SYSTEME=macos).
# Sécurité des données : la couche de réplication (trois copies sur trois zones de SERVEURS, mode cohérent) tolère la perte du nœud ;
# ce rôle ne l'affaiblit pas (aucune disposition d'un nœud isolé, aucune capacité supérieure à l'espace libre mesuré). Un poste
# s'ajoute aux trois copies, il ne les remplace pas.
# NON VÉRIFIÉ : Windows réel, WSL2, macOS réel, Colima, systemd d'un poste réel, arm64 ; voir docs/exploitation/noeuds-stockage-appareils.md.
# shellcheck shell=bash
# shellcheck disable=SC2034,SC2153

POSTE_SYSTEME=${POSTE_SYSTEME:-linux} # linux | windows (dans WSL2) | macos (dans la machine virtuelle Colima)
E_MACOS_ENGIN=9                            # moteur Linux de macOS absent ou non reconnu : à choisir par le MOA
# Seuils posés par l'installateur (valeurs sans source dans le TDR : décision du MOA, docs/suivi/coordination.md).
POSTE_LIBRE_MIN_MO=2048
POSTE_INTERNE_MIN_MO=512

# Chemins logiques (préfixés par RACINE : vide pour le super-utilisateur, $HOME/.local/share/souverain sinon).
P_BIN=/usr/local/bin/souverain-garage
P_DEM=/usr/local/bin/souverain-garage-demarrer
P_ARR=/usr/local/bin/souverain-garage-arreter
P_CONF=/etc/souverain/poste/garage.toml
P_META=/var/lib/souverain/poste/garage/meta
P_PID=/var/lib/souverain/poste/garage.pid
P_LOG=/var/log/souverain-installation/garage-poste.log
P_DISQUE_ID=/var/lib/souverain/poste/disque-id
P_EMPREINTE=/var/lib/souverain/poste/empreinte-demarree
P_TELECHARGEMENT=/var/lib/souverain/poste/garage.telechargement
P_UNITE=souverain-garage-poste.service

# Dossiers refusés (miroir exact de inventaire.py : dossier_poste_refuse ; tests/infra/installation-poste.test.ts les compare).
POSTE_SYSTEME_EXACTS=" / /home /var /tmp /mnt /media /opt /srv /Users /Volumes /Applications "
POSTE_SYSTEME_ARBRES=" /bin /boot /dev /etc /lib /lib32 /lib64 /proc /root /run /sbin /sys /usr /System /Library /private/etc /private/var/db "

poste_dossier_motif() { # systeme dossier → motif de refus (vide si accepté)
  local s=$1 d=$2 c r
  case "/$d/" in */../*) echo "chemin relatif (..) refusé"; return 0 ;; esac
  if [ "$s" = windows ]; then
    [[ "$d" =~ ^[A-Za-z]:/[^/] ]] || { echo "un dossier sur un disque Windows est exigé (lettre, barres obliques : D:/Souverain)"; return 0; }
    r=$(printf '%s' "${d:2}" | tr '[:upper:]' '[:lower:]')
    # shellcheck disable=SC2016  # « $recycle.bin » est un nom de dossier littéral
    for c in /windows "/program files" /programdata "/system volume information" '/$recycle.bin'; do
      if [ "$r" = "$c" ] || [[ "$r" == "$c"/* ]]; then echo "dossier du système Windows refusé"; return 0; fi
    done
    return 0
  fi
  [[ "$d" == /* ]] || { echo "un chemin absolu est exigé"; return 0; }
  r=${d%/}
  [ -n "$r" ] || r=/
  case "$POSTE_SYSTEME_EXACTS" in *" $r "*) echo "racine ou dossier commun du système : choisir un dossier DÉDIÉ"; return 0 ;; esac
  for c in $POSTE_SYSTEME_ARBRES; do
    if [ "$d" = "$c" ] || [[ "$d" == "$c"/* ]]; then echo "dossier du système refusé"; return 0; fi
  done
  return 0
}

poste_arch() { # → amd64 | arm64 (codes : 1 = 32 bits, 2 = inconnue)
  case "$(uname -m)" in
    x86_64 | amd64) echo amd64 ;;
    aarch64 | arm64) echo arm64 ;;
    armv7* | armv8l | armv6* | arm | i?86) return 1 ;;
    *) return 2 ;;
  esac
}
poste_elf_attendu() { # arch
  if [ -n "${SOUVERAIN_POSTE_ELF:-}" ]; then printf '%s' "$SOUVERAIN_POSTE_ELF"; elif [ "$1" = amd64 ]; then printf 3e; else printf b7; fi
}
poste_nom_fichier() { # arch version
  if [ "$1" = amd64 ]; then printf 'garage-x86_64-%s' "$2"; else printf 'garage-aarch64-%s' "$2"; fi
}

poste_mo() { android_mo "$1"; }
poste_libre_mo() { android_libre_mo "$1"; }
poste_libre_ancetre() { # premier ancêtre existant du chemin
  local d=$1
  while [ ! -d "$d" ] && [ "$d" != / ] && [ -n "$d" ]; do d=$(dirname "$d"); done
  poste_libre_mo "$d"
}

# --- Chemins de données ----------------------------------------------------------------------------------------------------------

# Windows : « D:/Souverain » → chemin WSL (wslpath, sinon /mnt/d/Souverain). Linux et macOS : le chemin déclaré.
poste_dossier_local() {
  local d=$INV_POSTE_DOSSIER
  if [ "$POSTE_SYSTEME" = windows ]; then
    if command -v wslpath >/dev/null 2>&1; then wslpath -u "$d" 2>/dev/null || return 1
    else printf '/mnt/%s%s' "$(printf '%s' "${d:0:1}" | tr '[:upper:]' '[:lower:]')" "${d:2}"; fi
  else
    printf '%s' "$d"
  fi
}
poste_donnees() { printf '%s/garage/data' "$(poste_dossier_local)"; }
poste_marque() { printf '%s/garage/.souverain-disque' "$(poste_dossier_local)"; }
poste_garage() { "$(chemin "$P_BIN")" -c "$(chemin "$P_CONF")" "$@"; }
# Adresse d'écoute du RPC : celle de la machine sous Linux ; dans WSL2 et dans la machine virtuelle Colima, toutes celles de
# l'environnement (l'adresse du poste est celle de l'hôte, redirigée ou partagée par WSL2 miroir / Colima) ; l'adresse ANNONCÉE est toujours celle du poste.
poste_adresse_ecoute() { if [ "$POSTE_SYSTEME" = linux ]; then printf '%s' "$INV_ADRESSE"; else printf '0.0.0.0'; fi; }

# --- Contrôles préalables (réels : jamais en simulation, qui ne touche pas à la machine) ----------------------------------------------

poste_controler_environnement() {
  local c
  case "$POSTE_SYSTEME" in
    windows)
      [ "$(uname -s)" = Linux ] || die "$E_PREREQUIS" "le rôle noeud-stockage-poste-windows s'exécute DANS WSL2 (installer-noeud-windows.ps1) : système $(uname -s) non pris en charge"
      grep -qi 'microsoft' "${SOUVERAIN_POSTE_PROC_VERSION:-/proc/version}" 2>/dev/null || die "$E_PREREQUIS" "ce n'est pas WSL : lancer installer-noeud-windows.ps1 depuis Windows (PowerShell)"
      grep -qi 'WSL2' "${SOUVERAIN_POSTE_PROC_VERSION:-/proc/version}" 2>/dev/null || die "$E_PREREQUIS" "WSL 1 refusé : WSL2 exigé (wsl --set-version <distribution> 2)"
      ;;
    macos)
      [ "$(uname -s)" = Linux ] || die "$E_PREREQUIS" "le rôle noeud-stockage-poste-macos s'exécute DANS la machine virtuelle Colima (installer-noeud-macos.sh) : système $(uname -s) non pris en charge"
      ;;
    *)
      [ "$(uname -s)" = Linux ] || die "$E_PREREQUIS" "le rôle noeud-stockage-poste-linux s'exécute sous Linux (système $(uname -s)) : environnement non pris en charge"
      ;;
  esac
  for c in sha256sum awk od head df mktemp install du cmp; do
    command -v "$c" >/dev/null 2>&1 || die "$E_PREREQUIS" "commande absente : $c (paquets coreutils, gawk ou mawk, diffutils)"
  done
}

poste_controler_architecture() {
  local arch rc=0 bits
  arch=$(poste_arch) || rc=$?
  case "$rc" in
    1) die "$E_PREFLIGHT" "architecture « $(uname -m) » : système 32 bits refusé (Garage figé pour amd64 et arm64 seulement)" ;;
    2) die "$E_PREFLIGHT" "architecture « $(uname -m) » non prise en charge (amd64 ou arm64 exigé)" ;;
  esac
  bits=$(getconf LONG_BIT 2>/dev/null || echo 64)
  [ "$bits" = 64 ] || die "$E_PREFLIGHT" "espace utilisateur 32 bits (LONG_BIT=$bits) : refusé (64 bits exigé)"
  printf '%s' "$arch"
}

poste_controler_dossier() {
  local motif d essai reel
  motif=$(poste_dossier_motif "$POSTE_SYSTEME" "$INV_POSTE_DOSSIER")
  [ -z "$motif" ] || die "$E_PREFLIGHT" "dossier de données « $INV_POSTE_DOSSIER » refusé : $motif"
  d=$(poste_dossier_local) || die "$E_PREREQUIS" "chemin Windows « $INV_POSTE_DOSSIER » illisible (wslpath)"
  if [ "$POSTE_SYSTEME" = windows ]; then
    [ -d "$(poste_dossier_local_lecteur)" ] || die "$E_PREFLIGHT" "le disque ${INV_POSTE_DOSSIER:0:2} n'est pas visible dans WSL2 (disque absent, déconnecté ou non monté). Rien n'est écrit"
  fi
  [ -d "$d" ] || die "$E_PREFLIGHT" "dossier de données absent : $d (disque non monté ou dossier non créé : il est choisi et préparé par le MOA, l'installateur ne crée jamais le dossier d'un disque). Rien n'est écrit"
  reel=$(cd "$d" 2>/dev/null && pwd -P) || die "$E_PREFLIGHT" "dossier de données illisible : $d"
  if [ "$POSTE_SYSTEME" != windows ]; then
    motif=$(poste_dossier_motif linux "$reel")
    [ -z "$motif" ] || die "$E_PREFLIGHT" "le dossier $d désigne $reel : $motif"
  fi
  essai=$d/.souverain-ecriture
  if ! : >"$essai" 2>/dev/null; then die "$E_PREFLIGHT" "dossier $d non inscriptible par l'utilisateur $(id -un) : droits à corriger par le MOA"; fi
  rm -f "$essai"
}
poste_dossier_local_lecteur() { # racine du disque Windows vue de WSL
  if command -v wslpath >/dev/null 2>&1; then wslpath -u "${INV_POSTE_DOSSIER:0:2}/" 2>/dev/null; else printf '/mnt/%s' "$(printf '%s' "${INV_POSTE_DOSSIER:0:1}" | tr '[:upper:]' '[:lower:]')"; fi
}

poste_controler_espace() {
  local voulu libre utilise=0 effectif interne d
  voulu=$(poste_mo "$INV_POSTE_CAPACITE") || die "$E_INVENTAIRE" "capacité « $INV_POSTE_CAPACITE » illisible"
  libre=$(poste_libre_mo "$(poste_dossier_local)")
  [[ "$libre" =~ ^[0-9]+$ ]] || die "$E_PREFLIGHT" "espace libre du dossier de données illisible (df) : refusé"
  d=$(poste_donnees)
  # Une réexécution compte ce que Garage occupe déjà : la capacité déclarée se compare à libre + déjà occupé.
  if [ -d "$d" ]; then utilise=$(($(du -sk "$d" 2>/dev/null | awk '{ print $1 }') / 1024)); fi
  effectif=$((libre + utilise))
  [ "$libre" -ge "$POSTE_LIBRE_MIN_MO" ] || [ "$utilise" -gt 0 ] || die "$E_PREFLIGHT" "espace libre insuffisant : $libre Mio libres, $POSTE_LIBRE_MIN_MO Mio au moins exigés"
  [ "$voulu" -le "$effectif" ] || die "$E_PREFLIGHT" "capacité déclarée $INV_POSTE_CAPACITE ($voulu Mio) supérieure à l'espace libre mesuré ($effectif Mio) : jamais plus que l'espace libre (corriger l'inventaire)"
  [ "$((voulu * 10))" -le "$((effectif * 9))" ] || journal ALERTE "capacité déclarée $INV_POSTE_CAPACITE : plus de 90 % de l'espace libre mesuré ($effectif Mio) ; le disque sera plein"
  interne=$(poste_libre_ancetre "$(chemin /var/lib)")
  [ "${interne:-0}" -ge "$POSTE_INTERNE_MIN_MO" ] || die "$E_PREFLIGHT" "espace des métadonnées : ${interne:-0} Mio libres, $POSTE_INTERNE_MIN_MO Mio exigés (binaire et métadonnées de Garage, sur le disque système)"
  journal INFO "espace : $libre Mio libres dans le dossier de données (capacité déclarée $INV_POSTE_CAPACITE), ${interne} Mio libres pour les métadonnées"
}

poste_prerequis() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "contrôlerait : système ($POSTE_SYSTEME), architecture amd64 ou arm64 64 bits (32 bits refusé), dossier de données présent et inscriptible ($INV_POSTE_DOSSIER), espace libre ≥ capacité déclarée ($INV_POSTE_CAPACITE) et ≥ $POSTE_LIBRE_MIN_MO Mio"
    return 0
  fi
  poste_controler_environnement
  poste_controler_architecture >/dev/null
  poste_controler_dossier
  poste_controler_espace
}

# --- Binaire Garage figé par somme ---------------------------------------------------------------------------------------------------

# Section de versions.lock qui porte le binaire de l'architecture : [garage-poste] (sha256_amd64, sha256_arm64) ; pour arm64, repli sur
# [garage-android] (c'est le même binaire aarch64). Aucune somme n'est inventée : sans entrée, refus « version à figer par le MOA ».
poste_section_binaire() { # arch → nom de section
  if [ -n "$(lire_verrou garage-poste version)" ]; then printf garage-poste; return 0; fi
  if [ "$1" = arm64 ] && [ -n "$(lire_verrou garage-android version)" ]; then printf garage-android; return 0; fi
  version_a_figer_moa garage-poste "Garage amd64 et arm64, nœud de stockage sur poste d'administrateur" "ADR-07, INV-06" >/dev/null
}

poste_binaire_verrou() { # arch → somme sha256 du binaire figé ; refus sinon
  local arch=$1 section v vg somme cle
  section=$(poste_section_binaire "$arch")
  v=$(version_figee "$section")
  vg=$(version_figee garage)
  [ "$v" = "$vg" ] || die "$E_VERSION" "$section $v ≠ garage $vg : tous les nœuds de la couche d'objets ont la même version (INV-06)"
  if [ "$section" = garage-poste ]; then cle=sha256_$arch; else cle=sha256; fi
  somme=$(lire_verrou "$section" "$cle")
  [[ "$somme" =~ ^[0-9a-f]{64}$ ]] || die "$E_VERSION" "version à figer par le MOA : [$section] sans $cle du binaire $arch (64 hexadécimaux exigés dans $VERSIONS_LOCK). L'installateur n'invente aucune somme (ENG-01)"
  printf '%s' "$somme"
}

poste_binaire() {
  local arch somme fichier url tmp reel bin machine attendu
  arch=$(poste_controler_architecture)
  somme=$(poste_binaire_verrou "$arch")
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "installerait le binaire Garage $arch $(version_figee garage) ($P_BIN) après vérification de sa somme sha256 contre versions.lock ; refus si la somme diffère"
    return 0
  fi
  bin=$(chemin "$P_BIN")
  if [ -f "$bin" ] && [ "$(somme_sha256 "$bin")" = "$somme" ]; then
    journal INFO "binaire Garage $arch déjà en place (somme conforme)"
    return 0
  fi
  fichier=$(lire_verrou "$(poste_section_binaire "$arch")" "fichier_$arch")
  [ -n "$fichier" ] || fichier=$(poste_nom_fichier "$arch" "$(version_figee garage)")
  url=""
  [ -z "${INV_SOURCES_BINAIRES:-}" ] || url=$INV_SOURCES_BINAIRES/$fichier
  if [ -z "$url" ] && { [ -z "${INV_SOURCES_LOCALES:-}" ] || [ ! -f "$(chemin "$INV_SOURCES_LOCALES")/$fichier" ]; }; then
    die "$E_PREREQUIS" "binaire Garage $arch introuvable : déposer « $fichier » dans le dossier local (sources.dossier_local) ou déclarer sources.binaires (préparation : infra/installation/preparer-garage-poste.sh)"
  fi
  mkdir -p "$(dirname "$(chemin "$P_TELECHARGEMENT")")"
  tmp=$(chemin "$P_TELECHARGEMENT")
  rm -f "$tmp"
  recuperer "$url" "$fichier" "$tmp"
  machine=$(android_elf_machine "$tmp")
  attendu=$(poste_elf_attendu "$arch")
  if [ "$machine" != "$attendu" ]; then
    rm -f "$tmp"
    die "$E_SOMME" "le fichier $fichier n'est pas un exécutable ELF $arch 64 bits (trouvé : $machine) : refusé"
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
  journal INFO "binaire Garage $arch installé ($P_BIN, somme vérifiée contre versions.lock)"
  "$bin" --version 2>/dev/null | grep -qF "$(version_figee garage)" || die 1 "le binaire installé n'annonce pas la version figée $(version_figee garage) (exécutable sur cet appareil ?)"
}

# --- Secrets, configuration, scripts -------------------------------------------------------------------------------------------------

poste_secrets() {
  # Le secret RPC est CELUI de la grappe (un autre créerait une grappe séparée) : fourni par le MOA, jamais généré ici.
  secret_fourni garage-rpc "secret RPC de la grappe Garage : le MÊME que celui des instances (Secret garage-secrets, clé rpc_secret)" >/dev/null
  secret_local garage-poste-admin 32 hex >/dev/null
  secret_local garage-poste-metriques 32 hex >/dev/null
  [ "$SIMULER" = 1 ] && return 0
  local f=$SECRETS/garage-rpc
  [[ "$(tr -d '\n' <"$f")" =~ ^[0-9a-f]{64}$ ]] || die "$E_PREREQUIS" "le secret RPC garage-rpc doit être 64 caractères hexadécimaux (celui de la grappe) : refusé"
  for f in garage-rpc garage-poste-admin garage-poste-metriques; do chmod 0600 "$SECRETS/$f"; done
}

poste_configuration() {
  local donnees meta
  donnees=$(poste_donnees)
  meta=$(chemin "$P_META")
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "créerait les données de Garage DANS le dossier déclaré ($INV_POSTE_DOSSIER/garage/data), les métadonnées sur le disque système ($P_META), puis écrirait $P_CONF (RPC $(poste_adresse_ecoute):$INV_POSTE_PORT_RPC, annoncé $INV_ADRESSE ; S3 et administration sur la boucle locale seulement)"
  else
    mkdir -p "$donnees" "$meta"
    chmod 0700 "$meta"
    poste_marquer_disque
  fi
  ecrire_fichier "$P_CONF" 0600 <<CONF
# Écrit par infra/installation (rôle noeud-stockage-poste-$POSTE_SYSTEME). Aucun secret ici : seuls des chemins de fichiers de secrets.
# Données dans le dossier déclaré à l'inventaire ; métadonnées (SQLite) sur le disque système, plus rapide et plus sûr qu'un disque amovible.
metadata_dir = "$meta"
data_dir = "$donnees"
db_engine = "sqlite"
metadata_fsync = true
data_fsync = true

# Mêmes réglages que la grappe (DAT-09) : trois copies, mode cohérent.
replication_factor = 3
consistency_mode = "consistent"

rpc_bind_addr = "$(poste_adresse_ecoute):$INV_POSTE_PORT_RPC"
rpc_public_addr = "$INV_ADRESSE:$INV_POSTE_PORT_RPC"
rpc_secret_file = "$SECRETS/garage-rpc"

# Aucun client ne s'adresse à un poste : S3 et administration n'écoutent que sur la boucle locale.
[s3_api]
s3_region = "souverain"
api_bind_addr = "127.0.0.1:$INV_POSTE_PORT_S3"

[admin]
api_bind_addr = "127.0.0.1:$INV_POSTE_PORT_ADMIN"
admin_token_file = "$SECRETS/garage-poste-admin"
metrics_token_file = "$SECRETS/garage-poste-metriques"
CONF
}

# Marque du disque : écrite une fois dans le dossier de données, copiée sur le disque système. Garage ne démarre que si le dossier
# présent est celui qui a été installé (un disque absent, vidé ou remplacé ferait croire à la grappe qu'un nœud neuf a perdu ses données).
poste_marquer_disque() {
  local m interne
  m=$(poste_marque)
  interne=$(chemin "$P_DISQUE_ID")
  mkdir -p "$(dirname "$interne")"
  if [ ! -f "$m" ] && [ ! -f "$interne" ]; then
    printf 'souverain-poste %s %s\n' "$INV_MACHINE" "$(head -c16 /dev/urandom | od -An -tx1 | tr -d ' \n')" >"$m"
    cp "$m" "$interne"
    journal INFO "disque marqué (identifiant tiré sur place)"
  elif [ -f "$m" ] && [ ! -f "$interne" ]; then
    cp "$m" "$interne"
    journal INFO "disque déjà marqué : identifiant repris sur le disque système"
  elif [ ! -f "$m" ]; then
    die "$E_PREFLIGHT" "le disque présent n'est pas celui qui a été installé (marque absente de $INV_POSTE_DOSSIER) : Garage n'est pas démarré. Remettre le disque d'origine ; pour un disque neuf, retirer le nœud de la grappe d'abord (docs/exploitation/noeuds-stockage-appareils.md)"
  elif ! cmp -s "$m" "$interne"; then
    die "$E_PREFLIGHT" "le disque présent n'est pas celui qui a été installé (marque différente) : Garage n'est pas démarré"
  fi
}

poste_mode_service() {
  local m=${SOUVERAIN_POSTE_SERVICE:-auto}
  case "$m" in
    systemd-systeme | systemd-utilisateur | script) printf '%s' "$m"; return 0 ;;
    auto) ;;
    *) die "$E_USAGE" "SOUVERAIN_POSTE_SERVICE « $m » inconnu (auto, systemd-systeme, systemd-utilisateur, script)" ;;
  esac
  case "$POSTE_SYSTEME" in windows | macos) printf script; return 0 ;; esac
  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    if [ "$(id -u)" = 0 ]; then printf systemd-systeme; else printf systemd-utilisateur; fi
  else
    printf script
  fi
}
poste_unite_dir() {
  if [ "$1" = systemd-systeme ]; then chemin /etc/systemd/system
  else printf '%s' "${SOUVERAIN_POSTE_UNITE_DIR:-${XDG_CONFIG_HOME:-${HOME:-/}/.config}/systemd/user}"; fi
}
poste_systemctl() { # mode args…
  local m=$1
  shift
  if [ "$m" = systemd-utilisateur ]; then systemctl --user "$@"; else systemctl "$@"; fi
}
poste_systemd_utilisable() { # mode
  if [ "$1" = systemd-systeme ]; then systemd_actif; else command -v systemctl >/dev/null 2>&1 && [ -d "/run/user/$(id -u)/systemd" ] && systemctl --user show-environment >/dev/null 2>&1; fi
}

poste_scripts() {
  local sh=/bin/sh donnees marque mode unite dir
  donnees=$(poste_donnees)
  marque=$(poste_marque)
  ecrire_fichier "$P_DEM" 0755 <<DEM
#!$sh
# Écrit par infra/installation (rôle noeud-stockage-poste-$POSTE_SYSTEME) : démarre Garage si (et seulement si) le dossier installé est présent.
#   souverain-garage-demarrer                 en arrière-plan (fichier de processus)
#   souverain-garage-demarrer --premier-plan  au premier plan (systemd, tâche planifiée Windows, LaunchAgent macOS)
set -eu
PID='$(chemin "$P_PID")'
LOG='$(chemin "$P_LOG")'
mkdir -p "\$(dirname "\$LOG")" "\$(dirname "\$PID")"
if [ ! -d '$donnees' ]; then echo "\$(date -u +%Y-%m-%dT%H:%M:%SZ) dossier de données absent : Garage non démarré" >>"\$LOG"; echo "dossier de données absent : Garage non démarré" >&2; exit 3; fi
if ! cmp -s '$marque' '$(chemin "$P_DISQUE_ID")' 2>/dev/null; then echo "\$(date -u +%Y-%m-%dT%H:%M:%SZ) disque différent de celui installé : Garage non démarré" >>"\$LOG"; echo "disque différent : Garage non démarré" >&2; exit 4; fi
if [ "\${1:-}" = --premier-plan ]; then
  echo \$\$ >"\$PID"
  RUST_LOG=garage=info exec '$(chemin "$P_BIN")' -c '$(chemin "$P_CONF")' server
fi
if [ -f "\$PID" ] && kill -0 "\$(cat "\$PID")" 2>/dev/null; then echo "Garage déjà actif (pid \$(cat "\$PID"))"; exit 0; fi
RUST_LOG=garage=info nohup '$(chemin "$P_BIN")' -c '$(chemin "$P_CONF")' server >>"\$LOG" 2>&1 &
echo \$! >"\$PID"
echo "Garage démarré (pid \$!)"
DEM
  ecrire_fichier "$P_ARR" 0755 <<ARR
#!$sh
# Écrit par infra/installation (rôle noeud-stockage-poste-$POSTE_SYSTEME) : arrêt PROPRE de Garage (SIGTERM, attente), à lancer avant de débrancher le disque.
set -eu
PID='$(chemin "$P_PID")'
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
echo "Garage arrêté proprement : le disque peut être débranché"
ARR
  mode=$(poste_mode_service)
  case "$mode" in
    systemd-*)
      dir=$(poste_unite_dir "$mode")
      unite=$dir/$P_UNITE
      if [ "$SIMULER" = 1 ]; then
        journal SIMULER "écrirait l'unité $unite (mode $mode : démarrage automatique ; utilisateur : loginctl enable-linger pour démarrer sans ouverture de session)"
      else
        mkdir -p "$dir"
        poste_ecrire_unite "$mode" "$unite"
      fi
      ;;
    *) journal ALERTE "pas de service systemd (mode $mode) : Garage est démarré par script ; le démarrage automatique à l'ouverture de session est assuré par l'installateur de $POSTE_SYSTEME (Windows : tâche planifiée ; macOS : LaunchAgent), sinon à lancer à la main" ;;
  esac
}

poste_ecrire_unite() { # mode fichier
  local mode=$1 f=$2 tmp cible=default.target extra=""
  [ "$mode" = systemd-systeme ] && { cible=multi-user.target; extra="RequiresMountsFor=$(poste_dossier_local)"; }
  tmp=$(mktemp)
  cat >"$tmp" <<UNITE
# Écrit par infra/installation (rôle noeud-stockage-poste-linux). Garage ne démarre que si le dossier de données installé est présent
# (le script de démarrage le contrôle ; code 3 ou 4 = ne pas relancer).
[Unit]
Description=Nœud de stockage Garage sur poste (SouverainNet)
After=network-online.target local-fs.target
Wants=network-online.target
$extra

[Service]
Type=simple
ExecStart=$(chemin "$P_DEM") --premier-plan
KillSignal=SIGTERM
TimeoutStopSec=90
Restart=on-failure
RestartSec=10
RestartPreventExitStatus=3 4
NoNewPrivileges=true

[Install]
WantedBy=$cible
UNITE
  if [ -f "$f" ] && cmp -s "$tmp" "$f"; then
    journal INFO "inchangé $f"
    rm -f "$tmp"
  else
    install -m 0644 "$tmp" "$f"
    rm -f "$tmp"
    CHANGE=1
    journal INFO "écrit $f"
  fi
}

# --- Démarrage et jonction ---------------------------------------------------------------------------------------------------------

poste_vivant() { local p; p=$(chemin "$P_PID"); [ -f "$p" ] && kill -0 "$(cat "$p")" 2>/dev/null; }

poste_demarrer() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "démarrerait Garage (service systemd ou script selon le mode) puis attendrait que son RPC réponde ; ne le redémarre que si sa configuration ou son binaire ont changé"
    return 0
  fi
  local empreinte courant t=0 mode
  mode=$(poste_mode_service)
  empreinte=$(cat "$(chemin "$P_CONF")" "$(chemin "$P_BIN")" | sha256sum | cut -d' ' -f1)
  courant=$(cat "$(chemin "$P_EMPREINTE")" 2>/dev/null || true)
  if [[ "$mode" == systemd-* ]] && poste_systemd_utilisable "$mode"; then
    poste_systemctl "$mode" daemon-reload
    poste_systemctl "$mode" enable "$P_UNITE" >/dev/null 2>&1 || journal ALERTE "systemctl enable $P_UNITE refusé"
    if [ "$mode" = systemd-utilisateur ]; then
      if command -v loginctl >/dev/null 2>&1 && ! loginctl enable-linger "$(id -un)" >/dev/null 2>&1; then
        journal ALERTE "loginctl enable-linger refusé : le service ne démarrera qu'à l'ouverture de session (le MOA peut lancer « sudo loginctl enable-linger $(id -un) »)"
      fi
    fi
    if ! poste_systemctl "$mode" is-active --quiet "$P_UNITE"; then poste_systemctl "$mode" start "$P_UNITE"; journal INFO "$P_UNITE démarré"
    elif [ "$courant" != "$empreinte" ]; then poste_systemctl "$mode" restart "$P_UNITE"; journal INFO "$P_UNITE redémarré (configuration ou binaire modifiés)"
    else journal INFO "$P_UNITE déjà actif, inchangé"; fi
  else
    [[ "$mode" != systemd-* ]] || journal ALERTE "systemd inutilisable dans cette session : Garage est démarré par script, sans démarrage automatique"
    if poste_vivant && [ "$courant" = "$empreinte" ]; then
      journal INFO "Garage déjà actif, inchangé"
    else
      if poste_vivant; then
        sh "$(chemin "$P_ARR")" >/dev/null
        journal INFO "Garage arrêté pour prendre la configuration ou le binaire modifiés"
      fi
      sh "$(chemin "$P_DEM")" >/dev/null || die 1 "Garage n'a pas démarré (voir $P_LOG)"
      journal INFO "Garage démarré"
    fi
  fi
  printf '%s\n' "$empreinte" >"$(chemin "$P_EMPREINTE")"
  until poste_garage status >/dev/null 2>&1; do
    t=$((t + 2))
    [ "$t" -le "${SOUVERAIN_POSTE_ATTENTE:-60}" ] || die 1 "le RPC de Garage ne répond pas après ${SOUVERAIN_POSTE_ATTENTE:-60} s (voir $P_LOG)"
    sleep 2
  done
}

poste_id() { poste_garage node id -q 2>/dev/null | tr -d '\r' | tail -n 1; }
poste_statut() { poste_garage status 2>/dev/null | tr -d '\r'; }
poste_pairs() { # identifiant court → nombre de nœuds en bonne santé autres que le nôtre
  poste_statut | awk -v moi="$1" '/HEALTHY NODES/ { d = 1; next } /FAILED NODES|=====/ { d = 0 } d && $1 ~ /^[0-9a-f]{16}$/ && $1 != moi { n++ } END { print n + 0 }'
}
poste_role_dispose() {
  poste_garage layout show 2>/dev/null | tr -d '\r' | awk -v id="$1" '/CURRENT CLUSTER LAYOUT/ { d = 1; next } /STAGED ROLE CHANGES|NEW CLUSTER LAYOUT/ { d = 0 } d && $1 == id { print; exit }'
}
poste_version_disposition() { poste_garage layout show 2>/dev/null | tr -d '\r' | sed -n 's/^Current cluster layout version: *//p' | head -n 1; }
poste_en_attente() {
  poste_garage layout show 2>/dev/null | tr -d '\r' | awk '/STAGED ROLE CHANGES/ { d = 1; next } /NEW CLUSTER LAYOUT|=====/ { d = 0 } d && $1 ~ /^[0-9a-f]{16}$/ { n++ } END { print n + 0 }'
}
poste_commande_jonction() {
  printf 'garage node connect %s\ngarage layout assign %s -z %s -c %s\ngarage layout apply --version <N+1>\n' "$1" "${1%%@*}" "$INV_POSTE_ZONE" "$INV_POSTE_CAPACITE"
}

poste_rejoindre() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "se connecterait à la grappe (${INV_POSTE_GRAPPE:-aucune adresse déclarée}) puis, SEULEMENT si la disposition de la grappe est reçue, assignerait ce nœud (zone $INV_POSTE_ZONE, capacité $INV_POSTE_CAPACITE) et appliquerait la disposition (garage layout), comme le rôle stockage-objets"
    return 0
  fi
  local long id t=0 pairs ligne version zone
  long=$(poste_id)
  [[ "$long" =~ ^[0-9a-f]{64}@ ]] || die 1 "identité du nœud Garage illisible (garage node id)"
  id=${long:0:16}
  if [ -z "$INV_POSTE_GRAPPE" ]; then
    journal ALERTE "aucune adresse de grappe déclarée (poste.grappe) : ce nœud n'est PAS joint. Depuis une instance de la grappe, exécuter :"
    poste_commande_jonction "$long" | while IFS= read -r l; do journal ALERTE "  $l"; done
    return 0
  fi
  case "$INV_POSTE_GRAPPE" in
    0000000000000000000000000000000000000000000000000000000000000000@*) die "$E_VERSION" "identité de grappe d'exemple (poste.grappe) : la remplacer par « garage node id » d'une instance de la grappe" ;;
  esac
  poste_garage node connect "$INV_POSTE_GRAPPE" >/dev/null 2>&1 || die 1 "connexion refusée à la grappe ($INV_POSTE_GRAPPE) : adresse joignable ? secret RPC identique ? pare-feu ?"
  until pairs=$(poste_pairs "$id") && [ "${pairs:-0}" -ge 1 ]; do
    t=$((t + 2))
    [ "$t" -le "${SOUVERAIN_POSTE_ATTENTE:-60}" ] || die 1 "aucun pair de la grappe en bonne santé après ${SOUVERAIN_POSTE_ATTENTE:-60} s : jonction abandonnée"
    sleep 2
  done
  t=0
  # Garde-fou : jamais de disposition d'un nœud isolé (elle créerait une grappe séparée, avec ses propres données).
  until version=$(poste_version_disposition) && [ "${version:-0}" -ge 1 ] 2>/dev/null; do
    t=$((t + 2))
    [ "$t" -le "${SOUVERAIN_POSTE_ATTENTE:-60}" ] || die 1 "la disposition de la grappe n'est pas reçue (version ${version:-0}) : aucune disposition n'est créée depuis un nœud isolé"
    sleep 2
  done
  ligne=$(poste_role_dispose "$id")
  if [ -n "$ligne" ]; then
    zone=$(awk '{ print $3 }' <<<"$ligne")
    if [ "$zone" = "$INV_POSTE_ZONE" ]; then journal INFO "disposition déjà en place pour ce nœud (zone $zone) : inchangée"
    else journal ALERTE "ce nœud est en zone $zone dans la disposition, l'inventaire dit $INV_POSTE_ZONE : la disposition n'est pas modifiée en silence"; fi
    return 0
  fi
  [ "$(poste_en_attente)" = 0 ] || die 1 "des changements de disposition sont déjà en attente dans la grappe : ne pas les appliquer à son insu (garage layout show)"
  poste_garage layout assign "$id" -z "$INV_POSTE_ZONE" -c "$INV_POSTE_CAPACITE" >/dev/null 2>&1 || die 1 "garage layout assign refusé"
  poste_garage layout apply --version "$((version + 1))" >/dev/null 2>&1 || die 1 "la disposition de Garage n'a pas pu être appliquée (garage layout apply)"
  journal INFO "nœud $id ajouté à la disposition : zone $INV_POSTE_ZONE, capacité $INV_POSTE_CAPACITE (version $((version + 1)))"
}

# --- Vérification (aucune sonde simulée) --------------------------------------------------------------------------------------------------

# poste_sondes ok echec ignore : trois fonctions de rapport.
poste_sondes() {
  local ok=$1 echec=$2 ignore=$3 id pairs ligne d m dloc mode
  if poste_vivant; then "$ok" poste-processus "Garage actif (pid $(cat "$(chemin "$P_PID")"))"; else "$echec" poste-processus "Garage n'est pas actif ($(chemin "$P_DEM") pour le démarrer)"; return 0; fi
  id=$(poste_id)
  id=${id:0:16}
  pairs=$(poste_pairs "$id")
  if [ "${pairs:-0}" -ge 1 ]; then "$ok" poste-pairs "$pairs pair(s) de la grappe en bonne santé"; else "$echec" poste-pairs "aucun pair de la grappe joint"; fi
  ligne=$(poste_role_dispose "$id")
  if [ -z "$ligne" ]; then "$echec" poste-disposition "ce nœud n'a pas de rôle dans la disposition de la grappe (jonction à finir)"
  elif [ "$(awk '{ print $3 }' <<<"$ligne")" = "$INV_POSTE_ZONE" ]; then "$ok" poste-disposition "nœud en disposition, zone $INV_POSTE_ZONE"
  else "$echec" poste-disposition "zone de la disposition ≠ zone de l'inventaire ($INV_POSTE_ZONE)"; fi
  d=$(poste_donnees)
  m=$(poste_marque)
  dloc=$(poste_dossier_local)
  if [ -d "$d" ] && case "$(cd "$d" && pwd -P)" in "$(cd "$dloc" && pwd -P)"/*) true ;; *) false ;; esac && cmp -s "$m" "$(chemin "$P_DISQUE_ID")"; then
    "$ok" poste-disque "données de Garage dans le dossier déclaré ($INV_POSTE_DOSSIER), marque conforme"
  else "$echec" poste-disque "données absentes du dossier déclaré ou disque différent de celui installé"; fi
  if [ "$(stat -c %a "$SECRETS/garage-rpc" 2>/dev/null)" = 600 ] && ! grep -qF "$(cat "$SECRETS/garage-rpc" 2>/dev/null)" "$(chemin "$P_CONF")"; then
    "$ok" poste-secrets "secrets en mode 0600, aucun secret dans la configuration"
  else "$echec" poste-secrets "secret RPC absent, en mode trop ouvert ou recopié dans la configuration"; fi
  mode=$(poste_mode_service)
  case "$mode" in
    systemd-*)
      if [ -f "$(poste_unite_dir "$mode")/$P_UNITE" ]; then
        if poste_systemd_utilisable "$mode" && poste_systemctl "$mode" is-enabled --quiet "$P_UNITE" 2>/dev/null; then "$ok" poste-demarrage "unité $P_UNITE activée ($mode)"
        else "$ignore" poste-demarrage "unité écrite ($mode) mais activation non vérifiable ici (systemd inutilisable dans cette session)"; fi
      else "$echec" poste-demarrage "unité $P_UNITE absente"; fi
      ;;
    *) "$ignore" poste-demarrage "démarrage automatique assuré par l'installateur de $POSTE_SYSTEME (tâche planifiée ou LaunchAgent), non vérifiable ici" ;;
  esac
  "$ignore" poste-veille "la mise en veille de l'appareil arrête Garage : un portable s'endort (guide, non vérifié) ; la grappe tolère l'absence du nœud, jamais compter sur lui seul"
}

poste_verifier() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "vérifierait : Garage actif, au moins un pair de la grappe, nœud en disposition (zone $INV_POSTE_ZONE), données DANS le dossier déclaré avec la marque installée, secrets 0600 absents de la configuration, démarrage automatique"
    return 0
  fi
  local echecs=0
  # shellcheck disable=SC2329
  r_ok() { journal INFO "OK $1 : $2"; }
  # shellcheck disable=SC2329
  r_echec() {
    # Sans adresse de grappe déclarée, la jonction se fait côté grappe : non joint = alerte forte, pas une panne de l'installation.
    if [ -z "${INV_POSTE_GRAPPE:-}" ] && { [ "$1" = poste-pairs ] || [ "$1" = poste-disposition ]; }; then
      journal ALERTE "NON JOINT $1 : $2"
      return 0
    fi
    journal ERREUR "ECHEC $1 : $2"
    echecs=$((echecs + 1))
  }
  # shellcheck disable=SC2329
  r_ignore() { journal ALERTE "IGNORÉ $1 : $2"; }
  poste_sondes r_ok r_echec r_ignore
  [ "$echecs" = 0 ] || die 1 "vérification du nœud de poste : $echecs échec(s) (voir ci-dessus)"
}

# --- Désinstallation (garde les données et les secrets) ----------------------------------------------------------------------------------

poste_retirer_de_la_disposition() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "retirerait ce nœud de la disposition de la grappe (garage layout remove), Garage restant actif pendant le transfert des données"; return 0; fi
  poste_vivant || die "$E_PREREQUIS" "Garage doit être actif et joint à la grappe pour être retiré de la disposition (relancer $(chemin "$P_DEM"))"
  local id version
  id=$(poste_id)
  id=${id:0:16}
  [ -n "$(poste_role_dispose "$id")" ] || { journal INFO "ce nœud n'est pas dans la disposition : rien à retirer"; return 0; }
  [ "$(poste_en_attente)" = 0 ] || die 1 "des changements de disposition sont déjà en attente dans la grappe : ne pas les appliquer à son insu"
  version=$(poste_version_disposition)
  poste_garage layout remove "$id" >/dev/null 2>&1 || die 1 "garage layout remove refusé"
  poste_garage layout apply --version "$((version + 1))" >/dev/null 2>&1 || die 1 "la disposition n'a pas pu être appliquée"
  journal ALERTE "nœud retiré de la disposition (version $((version + 1))) : Garage recopie ses données sur les autres nœuds ; ATTENDRE la fin (garage status : file de resynchronisation vide) avant de débrancher le disque"
}

poste_desinstaller() { # utilise RETIRER_GRAPPE, PURGER, CONFIRMER
  [ "${PURGER:-0}" != 1 ] || [ "${CONFIRMER:-0}" = 1 ] || die "$E_USAGE" "--purger-donnees exige --confirmer-destruction (suppression irréversible des données du dossier) : rien n'a été fait"
  [ "${RETIRER_GRAPPE:-0}" != 1 ] || poste_retirer_de_la_disposition
  local mode dir
  mode=$(poste_mode_service)
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "arrêterait Garage proprement, désactiverait et retirerait l'unité, la configuration et les scripts ; GARDE les données du dossier, les métadonnées et les secrets"
    [ "${PURGER:-0}" != 1 ] || journal SIMULER "purgerait les données de Garage du dossier (irréversible)"
    return 0
  fi
  if [[ "$mode" == systemd-* ]] && poste_systemd_utilisable "$mode"; then
    poste_systemctl "$mode" disable --now "$P_UNITE" >/dev/null 2>&1 || true
  fi
  if poste_vivant; then sh "$(chemin "$P_ARR")" >/dev/null || journal ALERTE "arrêt de Garage incomplet"; fi
  for dir in "$(poste_unite_dir systemd-systeme)" "$(poste_unite_dir systemd-utilisateur)"; do rm -f "$dir/$P_UNITE"; done
  rm -f "$(chemin "$P_CONF")" "$(chemin "$P_DEM")" "$(chemin "$P_ARR")" "$(chemin "$P_EMPREINTE")" "$(chemin "$P_PID")"
  journal INFO "Garage arrêté, unité, configuration et scripts retirés ; données (dossier), métadonnées et secrets conservés"
  if [ "${PURGER:-0}" = 1 ]; then
    local d
    d=$(poste_donnees)
    case "$d" in */garage/data) ;; *) die 1 "chemin de données inattendu : $d (purge refusée)" ;; esac
    rm -rf "${d:?}" "$(chemin "$P_META")" "$(poste_marque)" "$(chemin "$P_DISQUE_ID")"
    journal ALERTE "données de Garage purgées du dossier ($d) : à ne faire qu'après le retrait du nœud de la disposition"
  fi
}

# Étapes communes aux trois systèmes (Linux, Windows dans WSL2, macOS dans Colima).
poste_role() { # nom-du-rôle
  local r=$1
  a_le_role "$r" || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle $r dans l'inventaire"
  [ -n "${INV_POSTE_DOSSIER:-}" ] || die "$E_INVENTAIRE" "bloc poste absent de l'inventaire pour $INV_MACHINE"
  etape "$r" prerequis poste_prerequis
  etape "$r" binaire poste_binaire
  etape "$r" secrets poste_secrets
  etape "$r" configuration poste_configuration
  etape "$r" scripts poste_scripts
  etape "$r" demarrage poste_demarrer
  etape "$r" jonction poste_rejoindre
  etape "$r" verification poste_verifier
}
