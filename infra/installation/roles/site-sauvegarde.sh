#!/usr/bin/env bash
# Rôle « site-sauvegarde » (BAK-05, E-25 §3 et §8, ADR-17, ADR-42) : la machine de sauvegarde, HORS GRAPPE (autre site). Pose ce que les
# décisions fixent et que versions.lock permet :
#   - instantanés ZFS HORAIRES sous « hold », conservés 35 jours, purge par le seul compte de purge (infra/backup/zfs-*) ;
#   - comptes locaux sauv-instantanes et sauv-purge et leur délégation `zfs allow` (aucune identité de la grappe n'a de droit ZFS) ;
#   - Garage à UN nœud sur ZFS (ADR-42 : S3 du site ; image de [garage], replication_factor 1, secrets tirés sur place) ;
#   - minuteries et scripts de infra/backup/ copiés tels quels.
# L'installateur ne crée, ne partitionne ni ne formate jamais un pool ZFS (TDR §5.3 : « ZFS, capacité selon §16.4 ») : le MOA le prépare
# et déclare les jeux de données dans l'inventaire (site_sauvegarde.zfs_jeux) ; le rôle REFUSE un jeu de données absent ou un ZFS absent.
# Les paquets ZFS ne sont pas dans versions.lock : comme le moteur de conteneurs (B7), ils sont un prérequis du MOA.
# NON INSTALLÉ, DÉCISION DU MOA (ENG-11, docs/suivi/coordination.md) : le dépôt restic « en ajout seul » (rest-server, hors versions.lock
# et hors ADR ; ou restic sur le S3 de Garage, que E-25 §3 désigne : les deux ne sont pas conciliés) et le binaire restic de la purge
# (seule l'IMAGE de restic est figée). Si l'inventaire déclare site_sauvegarde.depot_restic, la minuterie de purge restic (86 jours
# depuis l'ARRIVÉE, E-25) est installée, à condition que `restic` soit présent : sinon le rôle refuse (code 8).
# NON VÉRIFIÉ : ZFS réel (instantanés, hold, délégation), systemd réel, clés d'écriture de Garage sans droit de suppression (E-25 §3 :
# à établir), copie déconnectée hebdomadaire (BAK-05 : matériel et exploitation), liaison ≥ 1 Gbit/s, source de temps du site (socle réduit).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_SITE_SAUVEGARDE_UNITES="souverain-garage-site zfs-instantanes-creer.timer zfs-instantanes-purger.timer purge-restic.timer"
ROLE_SITE_SAUVEGARDE_FICHIERS="/etc/systemd/system/souverain-garage-site.service /etc/souverain/site-sauvegarde/garage.toml /etc/souverain/sauvegarde-site.env /usr/local/lib/souverain/backup/zfs-instantanes.sh /usr/local/lib/souverain/backup/zfs-delegation.sh /usr/local/lib/souverain/backup/purge_restic.py /etc/systemd/system/zfs-instantanes-creer.service /etc/systemd/system/zfs-instantanes-creer.timer /etc/systemd/system/zfs-instantanes-purger.service /etc/systemd/system/zfs-instantanes-purger.timer /etc/systemd/system/purge-restic.service /etc/systemd/system/purge-restic.timer"

site_image() {
  SITE_IMAGE=$(image_figee garage "$INV_REGISTRE")
  SITE_ECOUTE=${INV_SITE_ECOUTE:-$INV_ADRESSE}
  MOTEUR=$(moteur_conteneurs)
}

site_tirer() { tirer_image "$MOTEUR" "$SITE_IMAGE"; }

site_prerequis() {
  local ds
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "contrôlerait que zfs est présent et que les jeux de données existent : $INV_SITE_JEUX (le MOA les prépare ; rien n'est créé ni formaté)"
    journal SIMULER "contrôlerait que $INV_SITE_GARAGE est un dossier de données déjà monté"
    return 0
  fi
  if [ -n "$RACINE" ]; then journal ALERTE "ZFS et jeux de données non contrôlés (arborescence d'essai)"; return 0; fi
  command -v zfs >/dev/null || die "$E_PREREQUIS" "zfs absent : les paquets ZFS ne sont pas figés dans versions.lock, le MOA prépare la machine et le pool (TDR §5.3)"
  for ds in $INV_SITE_JEUX; do
    zfs list -H -o name "$ds" >/dev/null 2>&1 || die "$E_PREREQUIS" "jeu de données ZFS absent : $ds (le MOA le crée ; l'installateur ne formate rien)"
  done
  [ -d "$INV_SITE_GARAGE" ] || die "$E_PREREQUIS" "dossier de données de Garage absent : $INV_SITE_GARAGE (jeu de données ZFS monté, préparé par le MOA)"
}

site_comptes() {
  compte_systeme sauv-instantanes
  compte_systeme sauv-purge
}

site_scripts() {
  copier_depot infra/backup/zfs-instantanes.sh /usr/local/lib/souverain/backup/zfs-instantanes.sh 0755
  copier_depot infra/backup/zfs-delegation.sh /usr/local/lib/souverain/backup/zfs-delegation.sh 0755
  copier_depot infra/backup/purge_restic.py /usr/local/lib/souverain/backup/purge_restic.py 0644
  {
    printf '# Écrit par infra/installation (rôle site-sauvegarde). Aucune valeur par défaut : absent ou vide = échec des services (BAK-05).\n'
    printf 'SOUVERAIN_ZFS_DATASETS=%s\n' "$INV_SITE_JEUX"
    if [ -n "${INV_SITE_DEPOT_RESTIC:-}" ]; then printf 'SOUVERAIN_RESTIC_DEPOT=%s\n' "$INV_SITE_DEPOT_RESTIC"; fi
  } | ecrire_fichier /etc/souverain/sauvegarde-site.env 0640
}

site_delegation() {
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "appliquerait zfs-delegation.sh sur $INV_SITE_JEUX : sauv-instantanes (snapshot, hold, mount), sauv-purge (release, destroy, mount), aucun droit pour la grappe"
    return 0
  fi
  if [ -n "$RACINE" ]; then journal ALERTE "délégation ZFS non appliquée (arborescence d'essai)"; return 0; fi
  # shellcheck disable=SC2086
  "$(chemin /usr/local/lib/souverain/backup/zfs-delegation.sh)" $INV_SITE_JEUX >/dev/null
  journal INFO "délégation ZFS posée sur : $INV_SITE_JEUX"
}

site_minuteries() {
  local f
  for f in zfs-instantanes-creer zfs-instantanes-purger; do
    copier_depot "infra/backup/$f.service" "/etc/systemd/system/$f.service"
    copier_depot "infra/backup/$f.timer" "/etc/systemd/system/$f.timer"
    service_converger "$f.timer"
  done
  if [ -n "${INV_SITE_DEPOT_RESTIC:-}" ]; then
    if [ "$SIMULER" != 1 ] && [ -z "$RACINE" ] && ! command -v restic >/dev/null; then
      die "$E_PREREQUIS" "restic absent : la purge restic du site en a besoin et seule son IMAGE est figée dans versions.lock ([restic]) ; fournir le binaire est une décision du MOA (docs/suivi/coordination.md)"
    fi
    copier_depot infra/backup/purge-restic.service /etc/systemd/system/purge-restic.service
    copier_depot infra/backup/purge-restic.timer /etc/systemd/system/purge-restic.timer
    service_converger purge-restic.timer
  else
    journal ALERTE "aucun dépôt restic déclaré (site_sauvegarde.depot_restic) : purge restic non installée ; le dépôt en ajout seul (rest-server) n'est pas installé non plus, composant hors versions.lock (décision du MOA)"
  fi
}

site_garage_configuration() {
  secret_local garage-site-rpc 32 hex >/dev/null
  secret_local garage-site-admin 32 hex >/dev/null
  secret_local garage-site-metriques 32 hex >/dev/null
  ecrire_fichier /etc/souverain/site-sauvegarde/garage.toml 0644 <<TOML
# Écrit par infra/installation (rôle site-sauvegarde) : Garage à UN nœud (ADR-42). Les jetons sont des fichiers, jamais des valeurs.
metadata_dir = "/data/meta"
data_dir = "/data/data"
db_engine = "sqlite"
# E-17 §2 : une écriture n'est acquittée qu'une fois sur disque.
metadata_fsync = true
data_fsync = true
# Un seul nœud : pas de réplication (la durabilité vient des instantanés ZFS horaires, BAK-05).
replication_factor = 1
consistency_mode = "consistent"
rpc_bind_addr = "127.0.0.1:3901"
rpc_secret_file = "/run/secrets/rpc"

[s3_api]
s3_region = "souverain"
api_bind_addr = "$SITE_ECOUTE:3900"
root_domain = ".s3.site.souverain.internal"

[admin]
api_bind_addr = "127.0.0.1:3903"
admin_token_file = "/run/secrets/admin"
metrics_token_file = "/run/secrets/metriques"
TOML
}

site_garage_unite() {
  UNITE_PLUS=
  unite_conteneur souverain-garage-site "Garage du site de sauvegarde (un nœud)" "$SITE_IMAGE" \
    "--cap-drop=ALL --read-only --tmpfs /tmp -v /etc/souverain/site-sauvegarde/garage.toml:/etc/garage.toml:ro -v $INV_SITE_GARAGE:/data -v $SECRETS_LOGIQUE/garage-site-rpc:/run/secrets/rpc:ro -v $SECRETS_LOGIQUE/garage-site-admin:/run/secrets/admin:ro -v $SECRETS_LOGIQUE/garage-site-metriques:/run/secrets/metriques:ro" \
    /garage server
  service_converger souverain-garage-site
}

site_garage_disposition() {
  local id statut version
  if [ "$SIMULER" = 1 ]; then journal SIMULER "assignerait le nœud unique à la zone « site » (capacité $INV_SITE_CAPACITE) et appliquerait la disposition (garage layout)"; return 0; fi
  if ! systemd_actif; then journal ALERTE "pas de systemd actif : disposition de Garage non posée"; return 0; fi
  local t=0
  until id=$("$MOTEUR" exec souverain-garage-site /garage node id -q 2>/dev/null | tr -d '\r' | tail -n 1 | cut -c1-16) && [[ "$id" =~ ^[0-9a-f]{16}$ ]]; do
    t=$((t + 2))
    [ "$t" -le 60 ] || die 1 "Garage du site ne répond pas (journalctl -u souverain-garage-site)"
    sleep 2
  done
  statut=$("$MOTEUR" exec souverain-garage-site /garage status 2>/dev/null | tr -d '\r')
  if grep -q 'NO ROLE ASSIGNED' <<<"$statut"; then
    "$MOTEUR" exec souverain-garage-site /garage layout assign "$id" -z site -c "$INV_SITE_CAPACITE" >/dev/null
    version=$("$MOTEUR" exec souverain-garage-site /garage layout show 2>/dev/null | sed -n 's/^Current cluster layout version: *//p' | tr -d '\r')
    "$MOTEUR" exec souverain-garage-site /garage layout apply --version "$((${version:-0} + 1))" >/dev/null
    journal INFO "disposition de Garage du site appliquée (zone site, capacité $INV_SITE_CAPACITE)"
  else
    journal INFO "disposition de Garage du site déjà en place : inchangée"
  fi
}

site_verifier() {
  attendre_http http://127.0.0.1:3903/health 200 90
  journal ALERTE "NON VÉRIFIÉ : ZFS réel, clés d'écriture de Garage sans droit de suppression (E-25 §3), dépôt restic en ajout seul (décision du MOA), copie déconnectée hebdomadaire"
}

role_site_sauvegarde() {
  a_le_role site-sauvegarde || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle site-sauvegarde dans l'inventaire"
  [ -n "${INV_SITE_JEUX:-}" ] || die "$E_INVENTAIRE" "bloc site_sauvegarde absent pour $INV_MACHINE"
  site_image
  etape site-sauvegarde image site_tirer
  etape site-sauvegarde prerequis site_prerequis
  etape site-sauvegarde comptes site_comptes
  etape site-sauvegarde scripts site_scripts
  etape site-sauvegarde delegation site_delegation
  etape site-sauvegarde minuteries site_minuteries
  etape site-sauvegarde garage-configuration site_garage_configuration
  etape site-sauvegarde garage-unite site_garage_unite
  etape site-sauvegarde garage-disposition site_garage_disposition
  etape site-sauvegarde verification site_verifier
}
