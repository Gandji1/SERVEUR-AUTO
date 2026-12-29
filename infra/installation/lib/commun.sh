#!/usr/bin/env bash
# Bibliothèque commune des installateurs (infra/installation). À sourcer, jamais à lancer.
# Garanties : idempotence (un fichier identique n'est pas réécrit, un service sain n'est pas redémarré), mode
# --simuler (affiche, ne change rien, sortie stable : pas d'heure, pas de hasard), journal, reprise après
# interruption (une étape n'est marquée faite qu'à sa fin), versions et sources figées (ENG-01), aucun secret
# écrit dans le dépôt ni affiché (ENG-10).
# shellcheck shell=bash
# shellcheck disable=SC2034

: "${INSTALL_DIR:?INSTALL_DIR doit désigner infra/installation}"
DEPOT=$(cd "$INSTALL_DIR/../.." && pwd)
# RACINE : préfixe de l'arborescence modifiée. Vide sur une vraie machine ; un dossier pour les essais (rien n'est
# alors démarré et aucun droit de super-utilisateur n'est requis).
RACINE=${SOUVERAIN_RACINE:-}
SIMULER=${SIMULER:-0}
FORCER=${FORCER:-0}
VERSIONS_LOCK=${SOUVERAIN_VERSIONS_LOCK:-$DEPOT/versions.lock}
ETAT=$RACINE/var/lib/souverain-installation
JOURNAL_FICHIER=$RACINE/var/log/souverain-installation/installation.log
SECRETS=$RACINE/etc/souverain/secrets
SECRETS_LOGIQUE=/etc/souverain/secrets
CHANGE=0
RUN_ID=${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-$$}

# Codes de sortie (stables, documentés dans docs/exploitation/installation.md).
E_USAGE=2
E_INVENTAIRE=3
E_VERSION=4
E_SOMME=5
E_PREFLIGHT=6
E_SOURCE=7
E_PREREQUIS=8

die() { # code message
  local code=$1
  shift
  printf 'ERREUR : %s\n' "$*" >&2
  if [ "$SIMULER" != 1 ] && [ -d "$(dirname "$JOURNAL_FICHIER")" ]; then
    printf '%s ERREUR %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >>"$JOURNAL_FICHIER" 2>/dev/null || true
  fi
  exit "$code"
}

chemin() { printf '%s%s' "$RACINE" "$1"; }

journal() { # niveau message…
  local niveau=$1
  shift
  # Sur l'erreur standard : la sortie standard reste réservée aux valeurs rendues par les fonctions.
  if [ "$SIMULER" = 1 ]; then
    printf '%s %s\n' "$niveau" "$*" >&2
    return 0
  fi
  local ligne
  ligne="$(date -u +%Y-%m-%dT%H:%M:%SZ) $niveau $*"
  printf '%s\n' "$ligne" >&2
  if [ -d "$(dirname "$JOURNAL_FICHIER")" ]; then printf '%s\n' "$ligne" >>"$JOURNAL_FICHIER"; fi
}

preparer_journal() {
  [ "$SIMULER" = 1 ] && return 0
  mkdir -p "$(dirname "$JOURNAL_FICHIER")" "$ETAT"
  chmod 0750 "$(dirname "$JOURNAL_FICHIER")" 2>/dev/null || true
  : >>"$JOURNAL_FICHIER"
  chmod 0640 "$JOURNAL_FICHIER" 2>/dev/null || true
}

# Un seul installateur à la fois sur une machine.
verrouiller() {
  [ "$SIMULER" = 1 ] && return 0
  command -v flock >/dev/null || die "$E_PREREQUIS" "flock absent (paquet util-linux)"
  exec 9>"$ETAT/verrou"
  flock -n 9 || die "$E_PREREQUIS" "un autre installateur tourne déjà sur cette machine ($ETAT/verrou)"
}

# --- Versions figées -------------------------------------------------------------------------------------------

lire_verrou() { # section clé : première valeur de la clé dans la section de versions.lock
  [ -r "$VERSIONS_LOCK" ] || die "$E_VERSION" "fichier de versions figées illisible : $VERSIONS_LOCK"
  awk -v s="[$1]" -v k="$2" '$0 == s { d = 1; next } /^\[/ { d = 0 } d && $1 == k && $2 == "=" { sub(/^[^=]*= */, ""); print; exit }' "$VERSIONS_LOCK"
}

version_figee() { # section → version exacte, ou refus (jamais « latest », jamais vide)
  local v
  v=$(lire_verrou "$1" version)
  [ -n "$v" ] || die "$E_VERSION" "version non figée : la section [$1] est absente de $VERSIONS_LOCK ou sans version"
  case "$v" in
    *latest* | *'*'* | *'?'*) die "$E_VERSION" "version non figée pour [$1] : « $v » (une version exacte est exigée)" ;;
  esac
  printf '%s' "$v"
}

HOTES_IMAGES_REFUSES=" docker.io index.docker.io registry-1.docker.io quay.io ghcr.io codeberg.org gcr.io "

hote_de_reference() { printf '%s' "${1%%/*}"; }

# image_figee section registre → registre/chemin@sha256:… ; le chemin est celui de l'image d'origine sans son hôte
# (le miroir du MOA reprend les chemins : docker.io/powerdns/pdns-auth-51 → <registre>/powerdns/pdns-auth-51).
image_figee() {
  local section=$1 registre=$2 image empreinte chemin_image
  image=$(lire_verrou "$section" image)
  empreinte=$(lire_verrou "$section" empreinte)
  [ -n "$image" ] || die "$E_VERSION" "image non figée : section [$section] sans image dans $VERSIONS_LOCK"
  [[ "$empreinte" =~ ^sha256:[0-9a-f]{64}$ ]] ||
    die "$E_VERSION" "image [$section] non figée par empreinte (sha256:64 hexadécimaux exigés) : « $empreinte »"
  case "$HOTES_IMAGES_REFUSES" in
    *" ${registre%%/*} "*) die "$E_SOURCE" "registre « $registre » non autorisé : passer par le miroir du MOA (ou mirror.gcr.io, public.ecr.aws)" ;;
  esac
  chemin_image=${image#*/}
  printf '%s/%s@%s' "$registre" "$chemin_image" "$empreinte"
}

# Image fournie par le MOA (passerelle, API, panneau) : dépôt + empreinte, jamais d'étiquette mobile.
reference_par_empreinte() { # dépôt empreinte
  [[ "$2" =~ ^sha256:[0-9a-f]{64}$ ]] || die "$E_VERSION" "image « $1 » non figée par empreinte : « $2 »"
  if [ "$2" = "sha256:0000000000000000000000000000000000000000000000000000000000000000" ]; then
    if [ "$SIMULER" = 1 ]; then
      journal ALERTE "empreinte d'exemple pour $1 : à remplacer par celle de l'image déposée et signée (chaîne T2-06)"
    else
      die "$E_VERSION" "empreinte d'exemple pour $1 : remplacer par l'empreinte de l'image déposée et signée dans le registre (chaîne T2-06)"
    fi
  fi
  case "$HOTES_IMAGES_REFUSES" in
    *" ${1%%/*} "*) die "$E_SOURCE" "registre « ${1%%/*} » non autorisé pour $1 : passer par le miroir du MOA" ;;
  esac
  printf '%s@%s' "$1" "$2"
}

# --- Sommes de contrôle et sources ------------------------------------------------------------------------------

somme_sha256() { sha256sum "$1" | cut -d' ' -f1; }

verifier_somme() { # fichier attendu(64 hex, avec ou sans « sha256: »)
  local attendu=${2#sha256:} reel
  [[ "$attendu" =~ ^[0-9a-f]{64}$ ]] || die "$E_SOMME" "somme de contrôle attendue invalide pour $(basename "$1") : « $2 »"
  reel=$(somme_sha256 "$1")
  [ "$reel" = "$attendu" ] || die "$E_SOMME" "somme de contrôle fausse pour $(basename "$1") : attendue $attendu, obtenue $reel (fichier refusé)"
}

# Hôtes de téléchargement admis : ceux des sources de versions.lock, plus le miroir de binaires déclaré par le MOA.
hotes_sources_admis() {
  { awk '$1 == "source" && $2 == "=" { print $3 }' "$VERSIONS_LOCK"; printf '%s\n' "${INV_SOURCES_BINAIRES:-}"; } |
    sed -n 's#^https://\([^/:]*\).*#\1#p' | sort -u
}

url_autorisee() { # url
  case "$1" in
    https://*) ;;
    *) die "$E_SOURCE" "source refusée (https exigé) : $1" ;;
  esac
  local h
  h=$(printf '%s' "$1" | sed -n 's#^https://\([^/:]*\).*#\1#p')
  hotes_sources_admis | grep -qx "$h" || die "$E_SOURCE" "source hors dépôts autorisés : $h (autorisés : $(hotes_sources_admis | paste -sd' ' -))"
}

# recuperer url fichier_local_basename destination : dossier local d'abord (machine sans Internet), sinon https.
recuperer() {
  local url=$1 nom=$2 dest=$3
  if [ -n "${INV_SOURCES_LOCALES:-}" ] && [ -f "$(chemin "$INV_SOURCES_LOCALES")/$nom" ]; then
    cp "$(chemin "$INV_SOURCES_LOCALES")/$nom" "$dest"
    return 0
  fi
  url_autorisee "$url"
  command -v curl >/dev/null || die "$E_PREREQUIS" "curl absent"
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL --retry 3 --max-time 600 -o "$dest" "$url"
}

# --- Écritures idempotentes -------------------------------------------------------------------------------------

sauvegarde_dossier() { printf '%s/sauvegardes/%s' "$ETAT" "$RUN_ID"; }

# ecrire_fichier /chemin/logique mode < contenu : n'écrit que si le contenu ou le mode diffère ; garde l'ancienne
# version pour le retour arrière (desinstaller.sh --revenir).
ecrire_fichier() {
  local logique=$1 mode=${2:-0644} dest tmp sd
  dest=$(chemin "$logique")
  tmp=$(mktemp)
  cat >"$tmp"
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "écrirait $logique (mode $mode)"
    rm -f "$tmp"
    return 0
  fi
  if [ -f "$dest" ] && cmp -s "$tmp" "$dest" && [ "$(stat -c %a "$dest")" = "${mode#0}" ]; then
    journal INFO "inchangé $logique"
    rm -f "$tmp"
    return 0
  fi
  mkdir -p "$(dirname "$dest")"
  sd=$(sauvegarde_dossier)
  mkdir -p "$sd"
  if [ -e "$dest" ]; then
    mkdir -p "$sd/fichiers$(dirname "$logique")"
    cp -p "$dest" "$sd/fichiers$logique"
    printf 'remplace %s\n' "$logique" >>"$sd/manifeste"
  else
    printf 'cree %s\n' "$logique" >>"$sd/manifeste"
  fi
  install -m "$mode" "$tmp" "$dest.nouveau"
  mv -f "$dest.nouveau" "$dest"
  rm -f "$tmp"
  CHANGE=1
  journal INFO "écrit $logique"
}

creer_dossier() { # /chemin mode
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "créerait le dossier $1 (mode ${2:-0755})"
    return 0
  fi
  mkdir -p "$(chemin "$1")"
  chmod "${2:-0755}" "$(chemin "$1")"
}

# Secret propre à la machine : tiré au hasard sur place, une seule fois, jamais affiché ni versionné.
secret_local() { # nom octets [hex] → chemin logique (hex : sûr à placer dans une URL)
  local nom=$1 n=${2:-32} forme=${3:-base64} f
  f=$SECRETS/$nom
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "générerait sur place le secret $nom (non affiché) s'il est absent"
  elif [ ! -s "$f" ]; then
    mkdir -p "$SECRETS"
    chmod 0700 "$SECRETS"
    if [ "$forme" = hex ]; then (umask 077 && head -c "$n" /dev/urandom | od -An -tx1 | tr -d ' \n' >"$f")
    else (umask 077 && head -c "$n" /dev/urandom | base64 -w0 >"$f"); fi
    journal INFO "secret $nom généré (non affiché)"
  fi
  printf '%s/%s' "$SECRETS_LOGIQUE" "$nom"
}

# Secret fourni par le MOA hors dépôt : jamais généré. Absent → refus (ou avertissement en simulation).
secret_fourni() { # nom explication → chemin logique
  local f=$SECRETS/$1
  if [ ! -s "$f" ]; then
    if [ "$SIMULER" = 1 ]; then
      journal ALERTE "fichier à fournir par le MOA dans $SECRETS_LOGIQUE : $1 ($2)"
    else
      die "$E_PREREQUIS" "fichier à fournir par le MOA, absent : $SECRETS_LOGIQUE/$1 ($2). Aucun secret n'est tiré du dépôt ni inventé."
    fi
  fi
  printf '%s/%s' "$SECRETS_LOGIQUE" "$1"
}

# --- Étapes avec reprise ----------------------------------------------------------------------------------------

ENTREE_HASH=${ENTREE_HASH:-aucune}

# etape rôle nom fonction : saute l'étape si elle a déjà abouti avec les mêmes entrées (inventaire, versions).
etape() {
  local role=$1 nom=$2 fn=$3 marque
  marque=$ETAT/etapes/$role/$nom
  if [ "$SIMULER" = 1 ]; then
    journal ETAPE "$role/$nom"
    "$fn"
    return 0
  fi
  if [ "$FORCER" != 1 ] && [ -f "$marque" ] && [ "$(cat "$marque")" = "$ENTREE_HASH" ]; then
    journal INFO "reprise : étape $role/$nom déjà faite"
    return 0
  fi
  journal ETAPE "$role/$nom"
  CHANGE=0
  "$fn"
  mkdir -p "$(dirname "$marque")"
  printf '%s\n' "$ENTREE_HASH" >"$marque"
}

# --- Services ---------------------------------------------------------------------------------------------------

systemd_actif() { [ -z "$RACINE" ] && [ -d /run/systemd/system ] && command -v systemctl >/dev/null; }

# service_converger unité : active et démarre ; redémarre seulement si un fichier a changé pendant l'étape.
service_converger() {
  local u=$1
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "activerait et démarrerait $u"
    return 0
  fi
  if ! systemd_actif; then
    journal ALERTE "$u écrit mais non démarré (pas de systemd actif sur cette arborescence)"
    return 0
  fi
  systemctl daemon-reload
  systemctl enable "$u" >/dev/null 2>&1
  if ! systemctl is-active --quiet "$u"; then
    systemctl start "$u"
    journal INFO "$u démarré"
  elif [ "$CHANGE" = 1 ]; then
    systemctl restart "$u"
    journal INFO "$u redémarré (configuration modifiée)"
  else
    journal INFO "$u déjà actif, inchangé"
  fi
}

# --- Paquets de la distribution, versions figées ----------------------------------------------------------------

# installer_paquets section… : « nom=version » depuis versions.lock ; saute ce qui est déjà à la bonne version.
installer_paquets() {
  local s v a_installer=()
  for s in "$@"; do
    v=$(version_figee "$s")
    if [ "$SIMULER" = 1 ]; then
      journal SIMULER "installerait le paquet $s=$v"
      continue
    fi
    if [ -n "$RACINE" ] && [ "${SOUVERAIN_APT:-0}" != 1 ]; then
      journal ALERTE "paquet $s=$v non installé (arborescence d'essai : SOUVERAIN_RACINE ne touche pas aux paquets de l'hôte)"
      continue
    fi
    if [ "$(dpkg-query -W -f='${Version}' "$s" 2>/dev/null || true)" = "$v" ]; then
      journal INFO "paquet $s=$v déjà installé"
    else
      a_installer+=("$s=$v")
    fi
  done
  if [ "${#a_installer[@]}" -gt 0 ]; then
    journal INFO "apt : mise à jour de l'index puis installation de ${a_installer[*]}"
    DEBIAN_FRONTEND=noninteractive apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${a_installer[@]}"
  fi
}

# Moteur de conteneurs : déjà présent sur la machine (décision B7 : aucun moteur n'est figé dans versions.lock).
moteur_conteneurs() {
  local m
  if [ -n "${SOUVERAIN_MOTEUR:-}" ]; then
    printf '%s' "$SOUVERAIN_MOTEUR"
    return 0
  fi
  for m in podman docker; do
    if command -v "$m" >/dev/null 2>&1; then
      command -v "$m"
      return 0
    fi
  done
  if [ "$SIMULER" = 1 ]; then
    printf '/usr/bin/podman'
    return 0
  fi
  die "$E_PREREQUIS" "moteur de conteneurs absent (podman ou docker) : aucun n'est figé dans versions.lock (décision B7 du MOA). Installer le moteur retenu, puis relancer."
}

# --- Grappe (rôles qui s'exécutent depuis un serveur de contrôle) -------------------------------------------------

# kubectl du binaire k3s ; SOUVERAIN_KUBECTL désigne un autre exécutable (essais : kubectl d'une grappe d'essai).
kc() {
  if [ -n "${SOUVERAIN_KUBECTL:-}" ]; then "$SOUVERAIN_KUBECTL" "$@"; else "$(chemin /usr/local/bin/k3s)" kubectl "$@"; fi
}

# --- Inventaire -------------------------------------------------------------------------------------------------

charger_inventaire() { # fichier machine
  local sortie
  sortie=$(python3 -I "$INSTALL_DIR/lib/inventaire.py" exporter "$1" "$INSTALL_DIR/inventaire.schema.json" "$2") || exit "$E_INVENTAIRE"
  eval "$sortie"
}

a_le_role() { case " $INV_ROLES " in *" $1 "*) return 0 ;; *) return 1 ;; esac }

# tirer_image moteur référence : l'image (toujours par empreinte) est tirée une seule fois depuis le miroir du MOA.
tirer_image() {
  local moteur=$1 ref=$2
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "tirerait l'image $ref depuis le registre du MOA"
    return 0
  fi
  if [ -n "$RACINE" ]; then
    journal ALERTE "image $ref non tirée (arborescence d'essai)"
    return 0
  fi
  if "$moteur" image inspect "$ref" >/dev/null 2>&1; then
    journal INFO "image $ref déjà présente"
  else
    "$moteur" pull "$ref" >/dev/null
    journal INFO "image $ref tirée"
  fi
}
