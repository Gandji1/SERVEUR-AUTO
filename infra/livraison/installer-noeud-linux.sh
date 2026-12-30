#!/usr/bin/env bash
# Point d'entrée LINUX de l'archive d'ADMINISTRATION de SouverainNet : installe sur un poste Linux (amd64 ou arm64) un NŒUD DE STOCKAGE
# qui rejoint la grappe d'objets Garage existante (rôle noeud-stockage-poste-linux, ADR-07, INV-06). Un seul fichier à exécuter.
# Sans super-utilisateur : service systemd utilisateur (loginctl enable-linger) ; avec : unité système. Aucune autre installation ici.
# Ce même fichier est lancé DANS WSL2 par installer-noeud-windows.ps1 et DANS Colima par installer-noeud-macos.sh.
#
#   ./installer-noeud-linux.sh controler fiche-pc-1.env     contrôle le poste (architecture, dossier, espace) sans rien changer
#   ./installer-noeud-linux.sh simuler   fiche-pc-1.env     affiche ce qui serait fait, ne change rien, sans réseau
#   ./installer-noeud-linux.sh poser     fiche-pc-1.env [--secret-rpc fichier]   installe, démarre et rejoint la grappe (idempotent, reprenable)
#   ./installer-noeud-linux.sh verifier  fiche-pc-1.env     sondes après installation (OK / ECHEC / IGNORÉ)
#   ./installer-noeud-linux.sh desinstaller fiche-pc-1.env [--retirer-de-la-grappe] [--purger-donnees --confirmer-destruction]
#   ./installer-noeud-linux.sh fiche inventaire.yaml --machine pc-1 > fiche-pc-1.env     (poste d'administration, avec python3)
#   ./installer-noeud-linux.sh somme                          contrôle les sommes de l'archive
#
# Le fichier d'entrée est la FICHE du poste (python3 n'est pas exigé) ; avec python3 et PyYAML, l'inventaire complet et --machine
# conviennent aussi. Secret à déposer par le MOA avant « poser » : <racine>/etc/souverain/secrets/garage-rpc (le secret RPC de la grappe),
# ou --secret-rpc <fichier> (copié en mode 0600). Racine : / pour le super-utilisateur, sinon $HOME/.local/share/souverain.
# Voir docs/exploitation/noeuds-stockage-appareils.md.
# Codes de sortie : 0 ok · 2 usage · 3 inventaire ou fiche invalide · 4 version non figée · 5 somme fausse · 6 poste refusé · 7 source refusée · 8 prérequis manquant.
set -euo pipefail
export LC_ALL=C
ICI=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
if [ -d "$ICI/infra/installation" ]; then IN=$ICI/infra/installation; else IN=$(cd "$ICI/../installation" && pwd); fi
usage() { sed -n '2,16p' "${BASH_SOURCE[0]}" >&2; exit 2; }

[ $# -ge 1 ] || usage
cmd=$1
shift
case "$cmd" in
  aide | -h | --help) usage ;;
  somme)
    if [ -x "$ICI/installer" ]; then exec "$ICI/installer" somme; fi
    echo "SOMME NON VÉRIFIÉE : ce fichier est lancé hors de l'archive (aucun SHA256SUMS à côté)" >&2
    exit 0 ;;
esac

entree=${1:-}
[ -n "$entree" ] && [ -r "$entree" ] || { echo "fiche ou inventaire illisible ou absent : « $entree »" >&2; usage; }
shift
machine="" simuler=0 forcer=0 retirer=0 purger=0 confirmer=0 secret=""
while [ $# -gt 0 ]; do
  case "$1" in
    --machine) machine=${2:?--machine exige un nom}; shift 2 ;;
    --simuler) simuler=1; shift ;;
    --forcer) forcer=1; shift ;;
    --retirer-de-la-grappe) retirer=1; shift ;;
    --purger-donnees) purger=1; shift ;;
    --confirmer-destruction) confirmer=1; shift ;;
    --secret-rpc) secret=${2:?--secret-rpc exige un fichier}; shift 2 ;;
    *) echo "argument inconnu : $1" >&2; usage ;;
  esac
done
[ "$cmd" != simuler ] || simuler=1

if [ "$cmd" = fiche ]; then
  command -v python3 >/dev/null || { echo "python3 absent : « fiche » se lance sur le poste d'administration" >&2; exit 8; }
  [ -n "$machine" ] || { echo "--machine exigé" >&2; exit 2; }
  python3 -I "$IN/lib/inventaire.py" exporter "$entree" "$IN/inventaire.schema.json" "$machine" |
    grep -E '^INV_(MACHINE|ADRESSE|INTERFACE|ROLES|DOMAINE|REGION|SOURCES_[A-Z]+|POSTE_[A-Z0-9_]+|WINDOWS_[A-Z0-9_]+|MACOS_[A-Z0-9_]+|ANDROID_NOEUDS|PORTEURS_OBJETS|OBJETS_REPLIQUES)='
  exit 0
fi

# Arborescence du poste : la racine du système pour le super-utilisateur, sinon un dossier de l'utilisateur (aucun /etc ni /var accessible).
if [ -z "${SOUVERAIN_RACINE:-}" ] && [ "$(id -u)" != 0 ]; then
  [ -n "${HOME:-}" ] || { echo "HOME absent : racine utilisateur introuvable" >&2; exit 8; }
  export SOUVERAIN_RACINE=$HOME/.local/share/souverain
  mkdir -p "$SOUVERAIN_RACINE"
fi
export INSTALL_DIR=$IN
export SIMULER=$simuler FORCER=$forcer RETIRER_GRAPPE=$retirer PURGER=$purger CONFIRMER=$confirmer
# shellcheck source=../installation/lib/commun.sh
. "$IN/lib/commun.sh"
# shellcheck source=../installation/lib/complements.sh
. "$IN/lib/complements.sh"
# shellcheck source=../installation/lib/poste-fiche.sh
. "$IN/lib/poste-fiche.sh"
for r in linux windows macos; do
  # shellcheck source=/dev/null
  . "$IN/roles/noeud-stockage-poste-$r.sh"
done

verrouiller() {
  [ "$SIMULER" = 1 ] && return 0
  mkdir -p "$ETAT"
  if ! mkdir "$ETAT/verrou.d" 2>/dev/null; then
    if [ -f "$ETAT/verrou.d/pid" ] && kill -0 "$(cat "$ETAT/verrou.d/pid")" 2>/dev/null; then die "$E_PREREQUIS" "un autre installateur tourne déjà sur ce poste ($ETAT/verrou.d)"; fi
    rm -rf "${ETAT:?}/verrou.d"
    mkdir "$ETAT/verrou.d"
  fi
  echo $$ >"$ETAT/verrou.d/pid"
  trap 'rm -rf "${ETAT:?}/verrou.d"' EXIT
}

# Fiche (sans python3) ou inventaire complet.
poste_est_fiche() { case "$1" in *.env | *.fiche) return 0 ;; *) return 1 ;; esac; }
if poste_est_fiche "$entree"; then
  poste_fiche_charger "$entree"
  case "${INV_ROLES:-}" in noeud-stockage-poste-linux) POSTE_SYSTEME=linux ;; noeud-stockage-poste-windows) POSTE_SYSTEME=windows ;; noeud-stockage-poste-macos) POSTE_SYSTEME=macos ;; *) POSTE_SYSTEME=linux ;; esac
  poste_fiche_valider
else
  command -v python3 >/dev/null || die "$E_PREREQUIS" "python3 absent : fournir la FICHE du poste (« ./installer-noeud-linux.sh fiche inventaire.yaml --machine nom » sur le poste d'administration)"
  [ -n "$machine" ] || die "$E_USAGE" "--machine exigé avec un inventaire complet"
  charger_inventaire "$entree" "$machine"
fi
[ -z "$machine" ] || [ "$machine" = "$INV_MACHINE" ] || die "$E_USAGE" "la fiche est celle de $INV_MACHINE, pas de $machine"
# Le rôle attendu dépend de l'environnement : Linux, ou Windows / macOS lorsque le script PowerShell ou macOS l'a lancé dans WSL2 / Colima.
case "${SOUVERAIN_POSTE_PLATEFORME:-}" in
  "") role=noeud-stockage-poste-linux ;;
  windows) role=noeud-stockage-poste-windows ;;
  macos) role=noeud-stockage-poste-macos ;;
  *) die "$E_USAGE" "SOUVERAIN_POSTE_PLATEFORME « ${SOUVERAIN_POSTE_PLATEFORME} » inconnu (windows, macos)" ;;
esac
a_le_role "$role" || die "$E_INVENTAIRE" "la machine $INV_MACHINE n'a pas le rôle $role (rôles : ${INV_ROLES:-aucun}) : utiliser l'installateur de son système"
case "$role" in noeud-stockage-poste-windows) POSTE_SYSTEME=windows ;; noeud-stockage-poste-macos) POSTE_SYSTEME=macos ;; *) POSTE_SYSTEME=linux ;; esac
export POSTE_SYSTEME
if [ -n "${INV_SOURCES_BINAIRES:-}" ]; then url_autorisee "$INV_SOURCES_BINAIRES"; fi

case "$cmd" in
  controler)
    SIMULER=0
    poste_controler_environnement
    arch=$(poste_controler_architecture)
    poste_controler_dossier
    poste_controler_espace
    if (poste_binaire_verrou "$arch" >/dev/null) 2>/dev/null; then echo "BINAIRE : Garage $arch figé dans versions.lock"
    else echo "BINAIRE : version à figer par le MOA (aucune somme $arch dans versions.lock) : « poser » refusera"; fi
    echo "VERDICT : PRÊT (poste accepté pour $INV_MACHINE ; rien n'a été modifié sauf un fichier d'essai effacé dans le dossier de données)"
    ;;
  simuler | poser)
    controler_section garage >/dev/null
    controler_section garage-poste # refus net « version à figer par le MOA » avant toute chose
    ENTREE_HASH=$(cat "$entree" "$VERSIONS_LOCK" | sha256sum | cut -d' ' -f1)
    export ENTREE_HASH
    if [ "$SIMULER" = 1 ]; then
      journal SIMULER "mode simulation : rien n'est modifié, aucun réseau n'est utilisé"
      journal INFO "poste $INV_MACHINE · rôle $role · région $INV_REGION"
    else
      preparer_journal
      verrouiller
      if [ -n "$secret" ]; then
        [ -r "$secret" ] || die "$E_PREREQUIS" "fichier du secret RPC illisible : $secret"
        mkdir -p "$SECRETS"
        chmod 0700 "$SECRETS"
        (umask 077 && tr -d '\r\n' <"$secret" >"$SECRETS/garage-rpc.nouveau")
        mv -f "$SECRETS/garage-rpc.nouveau" "$SECRETS/garage-rpc"
        journal INFO "secret RPC de la grappe déposé (non affiché)"
      fi
      journal INFO "installation $RUN_ID : poste $INV_MACHINE · rôle $role (entrée $ENTREE_HASH)"
    fi
    journal INFO "== rôle $role =="
    "role_${role//-/_}"
    if [ "$SIMULER" != 1 ]; then
      mkdir -p "$ETAT/roles"
      printf '%s %s\n' "$RUN_ID" "$ENTREE_HASH" >"$ETAT/roles/$role"
      printf '%s\n' "$RUN_ID" >"$ETAT/derniere-installation"
    fi
    journal INFO "terminé. Étape suivante : ./installer-noeud-linux.sh verifier $entree"
    ;;
  verifier)
    NB_ECHECS=0
    ok() { printf 'OK      %s : %s\n' "$1" "$2"; }
    echec() { printf 'ECHEC   %s : %s\n' "$1" "$2"; NB_ECHECS=$((NB_ECHECS + 1)); }
    ignore() { printf 'IGNORÉ  %s : %s\n' "$1" "$2"; }
    poste_sondes ok echec ignore
    if [ "$NB_ECHECS" -gt 0 ]; then printf 'VERDICT : ÉCHEC (%d échec(s))\n' "$NB_ECHECS"; exit 1; fi
    printf 'VERDICT : CONFORME (une sonde ignorée n'"'"'est pas une preuve)\n'
    ;;
  desinstaller)
    [ "$SIMULER" = 1 ] || { preparer_journal; verrouiller; }
    poste_desinstaller
    [ "$SIMULER" = 1 ] || rm -rf "${ETAT:?}/etapes/$role" "${ETAT:?}/roles/$role"
    ;;
  *) echo "commande inconnue : $cmd" >&2; usage ;;
esac
