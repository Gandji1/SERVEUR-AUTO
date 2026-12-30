#!/usr/bin/env bash
# Désinstallation d'un rôle et retour arrière (T6-01). Prudence d'abord : rien de ce qui porte des données ou
# l'appartenance à la grappe n'est supprimé sans demande explicite.
#
# Usage :
#   desinstaller.sh --inventaire f --role <rôle> [--machine nom] [--simuler] [--purger-donnees --confirmer-destruction]
#   desinstaller.sh --inventaire f --revenir [<identifiant>|dernier] [--simuler]
# --role     : arrête et désactive les unités du rôle, retire ses unités et fichiers de configuration, efface ses
#              marques d'étape. CONSERVE les secrets (/etc/souverain/secrets), les données et les paquets.
#              Les rôles serveur-controle et noeud-travail sont REFUSÉS : le retrait d'un nœud passe par la procédure
#              docs/exploitation/noeuds.md (cordon, vidange, reconstruction des répliques, seconde approbation A1).
#              Le rôle plateforme ne retire que les déploiements sans état (API, panneau, Valkey) : la base reste.
#              Les rôles de données de la grappe (stockage-blocs, stockage-objets, bases-postgres, bases-mariadb, admission) ne
#              retirent RIEN sans --purger-donnees --confirmer-destruction : leurs données et la grappe sont conservées.
#              Les rôles complémentaires retirent unités et configuration et GARDENT leurs données (métriques, journaux, base de
#              l'autorité, signatures, Garage et instantanés du site de sauvegarde) ; proxy-sortie ne retire rien de la grappe sans
#              --purger-donnees --confirmer-destruction.
# --purger-donnees --confirmer-destruction : supprime en plus les données locales du rôle (dns, passerelle, registre-images, supervision,
#              pki, antivirus). JAMAIS les instantanés ZFS ni les jeux de données du site de sauvegarde (BAK-05) : hors de portée de l'installateur.
# noeud-stockage-android : arrête Garage, retire script de démarrage, configuration et scripts ; GARDE les données de la carte et les secrets.
#              --retirer-de-la-grappe : retire d'abord le nœud de la disposition de Garage (les données sont recopiées ailleurs).
# --revenir  : restaure les fichiers remplacés par une exécution de l'installateur (version d'avant) et supprime ceux
#              qu'elle a créés, en ordre inverse. Les migrations de base ne sont JAMAIS défaites (ENG-09).
# shellcheck disable=SC2153
set -euo pipefail
INSTALL_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export INSTALL_DIR
# shellcheck source=lib/commun.sh
. "$INSTALL_DIR/lib/commun.sh"
# shellcheck source=lib/donnees.sh
. "$INSTALL_DIR/lib/donnees.sh"
# shellcheck source=lib/garage.sh
. "$INSTALL_DIR/lib/garage.sh"
# shellcheck source=lib/complements.sh
. "$INSTALL_DIR/lib/complements.sh"
# shellcheck source=lib/android.sh
. "$INSTALL_DIR/lib/android.sh"
# shellcheck source=lib/poste.sh
. "$INSTALL_DIR/lib/poste.sh"
for f in "$INSTALL_DIR"/roles/*.sh; do
  # shellcheck source=/dev/null
  . "$f"
done

INVENTAIRE=""
MACHINE=""
ROLE=""
REVENIR=""
PURGER=0
CONFIRMER=0
RETIRER_GRAPPE=0
usage() { sed -n '2,17p' "${BASH_SOURCE[0]}" >&2; exit "$E_USAGE"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --inventaire) INVENTAIRE=${2:-}; shift 2 ;;
    --machine) MACHINE=${2:-}; shift 2 ;;
    --role) ROLE=${2:-}; shift 2 ;;
    --revenir) REVENIR=${2:-dernier}; if [ $# -ge 2 ] && [[ "$2" != --* ]]; then shift 2; else REVENIR=dernier; shift; fi ;;
    --simuler) SIMULER=1; shift ;;
    --purger-donnees) PURGER=1; shift ;;
    --confirmer-destruction) CONFIRMER=1; shift ;;
    --retirer-de-la-grappe) RETIRER_GRAPPE=1; shift ;;
    -h | --help) usage ;;
    *) echo "argument inconnu : $1" >&2; usage ;;
  esac
done
export SIMULER
[ -n "$INVENTAIRE" ] || usage
[ -n "$ROLE" ] || [ -n "$REVENIR" ] || usage
[ -n "$MACHINE" ] || MACHINE=$(hostname -s)
charger_inventaire "$INVENTAIRE" "$MACHINE"
[ "$SIMULER" = 1 ] || { [ "$(id -u)" -eq 0 ] || [ -n "$RACINE" ] || die "$E_PREFLIGHT" "la désinstallation exige le super-utilisateur"; preparer_journal; verrouiller; }

retirer_fichier() { # chemin logique
  if [ "$SIMULER" = 1 ]; then journal SIMULER "retirerait $1"; return 0; fi
  if [ -e "$(chemin "$1")" ]; then rm -f "$(chemin "$1")"; journal INFO "retiré $1"; fi
}

arreter_unite() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "arrêterait et désactiverait $1"; return 0; fi
  if systemd_actif; then
    systemctl disable --now "$1" >/dev/null 2>&1 || true
    journal INFO "$1 arrêté et désactivé"
  fi
}

desinstaller_role() {
  local r=$1 majuscule unites fichiers u f
  case "$r" in
    serveur-controle | noeud-travail)
      die "$E_PREREQUIS" "désinstallation du rôle $r refusée : le retrait d'un nœud suit docs/exploitation/noeuds.md (vidange, reconstruction des répliques, seconde approbation A1). Aucune suppression automatique."
      ;;
  esac
  a_le_role "$r" || die "$E_INVENTAIRE" "le rôle $r n'est pas attribué à $INV_MACHINE"
  if [ "$r" = noeud-stockage-android ]; then
    # Garde données, métadonnées et secrets ; --retirer-de-la-grappe d'abord pour un retrait définitif ; purge seulement sur confirmation.
    android_desinstaller
    if [ "$SIMULER" != 1 ]; then rm -rf "${ETAT:?}/etapes/$r" "${ETAT:?}/roles/$r"; fi
    return 0
  fi
  if [[ "$r" == noeud-stockage-poste-* ]]; then
    # Garde données, métadonnées et secrets, comme le nœud Android.
    poste_desinstaller
    if [ "$SIMULER" != 1 ]; then rm -rf "${ETAT:?}/etapes/$r" "${ETAT:?}/roles/$r"; fi
    return 0
  fi
  majuscule=$(printf '%s' "$r" | tr 'a-z-' 'A-Z_')
  unites=$(eval "printf '%s' \"\${ROLE_${majuscule}_UNITES:-}\"")
  fichiers=$(eval "printf '%s' \"\${ROLE_${majuscule}_FICHIERS:-}\"")
  if [ "$r" = plateforme ]; then
    if [ "$SIMULER" = 1 ]; then journal SIMULER "supprimerait les déploiements souverain-api, souverain-panneau, souverain-valkey (la base CloudNativePG et les secrets sont conservés)"
    else
      for u in deployment/souverain-api deployment/souverain-panneau deployment/souverain-valkey service/souverain-api service/souverain-panneau service/souverain-valkey; do
        "$(chemin /usr/local/bin/k3s)" kubectl -n souverain-controle delete "$u" --ignore-not-found >/dev/null
      done
      journal INFO "déploiements sans état de la plateforme retirés ; base et secrets conservés"
    fi
  fi
  for u in $unites; do arreter_unite "$u"; done
  for f in $fichiers; do retirer_fichier "$f"; done
  if [ "$SIMULER" != 1 ] && systemd_actif; then systemctl daemon-reload; fi
  local conserve="secrets, paquets et données conservés"
  if [ "$PURGER" = 1 ]; then
    [ "$CONFIRMER" = 1 ] || die "$E_USAGE" "--purger-donnees exige --confirmer-destruction (suppression irréversible des données du rôle)"
    local d=""
    case "$r" in
      dns) d=/var/lib/souverain/pdns ;;
      passerelle) d=/var/lib/souverain/passerelle ;;
      registre-images) d=/var/lib/souverain/registre ;;
      supervision) d=/var/lib/souverain/supervision ;;
      pki) d=/var/lib/souverain/pki ;;
      antivirus)
        if [ "$SIMULER" = 1 ]; then journal SIMULER "supprimerait le volume souverain-clamav (signatures)"; else "$(moteur_conteneurs)" volume rm souverain-clamav >/dev/null 2>&1 || true; fi
        d=""
        ;;
      stockage-blocs | stockage-objets | bases-postgres | bases-mariadb | admission | proxy-sortie | constructeur)
        "purge_${r//-/_}"
        d=grappe
        ;;
    esac
    if [ "$d" = grappe ]; then conserve="secrets et paquets conservés, données de la grappe purgées"
    elif [ -z "$d" ]; then journal INFO "aucune donnée locale à purger pour le rôle $r"
    elif [ "$SIMULER" = 1 ]; then journal SIMULER "purgerait les données $d (irréversible)"
    else rm -rf "$(chemin "$d")"; journal INFO "données $d purgées"; conserve="secrets et paquets conservés, données purgées"; fi
  fi
  case "$r" in
    stockage-blocs | stockage-objets | bases-postgres | bases-mariadb | admission | proxy-sortie | constructeur)
      [ "$PURGER" = 1 ] || donnees_refuser_sans_purge "$r"
      ;;
  esac
  if [ "$SIMULER" = 1 ]; then journal SIMULER "effacerait les marques d'étape du rôle $r"
  else rm -rf "${ETAT:?}/etapes/$r" "${ETAT:?}/roles/$r"; fi
  journal INFO "rôle $r désinstallé ($conserve)"
}

revenir() {
  local id=$1 dossier manifeste action chemin_logique
  if [ "$id" = dernier ]; then
    dossier=$(find "$ETAT/sauvegardes" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | sort | tail -n 1 || true)
    [ -n "$dossier" ] || die "$E_PREREQUIS" "aucune exécution de l'installateur à annuler (aucune sauvegarde dans $ETAT/sauvegardes)"
  else
    dossier=$ETAT/sauvegardes/$id
    [ -d "$dossier" ] || die "$E_USAGE" "identifiant d'exécution inconnu : $id"
  fi
  manifeste=$dossier/manifeste
  [ -s "$manifeste" ] || die "$E_PREREQUIS" "rien à annuler dans $(basename "$dossier") (aucun fichier créé ou remplacé)"
  journal INFO "retour arrière de l'exécution $(basename "$dossier")"
  while read -r action chemin_logique; do
    case "$action" in
      cree) retirer_fichier "$chemin_logique" ;;
      remplace)
        if [ "$SIMULER" = 1 ]; then journal SIMULER "restaurerait $chemin_logique (version d'avant)"
        else
          mkdir -p "$(dirname "$(chemin "$chemin_logique")")"
          cp -p "$dossier/fichiers$chemin_logique" "$(chemin "$chemin_logique")"
          journal INFO "restauré $chemin_logique"
        fi
        ;;
    esac
  done < <(tac "$manifeste")
  if [ "$SIMULER" != 1 ]; then
    rm -rf "${ETAT:?}/etapes"
    systemd_actif && systemctl daemon-reload || true
  fi
  journal ALERTE "fichiers restaurés ; les services ne sont pas redémarrés (les relancer : installer.sh ou systemctl restart). Migrations de base : jamais défaites."
}

if [ -n "$REVENIR" ]; then revenir "$REVENIR"; exit 0; fi
if [ "$ROLE" = tout ]; then ROLE=$INV_ROLES; fi
for r in $ROLE; do desinstaller_role "$r"; done
