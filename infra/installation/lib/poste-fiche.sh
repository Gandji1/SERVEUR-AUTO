#!/usr/bin/env bash
# Fiche d'un POSTE d'administrateur : l'inventaire réduit à ce que le poste doit connaître, SANS python3 (absent de bien des postes).
# Produite sur le poste d'administration : ./installer-noeud-linux.sh fiche inventaire.yaml --machine pc-1 > fiche-pc-1.env
# Lecture stricte (celle de la fiche Android, android_fiche_charger : aucune exécution, pas d'eval) ; les fins de ligne Windows (CR)
# sont retirées avant lecture. Ce validateur shell refuse tout ce que le validateur complet (inventaire.py) refuserait pour un poste :
# format de chaque champ, rôle exclusif, dossier dédié (jamais une racine ni un dossier du système), trois zones de serveurs au moins,
# appareils (Android et postes) jamais majoritaires. tests/infra/installation-poste.test.ts les compare sur les mêmes cas. À sourcer.
# shellcheck shell=bash
# shellcheck disable=SC2034

# shellcheck source=android-fiche.sh
. "$INSTALL_DIR/lib/android-fiche.sh"

poste_fiche_charger() { # fichier
  local tmp
  [ -r "$1" ] || die "$E_INVENTAIRE" "fiche illisible : $1"
  tmp=$(mktemp)
  tr -d '\r' <"$1" >"$tmp"
  android_fiche_charger "$tmp" || { rm -f "$tmp"; exit "$E_INVENTAIRE"; }
  rm -f "$tmp"
}

poste_fiche_erreurs() { # → une erreur par ligne sur la sortie standard
  local e=() p z serveurs=0 appareils=0 zones="" x systeme motif
  [[ "${INV_MACHINE:-}" =~ ^[a-z][a-z0-9-]{0,40}[a-z0-9]$ ]] || e+=("machine : nom invalide")
  case "${INV_ROLES:-}" in
    noeud-stockage-poste-linux) systeme=linux ;;
    noeud-stockage-poste-windows) systeme=windows ;;
    noeud-stockage-poste-macos) systeme=macos ;;
    *) systeme=linux; e+=("roles : un poste ne porte qu'un seul rôle noeud-stockage-poste-* (trouvé « ${INV_ROLES:-} »)") ;;
  esac
  [[ "${INV_ADRESSE:-}" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || e+=("adresse : IPv4 invalide")
  [[ "${INV_POSTE_DOSSIER:-}" =~ ^(/[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*|[A-Za-z]:(/[A-Za-z0-9._-]+)+)$ ]] || e+=("poste.dossier : format invalide")
  if [[ "${INV_POSTE_DOSSIER:-}" =~ ^(/[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*|[A-Za-z]:(/[A-Za-z0-9._-]+)+)$ ]]; then
    motif=$(poste_dossier_motif "$systeme" "$INV_POSTE_DOSSIER")
    [ -z "$motif" ] || e+=("poste.dossier : $motif")
  fi
  [[ "${INV_POSTE_CAPACITE:-}" =~ ^[0-9]+[MGT]$ ]] || e+=("poste.capacite : format invalide")
  [[ "${INV_POSTE_ZONE:-}" =~ ^[a-z][a-z0-9-]{1,30}$ ]] || e+=("poste.zone : format invalide")
  [ -z "${INV_POSTE_GRAPPE:-}" ] || [[ "$INV_POSTE_GRAPPE" =~ ^[0-9a-f]{64}@[A-Za-z0-9.-]+:[0-9]{2,5}$ ]] || e+=("poste.grappe : format invalide (<64 hexadécimaux>@<adresse>:<port>)")
  for p in INV_POSTE_PORT_RPC INV_POSTE_PORT_S3 INV_POSTE_PORT_ADMIN; do
    [[ "${!p:-}" =~ ^[0-9]{4,5}$ ]] && [ "${!p}" -ge 1024 ] && [ "${!p}" -le 65535 ] || e+=("$p : port hors 1024-65535")
  done
  if [ "$systeme" = windows ]; then
    [[ "${INV_WINDOWS_DISTRIBUTION:-}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || e+=("windows.distribution : nom de distribution WSL2 exigé (décision du MOA)")
  fi
  [ "${INV_OBJETS_REPLIQUES:-}" = 3 ] || e+=("donnees.objets : une grappe d'objets à 3 répliques est exigée (aucune grappe à rejoindre)")
  for x in ${INV_PORTEURS_OBJETS:-}; do
    serveurs=$((serveurs + 1))
    z=${x#*=}
    case " $zones " in *" $z "*) ;; *) zones="$zones $z" ;; esac
  done
  # shellcheck disable=SC2086
  set -- $zones
  [ "$serveurs" -ge 3 ] && [ "$#" -ge 3 ] || e+=("placement objets : $serveurs serveur(s) porteur(s) en $# zone(s) ; trois serveurs en trois zones au moins (DAT-09, CLU-09), les appareils ne comptent pas")
  for x in ${INV_ANDROID_NOEUDS:-} ${INV_POSTE_NOEUDS:-}; do appareils=$((appareils + 1)); done
  [ "$appareils" -le "$serveurs" ] || e+=("noeud-stockage-poste : $appareils appareil(s) pour $serveurs serveur(s) : les appareils ne doivent jamais être majoritaires")
  [ "${#e[@]}" -eq 0 ] || printf '%s\n' "${e[@]}"
}

poste_fiche_valider() {
  local erreurs l
  erreurs=$(poste_fiche_erreurs)
  if [ -n "$erreurs" ]; then
    while IFS= read -r l; do printf 'inventaire invalide : %s\n' "$l" >&2; done <<<"$erreurs"
    exit "$E_INVENTAIRE"
  fi
}
