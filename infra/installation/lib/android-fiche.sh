#!/usr/bin/env bash
# Fiche Android : l'inventaire, réduit à ce que l'appareil doit connaître, SANS python3 (absent de Termux de base).
# La fiche est la sortie de « inventaire.py exporter » pour la machine (INV_*), produite sur le poste d'administration :
#   ./installer-android.sh fiche inventaire.yaml --machine tel-1 > fiche-tel-1.env
# Ce validateur shell est minimal et refuse tout ce que le validateur complet (inventaire.py) refuserait pour un Android :
# format de chaque champ, rôle exclusif, carte mémoire (jamais le stockage interne), trois zones de serveurs au moins, Android
# jamais majoritaires. tests/infra/installation-android.test.ts les compare sur les mêmes cas. À sourcer.
# shellcheck shell=bash
# shellcheck disable=SC2034

# Lecture stricte : « INV_NOM=valeur » ; valeur nue (caractères sûrs) ou entre apostrophes sans apostrophe. Aucune exécution (pas d'eval).
android_fiche_charger() { # fichier
  local l nom val n=0
  [ -r "$1" ] || die "$E_INVENTAIRE" "fiche illisible : $1"
  while IFS= read -r l || [ -n "$l" ]; do
    case "$l" in '' | '#'*) continue ;; esac
    [[ "$l" =~ ^(INV_[A-Z0-9_]+)=(.*)$ ]] || die "$E_INVENTAIRE" "fiche invalide : ligne illisible « ${l:0:60} »"
    nom=${BASH_REMATCH[1]}
    val=${BASH_REMATCH[2]}
    if [[ "$val" == \'*\' ]]; then
      val=${val:1:${#val}-2}
      [[ "$val" != *\'* ]] || die "$E_INVENTAIRE" "fiche invalide : apostrophe dans $nom"
    fi
    [[ "$val" =~ ^[A-Za-z0-9_./:@%+=,\ |-]*$ ]] || die "$E_INVENTAIRE" "fiche invalide : caractère interdit dans $nom"
    printf -v "$nom" '%s' "$val"
    n=$((n + 1))
  done <"$1"
  [ "$n" -gt 0 ] || die "$E_INVENTAIRE" "fiche vide : $1"
}

android_fiche_erreurs() { # → une erreur par ligne sur la sortie standard
  local e=() p z serveurs=0 androids=0 zones="" x
  [[ "${INV_MACHINE:-}" =~ ^[a-z][a-z0-9-]{0,40}[a-z0-9]$ ]] || e+=("machine : nom invalide")
  [ "${INV_ROLES:-}" = noeud-stockage-android ] || e+=("roles : un Android ne porte que le rôle noeud-stockage-android (trouvé « ${INV_ROLES:-} »)")
  [[ "${INV_ADRESSE:-}" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || e+=("adresse : IPv4 invalide")
  [[ "${INV_ANDROID_CARTE:-}" =~ ^/storage/[A-Za-z0-9-]+(/[A-Za-z0-9._-]+)*$ ]] || e+=("android.carte : format invalide (/storage/<volume>/…)")
  case "${INV_ANDROID_CARTE:-}" in
    /storage/emulated | /storage/emulated/* | /storage/self | /storage/self/* | *..*) e+=("android.carte : stockage interne ou chemin relatif refusé") ;;
  esac
  [[ "${INV_ANDROID_CAPACITE:-}" =~ ^[0-9]+[MGT]$ ]] || e+=("android.capacite : format invalide")
  [[ "${INV_ANDROID_ZONE:-}" =~ ^[a-z][a-z0-9-]{1,30}$ ]] || e+=("android.zone : format invalide")
  [ -z "${INV_ANDROID_GRAPPE:-}" ] || [[ "$INV_ANDROID_GRAPPE" =~ ^[0-9a-f]{64}@[A-Za-z0-9.-]+:[0-9]{2,5}$ ]] || e+=("android.grappe : format invalide (<64 hexadécimaux>@<adresse>:<port>)")
  for p in INV_ANDROID_PORT_RPC INV_ANDROID_PORT_S3 INV_ANDROID_PORT_ADMIN; do
    [[ "${!p:-}" =~ ^[0-9]{4,5}$ ]] && [ "${!p}" -ge 1024 ] && [ "${!p}" -le 65535 ] || e+=("$p : port hors 1024-65535")
  done
  [ "${INV_OBJETS_REPLIQUES:-}" = 3 ] || e+=("donnees.objets : une grappe d'objets à 3 répliques est exigée (aucune grappe à rejoindre)")
  for x in ${INV_PORTEURS_OBJETS:-}; do
    serveurs=$((serveurs + 1))
    z=${x#*=}
    case " $zones " in *" $z "*) ;; *) zones="$zones $z" ;; esac
  done
  # shellcheck disable=SC2086
  set -- $zones
  [ "$serveurs" -ge 3 ] && [ "$#" -ge 3 ] || e+=("placement objets : $serveurs serveur(s) porteur(s) en $# zone(s) ; trois serveurs en trois zones au moins (DAT-09, CLU-09), les Android ne comptent pas")
  for x in ${INV_ANDROID_NOEUDS:-}; do androids=$((androids + 1)); done
  [ "$androids" -le "$serveurs" ] || e+=("noeud-stockage-android : $androids Android pour $serveurs serveur(s) : les Android ne doivent jamais être majoritaires")
  [ "${#e[@]}" -eq 0 ] || printf '%s\n' "${e[@]}"
}

android_fiche_valider() {
  local erreurs
  erreurs=$(android_fiche_erreurs)
  if [ -n "$erreurs" ]; then
    while IFS= read -r l; do printf 'inventaire invalide : %s\n' "$l" >&2; done <<<"$erreurs"
    exit "$E_INVENTAIRE"
  fi
}
