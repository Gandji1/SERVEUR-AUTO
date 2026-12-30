#!/usr/bin/env bash
# Poste macOS (rôle noeud-stockage-poste-macos, ADR-07, INV-06) : le Mac héberge Garage dans la machine virtuelle COLIMA (moteur Linux
# désigné par le MOA le 2026-12-30 : Colima, qui s'appuie sur Lima ; docs/adr/ADR-56-moteur-linux-macos.md, proposition à signer). Ce fichier est
# la partie qui s'exécute SUR LE MAC : contrôle de l'hôte, moteur lu à l'inventaire, démarrage de la machine virtuelle, passage de la
# fiche et du secret, LaunchAgent. Le rôle lui-même (même binaire Garage Linux, même version et même empreinte, mêmes refus, même
# jonction) est celui de lib/poste.sh, lancé DANS la machine virtuelle par installer-noeud-linux.sh. À sourcer.
# Ni Colima ni Lima ne sont installés ni téléchargés par ce script : il les cherche sur le Mac et refuse s'ils sont absents, en
# donnant la commande (brew install colima, voie indiquée par le projet Colima). Compatible bash 3.2 (celui de macOS).
# NON VÉRIFIÉ : sur un vrai Mac et avec un vrai Colima ; les essais (tests/infra/installation-poste-macos.test.ts) utilisent un faux
# `colima` qui exécute les commandes sur l'hôte de l'essai.
# shellcheck shell=bash
# shellcheck disable=SC2034,SC2153

MACOS_PROFIL=souverain
MACOS_LABEL=souverainnet.noeud-stockage-poste
MACOS_MOTEURS_RECONNUS="colima"

# Outils de macOS (BSD) : mêmes noms que ceux de la bibliothèque commune.
if ! command -v sha256sum >/dev/null 2>&1; then sha256sum() { shasum -a 256 "$@"; }; fi
mktemp() { if [ $# -eq 0 ]; then command mktemp -t souverain.XXXXXX; else command mktemp "$@"; fi; }

# Moteur lu à l'inventaire (machines[].macos.moteur) : absent ou non reconnu = REFUS net, code dédié, rien n'est changé.
macos_moteur_verifier() {
  case " $MACOS_MOTEURS_RECONNUS " in
    *" ${INV_MACOS_MOTEUR:-} "*) [ -n "${INV_MACOS_MOTEUR:-}" ] && return 0 ;;
  esac
  if [ -z "${INV_MACOS_MOTEUR:-}" ]; then
    die "$E_MOTEUR" "moteur à choisir par le MOA : machines[].macos.moteur est absent de l'inventaire pour $INV_MACHINE (valeur reconnue : $MACOS_MOTEURS_RECONNUS). Rien n'est installé"
  fi
  die "$E_MOTEUR" "moteur « $INV_MACOS_MOTEUR » non pris en charge : le MOA a désigné $MACOS_MOTEURS_RECONNUS (docs/adr/ADR-56-moteur-linux-macos.md) ; un autre moteur est un composant à décider par le MOA (ENG-01, ENG-11). Rien n'est installé"
}

macos_colima_present() { # refus avec la commande à lancer, sans rien installer
  local c
  for c in colima limactl; do
    command -v "$c" >/dev/null 2>&1 || die "$E_PREREQUIS" "$c est absent de ce Mac : le moteur désigné par le MOA est Colima (qui s'appuie sur Lima). Installer avec « brew install colima » (voie indiquée par le projet Colima ; ce script ne l'installe pas), puis relancer"
  done
}

macos_controler_hote() {
  [ "$(uname -s)" = Darwin ] || die "$E_PREREQUIS" "ce script s'exécute sur un Mac (système $(uname -s)) : environnement non pris en charge"
  local c
  for c in sha256sum awk od head df mktemp install du cmp; do
    command -v "$c" >/dev/null 2>&1 || die "$E_PREREQUIS" "commande absente : $c"
  done
  POSTE_SYSTEME=macos
  poste_controler_architecture >/dev/null
  poste_controler_dossier
  poste_controler_espace
}

macos_vm() { colima ssh --profile "$MACOS_PROFIL" -- "$@"; }
macos_vm_racine() { macos_vm sh -c 'printf %s "${SOUVERAIN_RACINE:-$HOME/.local/share/souverain}"'; }

macos_lancer_vm() { # démarre la machine virtuelle du profil avec les dossiers partagés nécessaires
  local args
  if colima status --profile "$MACOS_PROFIL" >/dev/null 2>&1; then
    journal INFO "machine virtuelle Colima « $MACOS_PROFIL » déjà démarrée"
  else
    args="--profile $MACOS_PROFIL --mount $MACOS_ARCHIVE:r --mount $INV_POSTE_DOSSIER:w"
    # shellcheck disable=SC2086
    [ -z "${INV_SOURCES_LOCALES:-}" ] || [ ! -d "$INV_SOURCES_LOCALES" ] || args="$args --mount $INV_SOURCES_LOCALES:r"
    # shellcheck disable=SC2086
    colima start $args || die 1 "colima start a échoué (profil $MACOS_PROFIL)"
    journal INFO "machine virtuelle Colima « $MACOS_PROFIL » démarrée (dossiers partagés : l'archive en lecture, $INV_POSTE_DOSSIER en écriture)"
  fi
  macos_vm test -w "$INV_POSTE_DOSSIER" || die "$E_PREFLIGHT" "le dossier $INV_POSTE_DOSSIER n'est pas partagé en écriture avec la machine virtuelle : un profil « $MACOS_PROFIL » existant a d'autres montages. « colima delete --profile $MACOS_PROFIL » le supprime (les données du dossier macOS ne sont pas touchées), puis relancer"
}

# Lance installer-noeud-linux.sh DANS la machine virtuelle (fiche passée par l'entrée standard, jamais en argument).
macos_role_vm() { # commande [arguments…] ; STDIN_VM = fichier envoyé (secret) ou vide
  local cmd=$1
  shift
  macos_vm sh -c 'cat > /tmp/souverain-fiche.env' <"$MACOS_FICHE" || die 1 "fiche non transmise à la machine virtuelle"
  if [ -n "${MACOS_SECRET:-}" ] && [ "$cmd" = poser ]; then
    macos_vm env SOUVERAIN_POSTE_PLATEFORME=macos bash "$MACOS_ARCHIVE/installer-noeud-linux.sh" "$cmd" /tmp/souverain-fiche.env --secret-rpc /dev/stdin "$@" <"$MACOS_SECRET"
  else
    macos_vm env SOUVERAIN_POSTE_PLATEFORME=macos bash "$MACOS_ARCHIVE/installer-noeud-linux.sh" "$cmd" /tmp/souverain-fiche.env "$@" </dev/null
  fi
}

macos_launchd_dir() { printf '%s' "${SOUVERAIN_POSTE_LAUNCHD_DIR:-${HOME:-/}/Library/LaunchAgents}"; }
macos_plist() { printf '%s/%s.plist' "$(macos_launchd_dir)" "$MACOS_LABEL"; }
macos_script_lancement() { printf '%s' "$(chemin /usr/local/bin/souverain-garage-colima)"; }

# LaunchAgent : relance la machine virtuelle puis Garage (au premier plan) à l'ouverture de session. Pas de service sans session.
macos_launchd() {
  local vm_racine s plist
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "écrirait le script de lancement $(macos_script_lancement) et le LaunchAgent $(macos_plist) (démarre Colima puis Garage à l'ouverture de session)"
    return 0
  fi
  vm_racine=$(macos_vm_racine)
  s=$(macos_script_lancement)
  mkdir -p "$(dirname "$s")" "$(macos_launchd_dir)"
  {
    printf '#!/bin/sh\n# Écrit par installer-noeud-macos.sh : démarre la machine virtuelle Colima puis Garage (au premier plan) ; launchd le relance en cas d échec.\n'
    printf 'colima status --profile %s >/dev/null 2>&1 || colima start --profile %s --mount %s:r --mount %s:w\n' "$MACOS_PROFIL" "$MACOS_PROFIL" "$MACOS_ARCHIVE" "$INV_POSTE_DOSSIER"
    printf 'exec colima ssh --profile %s -- sh %s/usr/local/bin/souverain-garage-demarrer --premier-plan\n' "$MACOS_PROFIL" "$vm_racine"
  } >"$s.nouveau"
  chmod 0755 "$s.nouveau"
  mv -f "$s.nouveau" "$s"
  plist=$(macos_plist)
  cat >"$plist.nouveau" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$MACOS_LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>$s</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>StandardErrorPath</key><string>$(chemin /var/log/souverain-installation/garage-colima.log)</string>
</dict>
</plist>
PLIST
  if [ -f "$plist" ] && cmp -s "$plist.nouveau" "$plist"; then rm -f "$plist.nouveau"; journal INFO "inchangé $plist"
  else mv -f "$plist.nouveau" "$plist"; journal INFO "écrit $plist (actif à la prochaine ouverture de session ; « launchctl bootstrap gui/\$(id -u) $plist » l'active tout de suite)"; fi
}

# Sonde propre au Mac : l'adresse du poste doit être joignable pour que la grappe puisse se connecter à Garage (redirection de port de Lima).
macos_sondes() { # ok echec ignore
  local ok=$1 echec=$2 ignore=$3
  if [ -f "$(macos_plist)" ] && [ -x "$(macos_script_lancement)" ]; then "$ok" poste-launchd "LaunchAgent présent ($(macos_plist))"; else "$echec" poste-launchd "LaunchAgent absent : Garage ne redémarrera pas à l'ouverture de session"; fi
  if command -v nc >/dev/null 2>&1; then
    if nc -z -w 3 "$INV_ADRESSE" "$INV_POSTE_PORT_RPC" >/dev/null 2>&1; then "$ok" poste-joignable "RPC joignable sur $INV_ADRESSE:$INV_POSTE_PORT_RPC"
    else "$echec" poste-joignable "RPC non joignable sur $INV_ADRESSE:$INV_POSTE_PORT_RPC : la grappe ne pourra pas se connecter au nœud (redirection de port de Lima vers l'adresse du Mac à régler : docs/exploitation/noeuds-stockage-appareils.md)"; fi
  else "$ignore" poste-joignable "nc absent : joignabilité non sondée"; fi
}

macos_desinstaller_hote() {
  local plist s
  plist=$(macos_plist)
  s=$(macos_script_lancement)
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "retirerait le LaunchAgent $plist et $s ; GARDE la machine virtuelle Colima, les données du dossier et les secrets"
    return 0
  fi
  if [ -f "$plist" ] && command -v launchctl >/dev/null 2>&1; then launchctl bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true; fi
  rm -f "$plist" "$s"
  journal INFO "LaunchAgent retiré ; machine virtuelle Colima « $MACOS_PROFIL » et données du dossier conservées (« colima stop --profile $MACOS_PROFIL » l'arrête ; « colima delete --profile $MACOS_PROFIL » la supprime sans toucher au dossier)"
}
