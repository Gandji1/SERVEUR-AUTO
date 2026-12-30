#!/usr/bin/env bash
# Point d'entrée macOS de l'archive d'ADMINISTRATION de SouverainNet : installe sur un Mac un NŒUD DE STOCKAGE qui rejoint la grappe
# d'objets Garage existante (rôle noeud-stockage-poste-macos, ADR-07, INV-06). Garage tourne dans la machine virtuelle COLIMA (moteur
# Linux désigné par le MOA : machines[].macos.moteur: colima ; toute autre valeur, ou l'absence de valeur, est REFUSÉE, code 9), avec le
# MÊME binaire Linux que les autres nœuds (même version, même empreinte) ; données dans le dossier macOS déclaré, partagé avec la machine
# virtuelle. Ni Colima ni Lima ne sont installés ici : « brew install colima » (voie indiquée par le projet Colima) est à lancer par le MOA.
#
#   ./installer-noeud-macos.sh controler fiche-mac-1.env     contrôle le Mac (moteur, architecture, dossier, espace, Colima) sans rien changer
#   ./installer-noeud-macos.sh simuler   fiche-mac-1.env     affiche ce qui serait fait, ne change rien, sans réseau
#   ./installer-noeud-macos.sh poser     fiche-mac-1.env [--secret-rpc fichier]   démarre Colima, installe, rejoint la grappe, pose le LaunchAgent
#   ./installer-noeud-macos.sh verifier  fiche-mac-1.env     sondes après installation (OK / ECHEC / IGNORÉ)
#   ./installer-noeud-macos.sh desinstaller fiche-mac-1.env [--retirer-de-la-grappe] [--purger-donnees --confirmer-destruction]
#   ./installer-noeud-macos.sh fiche inventaire.yaml --machine mac-1 > fiche-mac-1.env     (poste d'administration, avec python3)
#
# Codes de sortie : 0 ok · 2 usage · 3 fiche invalide · 4 version non figée · 5 somme fausse · 6 Mac refusé · 7 source refusée ·
#                   8 prérequis manquant (Colima, Lima, secret) · 9 moteur macOS absent ou non reconnu : à choisir par le MOA.
# Voir docs/exploitation/noeuds-stockage-appareils.md. NON VÉRIFIÉ sur un vrai Mac (aucun ici).
set -euo pipefail
export LC_ALL=C
ICI=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
if [ -d "$ICI/infra/installation" ]; then IN=$ICI/infra/installation; else IN=$(cd "$ICI/../installation" && pwd); fi
usage() { sed -n '2,17p' "${BASH_SOURCE[0]}" >&2; exit 2; }

[ $# -ge 1 ] || usage
cmd=$1
shift
case "$cmd" in
  aide | -h | --help) usage ;;
  fiche) exec bash "$ICI/installer-noeud-linux.sh" fiche "$@" ;;
esac
entree=${1:-}
[ -n "$entree" ] && [ -r "$entree" ] || { echo "fiche illisible ou absente : « $entree »" >&2; usage; }
shift
simuler=0 forcer=0 retirer=0 purger=0 confirmer=0 secret=""
while [ $# -gt 0 ]; do
  case "$1" in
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

[ -n "${SOUVERAIN_RACINE:-}" ] || export SOUVERAIN_RACINE=${HOME:?HOME absent}/.souverain
mkdir -p "$SOUVERAIN_RACINE"
export INSTALL_DIR=$IN
export SIMULER=$simuler FORCER=$forcer RETIRER_GRAPPE=$retirer PURGER=$purger CONFIRMER=$confirmer
# shellcheck source=../installation/lib/poste-macos.sh
. "$IN/lib/poste-macos.sh"
# shellcheck source=../installation/lib/commun.sh
. "$IN/lib/commun.sh"
# shellcheck source=../installation/lib/complements.sh
. "$IN/lib/complements.sh"
# shellcheck source=../installation/lib/poste-fiche.sh
. "$IN/lib/poste-fiche.sh"

case "$entree" in
  *.env | *.fiche) ;;
  *) echo "fournir la FICHE du Mac (« ./installer-noeud-macos.sh fiche inventaire.yaml --machine mac-1 » sur le poste d'administration)" >&2; exit 2 ;;
esac
poste_fiche_charger "$entree"
POSTE_SYSTEME=macos
export POSTE_SYSTEME
# 1. Le moteur d'abord : absent ou non reconnu = refus net, avant toute autre vérification (code 9).
macos_moteur_verifier
a_le_role noeud-stockage-poste-macos || die "$E_INVENTAIRE" "la machine $INV_MACHINE n'a pas le rôle noeud-stockage-poste-macos (rôles : ${INV_ROLES:-aucun})"
poste_fiche_valider
if [ -n "${INV_SOURCES_BINAIRES:-}" ]; then url_autorisee "$INV_SOURCES_BINAIRES"; fi
MACOS_ARCHIVE=$ICI
MACOS_FICHE=$entree
MACOS_SECRET=$secret
[ -z "$secret" ] || [ -r "$secret" ] || die "$E_PREREQUIS" "fichier du secret RPC illisible : $secret"

case "$cmd" in
  controler)
    SIMULER=0
    macos_controler_hote
    macos_colima_present
    arch=$(poste_arch)
    if (poste_binaire_verrou "$arch" >/dev/null) 2>/dev/null; then echo "BINAIRE : Garage $arch figé dans versions.lock"
    else echo "BINAIRE : version à figer par le MOA (aucune somme $arch dans versions.lock) : « poser » refusera"; fi
    echo "VERDICT : PRÊT (Mac accepté pour $INV_MACHINE, moteur $INV_MACOS_MOTEUR ; rien n'a été modifié sauf un fichier d'essai effacé dans le dossier de données)"
    ;;
  simuler | poser)
    controler_section garage >/dev/null
    controler_section garage-poste # refus net « version à figer par le MOA » avant toute chose
    ENTREE_HASH=$(cat "$entree" "$VERSIONS_LOCK" | sha256sum | cut -d' ' -f1)
    export ENTREE_HASH
    if [ "$SIMULER" = 1 ]; then
      journal SIMULER "mode simulation : rien n'est modifié, aucun réseau n'est utilisé"
      journal INFO "Mac $INV_MACHINE · rôle noeud-stockage-poste-macos · moteur $INV_MACOS_MOTEUR · région $INV_REGION"
      for c in colima limactl; do command -v "$c" >/dev/null 2>&1 || journal ALERTE "$c absent de ce Mac : « poser » refusera ; commande à lancer : brew install colima (non exécutée)"; done
      journal SIMULER "contrôlerait : macOS, architecture arm64 ou x86_64, dossier $INV_POSTE_DOSSIER présent et inscriptible, espace libre ≥ capacité déclarée ($INV_POSTE_CAPACITE)"
      journal SIMULER "démarrerait la machine virtuelle Colima « $MACOS_PROFIL » (dossiers partagés : l'archive en lecture, $INV_POSTE_DOSSIER en écriture), y lancerait installer-noeud-linux.sh poser (même rôle, même binaire figé), puis poserait le LaunchAgent"
      SIMULER=1 macos_launchd
    else
      preparer_journal
      macos_controler_hote
      macos_colima_present
      journal INFO "installation $RUN_ID : Mac $INV_MACHINE · moteur $INV_MACOS_MOTEUR"
      macos_lancer_vm
      fargs=()
      [ "$forcer" = 0 ] || fargs+=(--forcer)
      macos_role_vm poser ${fargs[@]+"${fargs[@]}"}
      macos_launchd
      printf '%s\n' "$RUN_ID" >"$ETAT/derniere-installation"
    fi
    journal INFO "terminé. Étape suivante : ./installer-noeud-macos.sh verifier $entree"
    ;;
  verifier)
    macos_colima_present
    NB_ECHECS=0
    ok() { printf 'OK      %s : %s\n' "$1" "$2"; }
    echec() { printf 'ECHEC   %s : %s\n' "$1" "$2"; NB_ECHECS=$((NB_ECHECS + 1)); }
    ignore() { printf 'IGNORÉ  %s : %s\n' "$1" "$2"; }
    if macos_role_vm verifier; then ok poste-vm "sondes du rôle réussies dans la machine virtuelle"; else echec poste-vm "sondes du rôle en échec dans la machine virtuelle (voir ci-dessus)"; fi
    macos_sondes ok echec ignore
    if [ "$NB_ECHECS" -gt 0 ]; then printf 'VERDICT : ÉCHEC (%d échec(s))\n' "$NB_ECHECS"; exit 1; fi
    printf 'VERDICT : CONFORME (une sonde ignorée n'"'"'est pas une preuve)\n'
    ;;
  desinstaller)
    if [ "$SIMULER" != 1 ]; then macos_colima_present; preparer_journal; fi
    args=()
    [ "$retirer" = 0 ] || args+=(--retirer-de-la-grappe)
    [ "$purger" = 0 ] || args+=(--purger-donnees)
    [ "$confirmer" = 0 ] || args+=(--confirmer-destruction)
    [ "$purger" != 1 ] || [ "$confirmer" = 1 ] || die "$E_USAGE" "--purger-donnees exige --confirmer-destruction (suppression irréversible des données du dossier) : rien n'a été fait"
    if [ "$SIMULER" = 1 ]; then
      journal SIMULER "lancerait « installer-noeud-linux.sh desinstaller » dans la machine virtuelle (GARDE les données du dossier et les secrets)"
    else
      macos_role_vm desinstaller ${args[@]+"${args[@]}"}
    fi
    macos_desinstaller_hote
    ;;
  *) echo "commande inconnue : $cmd" >&2; usage ;;
esac
