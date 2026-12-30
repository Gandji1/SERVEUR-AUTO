#!/usr/bin/env bash
# Orchestrateur d'installation d'UNE machine (T6-01) : lit l'inventaire, contrôle versions et sources, puis installe
# les rôles demandés dans l'ordre. Idempotent (deux passages = même état), non interactif, reprenable (une étape
# n'est marquée faite qu'à sa fin ; --forcer les rejoue), journal /var/log/souverain-installation/installation.log.
#
# Usage : installer.sh --inventaire inventaire.yaml --role <rôle>[,<rôle>…|tout> [--machine nom] [--simuler]
#                      [--forcer] [--sans-preflight] [--laboratoire]
# Rôles : socle, dhcp, registre-images, pki, site-sauvegarde, serveur-controle, noeud-travail, gvisor, falco, dns, passerelle,
#         identite, stockage-blocs, stockage-objets, noeud-stockage-android, noeud-stockage-poste-linux, noeud-stockage-poste-windows,
#         noeud-stockage-poste-macos, bases-postgres, bases-mariadb, admission, antivirus, plateforme, proxy-sortie,
#         supervision (ordre d'installation fixe). Les rôles de grappe (stockage-*, bases-*, admission, plateforme, proxy-sortie) sont
#         posés UNE fois par région, depuis un serveur de contrôle (docs/exploitation/installation-multi-postes.md). gvisor et
#         proxy-sortie REFUSENT (code 4, « version à figer par le MOA ») tant que versions.lock n'a pas de section [gvisor] / [squid].
# --simuler : affiche ce qui serait fait, ne change rien, sortie stable (aucune heure, aucun hasard, aucun réseau).
# Codes de sortie : 0 ok · 2 usage · 3 inventaire invalide · 4 version non figée · 5 somme de contrôle fausse ·
#                   6 machine refusée par preflight.sh · 7 source non autorisée · 8 prérequis manquant · 1 autre.
# Aucun secret dans le dépôt ni dans l'inventaire : ceux de la machine sont tirés sur place, les autres sont déposés
# par le MOA dans /etc/souverain/secrets (voir docs/exploitation/installation.md).
# shellcheck disable=SC2153
set -euo pipefail
INSTALL_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export INSTALL_DIR
# shellcheck source=lib/commun.sh
. "$INSTALL_DIR/lib/commun.sh"
# shellcheck source=lib/k3s.sh
. "$INSTALL_DIR/lib/k3s.sh"
# shellcheck source=lib/donnees.sh
. "$INSTALL_DIR/lib/donnees.sh"
# shellcheck source=lib/garage.sh
. "$INSTALL_DIR/lib/garage.sh"
# shellcheck source=lib/android.sh
. "$INSTALL_DIR/lib/android.sh"
# shellcheck source=lib/poste.sh
. "$INSTALL_DIR/lib/poste.sh"
# shellcheck source=lib/complements.sh
. "$INSTALL_DIR/lib/complements.sh"

INVENTAIRE=""
ROLES_DEMANDES=""
MACHINE=""
SANS_PREFLIGHT=0
OPTIONS_PREFLIGHT=()
usage() { sed -n '2,16p' "${BASH_SOURCE[0]}" >&2; exit "$E_USAGE"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --inventaire) INVENTAIRE=${2:-}; [ -n "$INVENTAIRE" ] || usage; shift 2 ;;
    --role) ROLES_DEMANDES="$ROLES_DEMANDES ${2:-}"; [ -n "${2:-}" ] || usage; shift 2 ;;
    --machine) MACHINE=${2:-}; [ -n "$MACHINE" ] || usage; shift 2 ;;
    --simuler) SIMULER=1; shift ;;
    --forcer) FORCER=1; shift ;;
    --sans-preflight) SANS_PREFLIGHT=1; shift ;;
    --laboratoire) OPTIONS_PREFLIGHT+=(--laboratoire); shift ;;
    -h | --help) usage ;;
    *) echo "argument inconnu : $1" >&2; usage ;;
  esac
done
export SIMULER FORCER
[ -n "$INVENTAIRE" ] && [ -n "$ROLES_DEMANDES" ] || usage
[ -r "$INVENTAIRE" ] || die "$E_INVENTAIRE" "inventaire illisible : $INVENTAIRE"
command -v python3 >/dev/null || die "$E_PREREQUIS" "python3 absent"
[ -n "$MACHINE" ] || MACHINE=$(hostname -s)

charger_inventaire "$INVENTAIRE" "$MACHINE"

ORDRE="socle dhcp registre-images pki site-sauvegarde serveur-controle noeud-travail gvisor falco dns passerelle identite stockage-blocs stockage-objets noeud-stockage-android bases-postgres bases-mariadb admission antivirus constructeur plateforme proxy-sortie supervision noeud-stockage-poste-linux noeud-stockage-poste-windows noeud-stockage-poste-macos"
ROLES_DEMANDES=${ROLES_DEMANDES//,/ }
if [[ " $ROLES_DEMANDES " == *" tout "* ]]; then ROLES_DEMANDES=$INV_ROLES; fi
A_INSTALLER=""
for r in $ORDRE; do
  [[ " $ROLES_DEMANDES " == *" $r "* ]] && A_INSTALLER="$A_INSTALLER $r"
done
for r in $ROLES_DEMANDES; do
  [[ " $ORDRE " == *" $r "* ]] || die "$E_USAGE" "rôle inconnu : $r (rôles : $ORDRE)"
  a_le_role "$r" || die "$E_INVENTAIRE" "le rôle $r n'est pas attribué à la machine $MACHINE dans l'inventaire (rôles attribués : $INV_ROLES)"
done
A_INSTALLER=${A_INSTALLER# }

# --- Contrôles qui ne touchent à rien : versions figées, sources ---------------------------------------------------
sections_du_role() {
  case "$1" in
    socle) echo "ubuntu chrony pdns-recursor tang clevis" ;;
    serveur-controle) echo "k3s keepalived" ;;
    noeud-travail) echo "k3s" ;;
    dns) echo "pdns-auth dnsdist" ;;
    passerelle) echo "caddy" ;;
    identite) echo "keycloak" ;;
    plateforme) echo "cloudnative-pg valkey" ;;
    dhcp) echo "kea-dhcp4-server" ;;
    registre-images) echo "zot" ;;
    stockage-blocs) echo "longhorn" ;;
    stockage-objets) echo "garage" ;;
    noeud-stockage-android) echo "garage garage-android" ;;
    noeud-stockage-poste-linux | noeud-stockage-poste-windows | noeud-stockage-poste-macos) echo "garage garage-poste" ;;
    bases-postgres) echo "cloudnative-pg postgresql pgbouncer" ;;
    bases-mariadb) echo "mariadb-operator mariadb-11.8" ;;
    admission) echo "kyverno kyverno-pre kyverno-background kyverno-cleanup kyverno-reports" ;;
    pki) echo "step-ca" ;;
    site-sauvegarde) echo "garage" ;;
    antivirus) echo "clamav" ;;
    falco) echo "falco" ;;
    supervision) echo "prometheus alertmanager loki grafana alloy" ;;
    proxy-sortie) echo "squid" ;;
    constructeur) echo "buildkit" ;;
    gvisor) echo "gvisor" ;;
  esac
}
for r in $A_INSTALLER; do
  for s in $(sections_du_role "$r"); do controler_section "$s" >/dev/null; done
done
if [ -n "$INV_SOURCES_BINAIRES" ]; then url_autorisee "$INV_SOURCES_BINAIRES"; fi

# --- Journal d'entrée ---------------------------------------------------------------------------------------------
ENTREE_HASH=$(cat "$INVENTAIRE" "$VERSIONS_LOCK" | sha256sum | cut -d' ' -f1)
export ENTREE_HASH
if [ "$SIMULER" = 1 ]; then
  journal SIMULER "mode simulation : rien n'est modifié, aucun réseau n'est utilisé"
  journal INFO "machine $MACHINE · rôles : $A_INSTALLER · région $INV_REGION · domaine $INV_DOMAINE"
else
  [ "$(id -u)" -eq 0 ] || [ -n "$RACINE" ] || die "$E_PREFLIGHT" "l'installation exige le super-utilisateur"
  preparer_journal
  verrouiller
  journal INFO "installation $RUN_ID : machine $MACHINE · rôles : $A_INSTALLER (inventaire $ENTREE_HASH)"
  if [ "$SANS_PREFLIGHT" != 1 ]; then
    journal INFO "contrôle préalable (preflight.sh)"
    SOUVERAIN_PREFLIGHT_SANS_RACINE=$([ -n "$RACINE" ] && echo 1 || echo 0) \
      "$INSTALL_DIR/preflight.sh" --role "${A_INSTALLER// /,}" --inventaire "$INVENTAIRE" --machine "$MACHINE" "${OPTIONS_PREFLIGHT[@]}" >&2 ||
      die "$E_PREFLIGHT" "machine refusée par preflight.sh (voir le verdict ci-dessus) ; rien n'a été installé"
  fi
fi

# --- Rôles ----------------------------------------------------------------------------------------------------------
for r in $A_INSTALLER; do
  # shellcheck source=/dev/null
  . "$INSTALL_DIR/roles/$r.sh"
  journal INFO "== rôle $r =="
  "role_${r//-/_}"
  if [ "$SIMULER" != 1 ]; then
    mkdir -p "$ETAT/roles"
    printf '%s %s\n' "$RUN_ID" "$ENTREE_HASH" >"$ETAT/roles/$r"
  fi
done
if [ "$SIMULER" != 1 ]; then printf '%s\n' "$RUN_ID" >"$ETAT/derniere-installation"; fi
journal INFO "terminé : rôles $A_INSTALLER. Étape suivante : verifier-installation.sh --inventaire $INVENTAIRE"
