#!/usr/bin/env bash
# Rôle « identite » (ADM-02, ADM-04, E-31, E-32, ADR-50) : Keycloak, realm « plateforme », extension de temporisation.
# *** NON VÉRIFIÉ ICI *** : l'image figée vient de quay.io, bloqué dans l'environnement d'essai ; ce rôle n'a pu être
# essayé ni en conteneur ni sur machine (seuls la syntaxe, le mode --simuler et les refus sont éprouvés). À rejouer à
# la mise en service, avec la connexion réelle au panneau (ADM-03, ADM-05).
# Entrées fournies par le MOA, hors dépôt : /etc/souverain/secrets/keycloak.env (KC_DB, KC_DB_URL, KC_DB_USERNAME,
# KC_DB_PASSWORD, KC_BOOTSTRAP_ADMIN_USERNAME, KC_BOOTSTRAP_ADMIN_PASSWORD, KC_HTTPS_CERTIFICATE_FILE,
# KC_HTTPS_CERTIFICATE_KEY_FILE : chemins DANS le conteneur, sous /etc/souverain/tls), kc-cert.pem, kc-cle.pem, et
# l'extension construite par infra/identite/extension/construire.sh (build/keycloak/souverainnet-keycloak.jar).
# Après import du realm : poser le secret du client souverain-collecteur-audit (SOUVERAIN_IDP_COLLECTEUR_SECRET).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_IDENTITE_UNITES="souverain-keycloak"
ROLE_IDENTITE_FICHIERS="/etc/souverain/identite/keycloak.conf /etc/souverain/identite/plateforme.json /etc/souverain/identite/visiteurs.json /etc/souverain/identite/locataires.json /etc/souverain/identite/souverainnet-keycloak.jar /etc/souverain/identite/tls/cert.pem /etc/souverain/identite/tls/cle.pem /etc/systemd/system/souverain-keycloak.service"

identite_image() {
  KC_IMAGE=$(image_figee keycloak "$INV_REGISTRE")
  MOTEUR=$(moteur_conteneurs)
}

identite_tirer() { tirer_image "$MOTEUR" "$KC_IMAGE"; }

identite_fichiers() {
  local jar=$DEPOT/build/keycloak/souverainnet-keycloak.jar env cert cle
  env=$(secret_fourni keycloak.env "base, administrateur initial et certificat HTTPS de Keycloak")
  cert=$(secret_fourni kc-cert.pem "certificat HTTPS de Keycloak")
  cle=$(secret_fourni kc-cle.pem "clé privée HTTPS de Keycloak")
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "installerait keycloak.conf, les realms plateforme.json et visiteurs.json, l'extension build/keycloak/souverainnet-keycloak.jar (somme vérifiée) et le certificat HTTPS"
    if [ -n "${INV_PORTAIL_CLIENTS_HOTE:-}" ]; then journal SIMULER "installerait aussi le realm locataires.json (clients du portail, inscription ouverte sans validation, D32)"; fi
    return 0
  fi
  [ -s "$jar" ] || die "$E_PREREQUIS" "extension Keycloak absente : lancer bash infra/identite/extension/construire.sh (produit $jar)"
  if [ -n "$INV_KC_EXTENSION_SHA256" ]; then verifier_somme "$jar" "$INV_KC_EXTENSION_SHA256"
  else journal ALERTE "extension_sha256 absent de l'inventaire : somme de l'extension non contrôlée (relever sha256sum $jar à la construction)"; fi
  creer_dossier /etc/souverain/identite 0750
  creer_dossier /etc/souverain/identite/tls 0750
  ecrire_fichier /etc/souverain/identite/keycloak.conf 0644 <"$DEPOT/infra/identite/keycloak.conf"
  ecrire_fichier /etc/souverain/identite/plateforme.json 0644 <"$DEPOT/infra/identite/realms/plateforme.json"
  ecrire_fichier /etc/souverain/identite/visiteurs.json 0644 <"$DEPOT/infra/identite/realms/visiteurs.json"
  # D32 : le realm des clients (inscription OUVERTE) n'est installé que si l'inventaire déclare le portail : sans lui, aucune inscription n'existe.
  if [ -n "${INV_PORTAIL_CLIENTS_HOTE:-}" ]; then ecrire_fichier /etc/souverain/identite/locataires.json 0644 <"$DEPOT/infra/identite/realms/locataires.json"; fi
  ecrire_fichier /etc/souverain/identite/souverainnet-keycloak.jar 0644 <"$jar"
  ecrire_fichier /etc/souverain/identite/tls/cert.pem 0644 <"$(chemin "$cert")"
  ecrire_fichier /etc/souverain/identite/tls/cle.pem 0644 <"$(chemin "$cle")"
  : "$env"
}

identite_unite() {
  # D32 : le realm des clients n'est monté (donc importé) que si l'inventaire déclare le portail.
  local LOCATAIRES_MONTAGE=""
  if [ -n "${INV_PORTAIL_CLIENTS_HOTE:-}" ]; then
    LOCATAIRES_MONTAGE=$'\n  -v /etc/souverain/identite/locataires.json:/opt/keycloak/data/import/locataires.json:ro \\'
  fi
  ecrire_fichier /etc/systemd/system/souverain-keycloak.service 0644 <<UNIT
# Écrit par infra/installation (rôle identite). NON VÉRIFIÉ ici (quay.io bloqué). Keycloak n'écoute qu'en https,
# derrière les mandataires de confiance de l'inventaire (E-32).
[Unit]
Description=Keycloak, fournisseur d'identité (SouverainNet)
After=network-online.target
Wants=network-online.target

[Service]
Restart=always
RestartSec=10s
ExecStartPre=-$MOTEUR rm -f souverain-keycloak
ExecStart=$MOTEUR run --rm --pull=never --name souverain-keycloak --network host \\
  --env-file /etc/souverain/secrets/keycloak.env \\
  -e SOUVERAIN_KC_HOTE=$INV_KC_HOTE -e SOUVERAIN_KC_MANDATAIRES=$INV_KC_MANDATAIRES -e DOMAINE_PLATEFORME=$INV_DOMAINE \\
  -v /etc/souverain/identite/keycloak.conf:/opt/keycloak/conf/keycloak.conf:ro \\
  -v /etc/souverain/identite/plateforme.json:/opt/keycloak/data/import/plateforme.json:ro \\
  -v /etc/souverain/identite/visiteurs.json:/opt/keycloak/data/import/visiteurs.json:ro \\$LOCATAIRES_MONTAGE
  -v /etc/souverain/identite/souverainnet-keycloak.jar:/opt/keycloak/providers/souverainnet-keycloak.jar:ro \\
  -v /etc/souverain/identite/tls:/etc/souverain/tls:ro $KC_IMAGE start --import-realm
ExecStop=$MOTEUR stop -t 30 souverain-keycloak

[Install]
WantedBy=multi-user.target
UNIT
  service_converger souverain-keycloak
}

role_identite() {
  a_le_role identite || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle identite dans l'inventaire"
  [ -n "${INV_KC_HOTE:-}" ] || die "$E_INVENTAIRE" "bloc identite absent pour $INV_MACHINE"
  identite_image
  etape identite image identite_tirer
  etape identite fichiers identite_fichiers
  etape identite unite identite_unite
}
