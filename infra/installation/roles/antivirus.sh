#!/usr/bin/env bash
# Rôle « antivirus » (SEC-13, EXP-04, DAT-11, ADR-34) : ClamAV, démon clamd en service INTERNE (protocole INSTREAM sur TCP 3310), image
# de versions.lock ([clamav]) PAR EMPREINTE. Jamais exposé hors du réseau de la plateforme : clamd n'écoute que sur l'adresse de la
# machine (inventaire), jamais sur « toutes les adresses ». Refus par défaut côté API : analyseur injoignable = envoi refusé
# (apps/api/src/infra/clamd.ts). L'API s'y connecte par SOUVERAIN_STATIQUE_CLAMD et SOUVERAIN_MEDIAS_CLAMD (« adresse:3310 »,
# docs/exploitation/variables-api.md) : le rôle affiche la valeur à y poser.
# Signatures : elles viennent du miroir interne (OBS-07, SEC-13). Si l'inventaire désigne un miroir (antivirus.miroir_signatures),
# freshclam l'interroge (PrivateMirror) ; sinon la mise à jour est COUPÉE (INV-01 : aucune requête vers l'extérieur) et les signatures
# sont celles de l'image : alerte, elles vieillissent. La taille maximale analysable (StreamMaxLength) n'est pas fixée ici : valeur
# par défaut de clamd, décision du MOA (ADR-34 §3) ; au-delà, l'API refuse le fichier.
# L'entrypoint de l'image modifie /etc/clamav au démarrage : le système de fichiers n'est donc pas en lecture seule ; les capacités
# se limitent à celles de son démarrage (CHOWN, SETUID, SETGID, DAC_OVERRIDE, FOWNER), essayées sur l'image figée.
# NON VÉRIFIÉ : systemd et moteur réels, miroir de signatures (n'existe pas encore), mémoire de clamd (de l'ordre du Gio, à mesurer),
# licence GPLv2 à inscrire dans docs/juridique/licences.md (décision du MOA).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_ANTIVIRUS_UNITES="souverain-clamav"
ROLE_ANTIVIRUS_FICHIERS="/etc/systemd/system/souverain-clamav.service"

antivirus_image() {
  AV_IMAGE=$(image_figee clamav "$INV_REGISTRE")
  AV_VERSION=$(version_figee clamav)
  AV_ECOUTE=${INV_AV_ECOUTE:-$INV_ADRESSE}
  MOTEUR=$(moteur_conteneurs)
}

antivirus_tirer() { tirer_image "$MOTEUR" "$AV_IMAGE"; }

antivirus_unite() {
  local mise_a_jour="-e CLAMAV_NO_FRESHCLAMD=true"
  if [ -n "${INV_AV_MIROIR:-}" ]; then
    mise_a_jour="-e FRESHCLAM_CONF_PrivateMirror=$INV_AV_MIROIR"
  else
    journal ALERTE "aucun miroir de signatures dans l'inventaire (antivirus.miroir_signatures) : mise à jour COUPÉE, signatures de l'image seulement (elles vieillissent ; miroir interne OBS-07 à réaliser)"
  fi
  UNITE_PLUS=
  unite_conteneur souverain-clamav "ClamAV clamd (analyse des fichiers reçus)" "$AV_IMAGE" \
    "--cap-drop=ALL --cap-add=CHOWN --cap-add=SETUID --cap-add=SETGID --cap-add=DAC_OVERRIDE --cap-add=FOWNER -v souverain-clamav:/var/lib/clamav -e CLAMD_CONF_TCPAddr=$AV_ECOUTE $mise_a_jour"
  service_converger souverain-clamav
}

antivirus_verifier() {
  if [ "$SIMULER" = 1 ]; then journal SIMULER "interrogerait clamd ($AV_ECOUTE:3310) : PING puis VERSION, qui doit annoncer ClamAV $AV_VERSION"; return 0; fi
  if ! systemd_actif; then journal ALERTE "pas de systemd actif : clamd non vérifié"; return 0; fi
  local t=0 rep v
  until rep=$(python3 -I "$INSTALL_DIR/lib/complements.py" clamd "$AV_ECOUTE" 3310 PING 2>/dev/null) && [ "$rep" = PONG ]; do
    t=$((t + 3))
    [ "$t" -le 180 ] || die 1 "clamd ne répond pas sur $AV_ECOUTE:3310 (journalctl -u souverain-clamav) : charge des signatures en cours ou échec"
    sleep 3
  done
  v=$(python3 -I "$INSTALL_DIR/lib/complements.py" clamd "$AV_ECOUTE" 3310 VERSION)
  case "$v" in "ClamAV $AV_VERSION"*) ;; *) die 1 "clamd annonce « $v » : ClamAV $AV_VERSION figé attendu" ;; esac
  journal INFO "clamd répond (PONG, $v) ; à poser dans les variables de l'API : SOUVERAIN_STATIQUE_CLAMD=$AV_ECOUTE:3310 SOUVERAIN_MEDIAS_CLAMD=$AV_ECOUTE:3310"
}

role_antivirus() {
  a_le_role antivirus || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle antivirus dans l'inventaire"
  antivirus_image
  etape antivirus image antivirus_tirer
  etape antivirus unite antivirus_unite
  etape antivirus verification antivirus_verifier
}
