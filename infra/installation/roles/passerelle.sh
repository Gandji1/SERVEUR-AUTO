#!/usr/bin/env bash
# Rôle « passerelle » (PKI-07, PKI-08, SEC-10) : Caddy + Coraza + modules figés. L'image est CONSTRUITE par
# infra/passerelle/construire.sh puis déposée et signée dans le registre par la chaîne T2-06 (non livrée) : le MOA
# fournit son dépôt et son EMPREINTE dans l'inventaire ; l'installateur refuse toute étiquette mobile.
# La passerelle démarre sur initial.caddyfile (n'écoute que son administration sur socket 0700 et ne sert rien) ;
# la configuration des sites est GÉNÉRÉE depuis le registre par l'API (jamais écrite ici).
# NON LIVRÉ / NON VÉRIFIÉ : canal d'application de la configuration. Le planificateur de l'API lance
# `kubectl exec -i <pod> -- …` ou `docker exec -i <conteneur> …` (apps/api/src/infra/passerelle-porte.ts) : une
# passerelle exécutée par systemd sur la machine n'est pas atteignable par ce canal. À trancher par le MOA
# (docs/suivi/coordination.md). Mode d'émission des certificats de site : décision B6.
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_PASSERELLE_UNITES="souverain-passerelle"
ROLE_PASSERELLE_FICHIERS="/etc/systemd/system/souverain-passerelle.service /etc/souverain/passerelle/acces-admin.env /etc/souverain/passerelle/portail-clients.env"

passerelle_image() {
  PASSERELLE_REF=$(reference_par_empreinte "$INV_PASSERELLE_IMAGE" "$INV_PASSERELLE_EMPREINTE")
  MOTEUR=$(moteur_conteneurs)
}

passerelle_tirer() { tirer_image "$MOTEUR" "$PASSERELLE_REF"; }

passerelle_dossiers() {
  creer_dossier /var/lib/souverain/passerelle 0700
  creer_dossier /var/log/souverain/passerelle 0750
}

passerelle_unite() {
  ecrire_fichier /etc/systemd/system/souverain-passerelle.service 0644 <<UNIT
# Écrit par infra/installation (rôle passerelle). Image par empreinte ; l'administration de Caddy n'est que sur une
# socket unix de mode 0700 (jamais sur le réseau) ; démarrage sur la dernière configuration valide conservée (PKI-07).
[Unit]
Description=Passerelle HTTPS Caddy + Coraza (SouverainNet)
After=network-online.target
Wants=network-online.target

[Service]
Restart=always
RestartSec=5s
RuntimeDirectory=souverain-passerelle
RuntimeDirectoryMode=0700
ExecStartPre=-$MOTEUR rm -f souverain-passerelle
ExecStart=$MOTEUR run --rm --pull=never --name souverain-passerelle --network host \\
  --cap-drop=ALL --cap-add=NET_BIND_SERVICE --security-opt no-new-privileges \\
  -v /var/lib/souverain/passerelle:/data -v /run/souverain-passerelle:/run/passerelle \\
  -v /var/log/souverain/passerelle:/var/log/passerelle $PASSERELLE_REF
ExecStop=$MOTEUR stop -t 10 souverain-passerelle

[Install]
WantedBy=multi-user.target
UNIT
  service_converger souverain-passerelle
}

# Repère de l'exposition durable du panneau (aucun secret). N'existe que si l'inventaire déclare `acces_admin`.
passerelle_acces_admin() {
  ecrire_fichier /etc/souverain/passerelle/acces-admin.env 0644 <<ENV
# Écrit par infra/installation (rôle passerelle). Le panneau d'administration n'est servi, sur $INV_ACCES_ADMIN_HOTE,
# qu'aux sources de $INV_ACCES_ADMIN_RESEAU (liste blanche de la configuration générée, 403 sinon), avec un certificat de la PKI interne.
PASSERELLE_ACCES_ADMIN_HOTE=$INV_ACCES_ADMIN_HOTE
PASSERELLE_ACCES_ADMIN_RESEAU=$INV_ACCES_ADMIN_RESEAU
ENV
  journal ALERTE "accès administrateur déclaré ($INV_ACCES_ADMIN_HOTE pour $INV_ACCES_ADMIN_RESEAU) : la passerelle ne le sert qu'avec la route du panneau au registre et les variables PASSERELLE_ACCES_ADMIN_* de l'API (rôle plateforme) ; les postes d'administration doivent faire confiance à la racine de la PKI interne"
}

# Repère du lien PUBLIC du portail des clients (aucun secret). N'existe que si l'inventaire déclare `portail_clients`. Contrairement à
# l'accès administrateur : aucune liste blanche de sources, le lien est public ; la configuration générée ne sert sur cet hôte que le
# portail et ses routes d'API (404 pour tout le reste), avec le certificat de l'autorité déclarée.
passerelle_portail_clients() {
  ecrire_fichier /etc/souverain/passerelle/portail-clients.env 0644 <<ENV
# Écrit par infra/installation (rôle passerelle). Le portail des clients est servi, sur $INV_PORTAIL_CLIENTS_HOTE, à toute source :
# la racine donne portail.html et seules les routes d'API du portail passent (jamais la console ni la plateforme, 404 sinon).
PASSERELLE_PORTAIL_CLIENTS_HOTE=$INV_PORTAIL_CLIENTS_HOTE
ENV
  journal ALERTE "portail des clients déclaré (https://$INV_PORTAIL_CLIENTS_HOTE/) : la passerelle ne le sert qu'avec la route du portail au registre et la variable PASSERELLE_PORTAIL_CLIENTS_HOTE de l'API (rôle plateforme) ; le nom doit résoudre vers la passerelle (rôle dns) et obtenir un certificat de l'autorité déclarée (NON VÉRIFIÉ en public)"
}

role_passerelle() {
  a_le_role passerelle || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle passerelle dans l'inventaire"
  [ -n "${INV_PASSERELLE_IMAGE:-}" ] || die "$E_INVENTAIRE" "bloc passerelle absent pour $INV_MACHINE"
  passerelle_image
  etape passerelle image passerelle_tirer
  etape passerelle dossiers passerelle_dossiers
  etape passerelle unite passerelle_unite
  if [ -n "${INV_ACCES_ADMIN_RESEAU:-}" ]; then etape passerelle acces-admin passerelle_acces_admin; fi
  if [ -n "${INV_PORTAIL_CLIENTS_HOTE:-}" ]; then etape passerelle portail-clients passerelle_portail_clients; fi
}
