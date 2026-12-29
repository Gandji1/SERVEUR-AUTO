#!/usr/bin/env bash
# Rôle « pki » (ADR-11, PKI-01, PKI-07, PKI-10) : step-ca, autorité INTERMÉDIAIRE de la région (certificats de site de 30 jours par
# ACME, validations locales http-01 et tls-alpn-01 seulement : la région isolée renouvelle sans la région mère). Image de
# versions.lock ([step-ca]) PAR EMPREINTE. La configuration est rendue par lib/complements.py (même forme que l'essai
# tests/securite/pki-region-isolee.test.ts).
# CE RÔLE NE FABRIQUE AUCUNE CLÉ (ENG-10) : la racine reste HORS LIGNE (cérémonie, docs/securite/ceremonie-cles.md). Le MOA dépose dans
# /etc/souverain/secrets : pki-racine.pem (certificat de la racine), pki-intermediaire.pem (certificat de l'intermédiaire de la région),
# pki-intermediaire-cle.pem (clé chiffrée de l'intermédiaire), pki-passe (phrase de passe de cette clé). Le rôle REFUSE un intermédiaire
# sans contrainte de noms critique (PKI-01), une chaîne qui ne remonte pas à la racine, une clé qui n'est pas celle du certificat.
# NON VÉRIFIÉ : durée de vie du renouvellement après expiration des identités de nœuds (E-06 §4 : « à vérifier sur la version figée »),
# déverrouillage de la clé par Tang (E-18 §2), module matériel, sauvegarde de la base de l'autorité, alerte d'expiration des certificats
# de site (infra/pki/README.md : source non désignée).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_PKI_UNITES="souverain-pki"
ROLE_PKI_FICHIERS="/etc/systemd/system/souverain-pki.service /etc/souverain/pki/ca.json /etc/souverain/pki/racine.pem /etc/souverain/pki/intermediaire.pem /etc/souverain/pki/intermediaire-cle.pem /etc/souverain/pki/passe"

pki_image() {
  PKI_IMAGE=$(image_figee step-ca "$INV_REGISTRE")
  MOTEUR=$(moteur_conteneurs)
}

pki_tirer() { tirer_image "$MOTEUR" "$PKI_IMAGE"; }

PKI_RACINE=$SECRETS_LOGIQUE/pki-racine.pem
PKI_CERT=$SECRETS_LOGIQUE/pki-intermediaire.pem
PKI_CLE=$SECRETS_LOGIQUE/pki-intermediaire-cle.pem
PKI_PASSE=$SECRETS_LOGIQUE/pki-passe

pki_fichiers_moa() {
  secret_fourni pki-racine.pem "certificat de la racine de PKI (publique, cérémonie hors machine)" >/dev/null
  secret_fourni pki-intermediaire.pem "certificat de l'intermédiaire de la région, signé par la racine" >/dev/null
  secret_fourni pki-intermediaire-cle.pem "clé chiffrée de l'intermédiaire de la région (jamais la clé de la racine)" >/dev/null
  secret_fourni pki-passe "phrase de passe de la clé de l'intermédiaire" >/dev/null
}

# PKI-01 : l'intermédiaire doit porter une contrainte de noms CRITIQUE ; la chaîne remonte à la racine ; la clé correspond au certificat.
pki_controler_chaine() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "contrôlerait : contrainte de noms critique (PKI-01), chaîne jusqu'à la racine, intermédiaire non expiré, clé = certificat (openssl)"
    return 0
  fi
  command -v openssl >/dev/null || die "$E_PREREQUIS" "openssl absent : la chaîne de PKI ne peut pas être contrôlée"
  local racine cert cle passe
  racine=$(chemin "$PKI_RACINE")
  cert=$(chemin "$PKI_CERT")
  cle=$(chemin "$PKI_CLE")
  passe=$(chemin "$PKI_PASSE")
  openssl x509 -in "$cert" -noout -text | grep -A1 'X509v3 Name Constraints' | grep -q critical ||
    die 1 "l'intermédiaire n'a pas de contrainte de noms CRITIQUE (PKI-01) : refusé, il pourrait usurper un site hors de l'écosystème"
  openssl verify -CAfile "$racine" "$cert" >/dev/null 2>&1 || die 1 "le certificat de l'intermédiaire ne remonte pas à la racine déposée"
  openssl x509 -in "$cert" -noout -checkend 0 >/dev/null 2>&1 || die 1 "le certificat de l'intermédiaire est expiré"
  [ "$(openssl x509 -in "$cert" -noout -pubkey | sha256sum)" = "$(openssl pkey -in "$cle" -passin "file:$passe" -pubout 2>/dev/null | sha256sum)" ] ||
    die 1 "la clé de l'intermédiaire ne correspond pas à son certificat (ou la phrase de passe est fausse)"
  journal INFO "chaîne de PKI contrôlée : contrainte critique, racine, validité, clé"
}

pki_configuration() {
  [ -n "$INV_PKI_HOTE" ] || die "$E_INVENTAIRE" "bloc pki absent pour $INV_MACHINE"
  python3 -I "$INSTALL_DIR/lib/complements.py" pki "$INV_PKI_HOTE" "$INV_ADRESSE" | ecrire_fichier /etc/souverain/pki/ca.json 0644
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "installerait racine, intermédiaire, clé chiffrée (0600) et phrase de passe (0600) dans /etc/souverain/pki"
    return 0
  fi
  ecrire_fichier /etc/souverain/pki/racine.pem 0644 <"$(chemin "$PKI_RACINE")"
  ecrire_fichier /etc/souverain/pki/intermediaire.pem 0644 <"$(chemin "$PKI_CERT")"
  ecrire_fichier /etc/souverain/pki/intermediaire-cle.pem 0600 <"$(chemin "$PKI_CLE")"
  ecrire_fichier /etc/souverain/pki/passe 0600 <"$(chemin "$PKI_PASSE")"
  creer_dossier /var/lib/souverain/pki 0700
}

pki_unite() {
  UNITE_PLUS=
  unite_conteneur souverain-pki "Autorité de certification step-ca (intermédiaire de la région)" "$PKI_IMAGE" \
    "--user 0:0 --cap-drop=ALL --read-only --tmpfs /tmp --entrypoint step-ca -v /etc/souverain/pki:/pki:ro -v /var/lib/souverain/pki:/data" \
    /pki/ca.json --password-file /pki/passe
  service_converger souverain-pki
}

pki_verifier() { attendre_http "https://$INV_ADRESSE:9000/health" 200 60 -k; }

role_pki() {
  a_le_role pki || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle pki dans l'inventaire"
  [ -n "${INV_PKI_HOTE:-}" ] || die "$E_INVENTAIRE" "bloc pki absent pour $INV_MACHINE"
  pki_image
  etape pki image pki_tirer
  etape pki fichiers pki_fichiers_moa
  etape pki chaine pki_controler_chaine
  etape pki configuration pki_configuration
  etape pki unite pki_unite
  etape pki verification pki_verifier
}
