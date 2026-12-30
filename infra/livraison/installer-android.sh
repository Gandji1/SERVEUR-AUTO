#!/usr/bin/env bash
# Point d'entrée ANDROID de l'archive d'ADMINISTRATION de SouverainNet : installe sur un Android (carte mémoire) un NŒUD DE STOCKAGE
# qui rejoint la grappe d'objets Garage existante (rôle noeud-stockage-android, ADR-07, INV-06). Un seul fichier à exécuter.
# S'exécute DEPUIS TERMUX (décision du MOA), SANS accès super-utilisateur. Aucune autre installation n'est possible ici : seul ce rôle.
#
#   ./installer-android.sh controler fiche-tel-1.env     contrôle l'appareil (architecture, carte, espace) sans rien changer
#   ./installer-android.sh simuler   fiche-tel-1.env     affiche ce qui serait fait, ne change rien, sans réseau
#   ./installer-android.sh poser     fiche-tel-1.env     installe, démarre et rejoint la grappe (idempotent, reprenable)
#   ./installer-android.sh verifier  fiche-tel-1.env     sondes après installation (OK / ECHEC / IGNORÉ)
#   ./installer-android.sh desinstaller fiche-tel-1.env [--retirer-de-la-grappe] [--purger-donnees --confirmer-destruction]
#   ./installer-android.sh fiche inventaire.yaml --machine tel-1 > fiche-tel-1.env     (poste d'administration, avec python3)
#   ./installer-android.sh somme                          contrôle les sommes de l'archive
#
# Le fichier d'entrée est la FICHE de l'appareil (python3 est absent de Termux de base) : produite par « fiche » sur le poste
# d'administration, ou, si python3 et PyYAML sont présents sur l'appareil, l'inventaire complet avec --machine. Secret à déposer par le
# MOA avant « poser » : $PREFIX/etc/souverain/secrets/garage-rpc (le secret RPC de la grappe). Voir docs/exploitation/noeud-stockage-android.md.
# Codes de sortie : 0 ok · 2 usage · 3 inventaire ou fiche invalide · 4 version non figée · 5 somme fausse · 6 appareil refusé · 7 source refusée · 8 prérequis manquant.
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
machine="" simuler=0 forcer=0 retirer=0 purger=0 confirmer=0
while [ $# -gt 0 ]; do
  case "$1" in
    --machine) machine=${2:?--machine exige un nom}; shift 2 ;;
    --simuler) simuler=1; shift ;;
    --forcer) forcer=1; shift ;;
    --retirer-de-la-grappe) retirer=1; shift ;;
    --purger-donnees) purger=1; shift ;;
    --confirmer-destruction) confirmer=1; shift ;;
    *) echo "argument inconnu : $1" >&2; usage ;;
  esac
done
[ "$cmd" != simuler ] || simuler=1

if [ "$cmd" = fiche ]; then
  command -v python3 >/dev/null || { echo "python3 absent : « fiche » se lance sur le poste d'administration" >&2; exit 8; }
  [ -n "$machine" ] || { echo "--machine exigé" >&2; exit 2; }
  python3 -I "$IN/lib/inventaire.py" exporter "$entree" "$IN/inventaire.schema.json" "$machine" |
    grep -E '^INV_(MACHINE|ADRESSE|INTERFACE|ROLES|DOMAINE|REGION|SOURCES_[A-Z]+|ANDROID_[A-Z0-9_]+|PORTEURS_OBJETS|OBJETS_REPLIQUES)='
  exit 0
fi

# Arborescence de l'appareil : $PREFIX de Termux (aucun /etc ni /var accessible sans accès super-utilisateur).
if [ -z "${SOUVERAIN_RACINE:-}" ]; then
  [ -n "${PREFIX:-}" ] || { echo "PREFIX absent : ce fichier s'exécute dans Termux" >&2; exit 8; }
  export SOUVERAIN_RACINE=$PREFIX
fi
export INSTALL_DIR=$IN
export SIMULER=$simuler FORCER=$forcer RETIRER_GRAPPE=$retirer PURGER=$purger CONFIRMER=$confirmer
# shellcheck source=../installation/lib/commun.sh
. "$IN/lib/commun.sh"
# shellcheck source=../installation/lib/complements.sh
. "$IN/lib/complements.sh"
# shellcheck source=../installation/lib/android.sh
. "$IN/lib/android.sh"
# shellcheck source=../installation/lib/android-fiche.sh
. "$IN/lib/android-fiche.sh"
# shellcheck source=../installation/roles/noeud-stockage-android.sh
. "$IN/roles/noeud-stockage-android.sh"

# Un seul installateur à la fois : verrou par dossier (flock n'est pas garanti dans Termux).
verrouiller() {
  [ "$SIMULER" = 1 ] && return 0
  mkdir -p "$ETAT"
  if ! mkdir "$ETAT/verrou.d" 2>/dev/null; then
    if [ -f "$ETAT/verrou.d/pid" ] && kill -0 "$(cat "$ETAT/verrou.d/pid")" 2>/dev/null; then die "$E_PREREQUIS" "un autre installateur tourne déjà sur cet appareil ($ETAT/verrou.d)"; fi
    rm -rf "${ETAT:?}/verrou.d"
    mkdir "$ETAT/verrou.d"
  fi
  echo $$ >"$ETAT/verrou.d/pid"
  trap 'rm -rf "${ETAT:?}/verrou.d"' EXIT
}

case "$entree" in
  *.env | *.fiche)
    android_fiche_charger "$entree"
    android_fiche_valider
    ;;
  *)
    command -v python3 >/dev/null || die "$E_PREREQUIS" "python3 absent : fournir la FICHE de l'appareil (« ./installer-android.sh fiche inventaire.yaml --machine nom » sur le poste d'administration)"
    [ -n "$machine" ] || die "$E_USAGE" "--machine exigé avec un inventaire complet"
    charger_inventaire "$entree" "$machine"
    ;;
esac
[ -z "$machine" ] || [ "$machine" = "$INV_MACHINE" ] || die "$E_USAGE" "la fiche est celle de $INV_MACHINE, pas de $machine"
a_le_role noeud-stockage-android || die "$E_INVENTAIRE" "la machine $INV_MACHINE n'a pas le rôle noeud-stockage-android"
if [ -n "${INV_SOURCES_BINAIRES:-}" ]; then url_autorisee "$INV_SOURCES_BINAIRES"; fi

case "$cmd" in
  controler)
    SIMULER=0
    android_controler_environnement
    android_controler_architecture
    android_controler_carte
    android_controler_espace
    echo "VERDICT : PRÊT (appareil accepté pour $INV_MACHINE ; rien n'a été modifié sauf un fichier d'essai effacé sur la carte)"
    ;;
  simuler | poser)
    controler_section garage-android >/dev/null # refus net « version à figer par le MOA » avant toute chose
    ENTREE_HASH=$(cat "$entree" "$VERSIONS_LOCK" | sha256sum | cut -d' ' -f1)
    export ENTREE_HASH
    if [ "$SIMULER" = 1 ]; then
      journal SIMULER "mode simulation : rien n'est modifié, aucun réseau n'est utilisé"
      journal INFO "appareil $INV_MACHINE · rôle noeud-stockage-android · région $INV_REGION"
    else
      preparer_journal
      verrouiller
      journal INFO "installation $RUN_ID : appareil $INV_MACHINE · rôle noeud-stockage-android (entrée $ENTREE_HASH)"
    fi
    journal INFO "== rôle noeud-stockage-android =="
    role_noeud_stockage_android
    if [ "$SIMULER" != 1 ]; then
      mkdir -p "$ETAT/roles"
      printf '%s %s\n' "$RUN_ID" "$ENTREE_HASH" >"$ETAT/roles/noeud-stockage-android"
      printf '%s\n' "$RUN_ID" >"$ETAT/derniere-installation"
    fi
    journal INFO "terminé. Étape suivante : ./installer-android.sh verifier $entree"
    ;;
  verifier)
    NB_ECHECS=0
    ok() { printf 'OK      %s : %s\n' "$1" "$2"; }
    echec() { printf 'ECHEC   %s : %s\n' "$1" "$2"; NB_ECHECS=$((NB_ECHECS + 1)); }
    ignore() { printf 'IGNORÉ  %s : %s\n' "$1" "$2"; }
    android_sondes ok echec ignore
    if [ "$NB_ECHECS" -gt 0 ]; then printf 'VERDICT : ÉCHEC (%d échec(s))\n' "$NB_ECHECS"; exit 1; fi
    printf 'VERDICT : CONFORME (une sonde ignorée n'"'"'est pas une preuve)\n'
    ;;
  desinstaller)
    [ "$SIMULER" = 1 ] || { preparer_journal; verrouiller; }
    android_desinstaller
    [ "$SIMULER" = 1 ] || rm -rf "${ETAT:?}/etapes/noeud-stockage-android" "${ETAT:?}/roles/noeud-stockage-android"
    ;;
  *) echo "commande inconnue : $cmd" >&2; usage ;;
esac
