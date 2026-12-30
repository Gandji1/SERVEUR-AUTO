#!/usr/bin/env bash
# Aides des rôles complémentaires (supervision, pki, site-sauvegarde, antivirus, proxy-sortie, gvisor, falco). À sourcer.
# - version_a_figer_moa : refus NET d'un composant dont la version n'est pas dans versions.lock (ENG-01, ENG-11) ; rien
#   n'est inventé : ni version, ni image, ni empreinte.
# - unite_conteneur : unité systemd d'un conteneur au patron des rôles dns, passerelle, registre-images (image par empreinte,
#   jamais tirée au démarrage, réseau de l'hôte, aucune capacité sauf celles demandées).
# - modele_unique : lit un modèle du dépôt et refuse s'il a changé (le rôle dérive des modèles, il ne les réécrit pas).
# shellcheck shell=bash
# shellcheck disable=SC2034

# shellcheck source=android.sh
. "$INSTALL_DIR/lib/android.sh"
# shellcheck source=poste.sh
. "$INSTALL_DIR/lib/poste.sh"

# Sections de versions.lock que le MOA doit figer avant tout (ADR citée → message). Aucune n'est présente aujourd'hui.
SECTIONS_A_FIGER_MOA=" squid gvisor garage-android "

version_a_figer_moa() { # section composant référence
  local v
  v=$(lire_verrou "$1" version)
  if [ -z "$v" ]; then
    die "$E_VERSION" "version à figer par le MOA : le composant $2 ($3) n'a aucune section [$1] dans $VERSIONS_LOCK. L'installateur n'invente ni version, ni image, ni empreinte (ENG-01) : rôle refusé, rien n'est installé. Voir docs/suivi/coordination.md (décisions en attente du MOA)."
  fi
  version_figee "$1"
}

# Contrôle d'une section pour un rôle : refus « à figer par le MOA » pour les composants listés, sinon refus ordinaire.
controler_section() { # section
  # Postes d'administrateurs (h51) : [garage-poste] (ou, pour arm64, [garage-android]) ; refus « version à figer par le MOA » sans somme.
  if [ "$1" = garage-poste ]; then
    poste_binaire_verrou "$(poste_arch 2>/dev/null || echo amd64)" >/dev/null
    return 0
  fi
  case "$SECTIONS_A_FIGER_MOA" in
    *" $1 "*)
      case "$1" in
        squid) version_a_figer_moa squid "Squid, proxy de sortie" "ADR-49, T5-01" ;;
        garage-android) android_binaire_verrou >/dev/null ;;
        gvisor) version_a_figer_moa gvisor "gVisor (runsc), classe d'exécution renforcée" "APP-14, T2-10 : aucun ADR ne le désigne" ;;
      esac
      ;;
    *) version_figee "$1" ;;
  esac
}

# unite_conteneur nom description image options-du-moteur [arguments-du-programme…]
# Écrit /etc/systemd/system/<nom>.service ; l'appelant lance service_converger. Les options sont une ligne ; UNITE_PLUS (facultatif)
# ajoute des lignes à la section [Service] (EnvironmentFile=…).
unite_conteneur() {
  local nom=$1 description=$2 image=$3 options=$4
  shift 4
  ecrire_fichier "/etc/systemd/system/$nom.service" 0644 <<UNIT
# Écrit par infra/installation. Image figée par empreinte, jamais tirée au démarrage (--pull=never) ; configuration en lecture seule.
[Unit]
Description=$description (SouverainNet)
After=network-online.target
Wants=network-online.target

[Service]
Restart=always
RestartSec=5s
${UNITE_PLUS:-}
ExecStartPre=-$MOTEUR rm -f $nom
ExecStart=$MOTEUR run --rm --pull=never --name $nom --network host --security-opt no-new-privileges $options $image $*
ExecStop=$MOTEUR stop -t 10 $nom

[Install]
WantedBy=multi-user.target
UNIT
}

# attendre_http url code délai [options curl…] : sonde l'adresse jusqu'au code attendu, sinon refus. Sans systemd : alerte.
attendre_http() {
  local u=$1 attendu=$2 delai=$3 t=0 c
  shift 3
  if [ "$SIMULER" = 1 ]; then journal SIMULER "vérifierait que $u répond (HTTP $attendu)"; return 0; fi
  if ! systemd_actif; then journal ALERTE "pas de systemd actif : $u non vérifié"; return 0; fi
  until c=$(curl -sk -o /dev/null -m 5 -w '%{http_code}' "$@" "$u" 2>/dev/null) && [ "$c" = "$attendu" ]; do
    t=$((t + 2))
    [ "$t" -le "$delai" ] || die 1 "$u ne répond pas comme attendu (HTTP ${c:-000}, $attendu attendu)"
    sleep 2
  done
  journal INFO "$u répond (HTTP $attendu)"
}

# Dossier des fichiers du dépôt copiés tels quels vers la machine : chaque fichier source est lu une fois, écrit si différent.
copier_depot() { # source-relative-au-dépôt destination-logique mode
  [ -f "$DEPOT/$1" ] || die "$E_VERSION" "fichier du dépôt absent : $1 (modèle modifié ? adapter l'installateur, ENG-01)"
  ecrire_fichier "$2" "${3:-0644}" <"$DEPOT/$1"
}

# Garde de modèle : le modèle du dépôt contient bien la chaîne attendue, sinon refus (il a changé, l'installateur doit suivre).
modele_contient() { # fichier motif
  grep -qF -- "$2" "$1" || die "$E_VERSION" "modèle $1 modifié : « $2 » introuvable (adapter l'installateur, ENG-01)"
}

# Compte système local sans connexion (créé seulement sur une vraie machine ; arborescence d'essai : signalé).
compte_systeme() { # nom
  if [ "$SIMULER" = 1 ]; then journal SIMULER "créerait le compte système $1 (sans connexion, sans mot de passe)"; return 0; fi
  if [ -n "$RACINE" ]; then journal ALERTE "compte $1 non créé (arborescence d'essai)"; return 0; fi
  if id "$1" >/dev/null 2>&1; then journal INFO "compte $1 déjà présent"; return 0; fi
  useradd --system --no-create-home --shell /usr/sbin/nologin "$1"
  journal INFO "compte système $1 créé"
}

# Dossier de données d'un conteneur qui ne tourne pas en root : créé, puis remis à l'identité numérique de l'image
# (arborescence d'essai : la propriété n'est pas changée, signalé par le journal de l'appelant).
dossier_proprietaire() { # /chemin uid mode
  creer_dossier "$1" "$3"
  if [ "$SIMULER" = 1 ]; then journal SIMULER "remettrait $1 à l'identité $2"; return 0; fi
  [ -z "$RACINE" ] || return 0
  chown "$2:$2" "$1"
}
