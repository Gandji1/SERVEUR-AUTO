#!/usr/bin/env bash
# Rôle « supervision » (ADR-18, OBS-01 à OBS-06, OBS-09, OBS-10) : Prometheus, Alertmanager, Loki, Grafana et deux agents Alloy
# (nœud, journaux) sur une machine, en services systemd. Versions et images : [prometheus] [alertmanager] [loki] [grafana] [alloy] de
# versions.lock, PAR EMPREINTE, tirées du miroir du MOA. Les configurations DÉRIVENT de infra/supervision/ (règles d'alerte,
# tableaux, Loki, Alloy) : seules les adresses du banc (« sup-* ») sont remplacées par la boucle locale et la passerelle SMS de
# l'inventaire (supervision.passerelle_sms, OBS-02). Rien n'est écouté hors de la machine sauf Grafana (adresse de la machine).
# Secrets : mot de passe administrateur de Grafana tiré sur place (jamais d'accès anonyme). Rapport mensuel (OBS-05) : minuterie
# systemd de infra/supervision/systemd/.
# NON VÉRIFIÉ : exécution par systemd et moteur réels ; collecte du disque de l'HÔTE par l'agent Alloy en conteneur (le modèle du
# banc mesure les points de montage visibles : « / » de l'hôte est monté en lecture seule sous /hote) ; agent Alloy sur les AUTRES
# machines (non livré : seule cette machine est collectée) ; sources du TDR §17.1 (onduleur, capteurs du local, exporteur de grappe,
# moteur de remédiation) : non branchées, les jobs du banc sont retirés ; observateur extérieur OBS-03 (autre machine du MOA, autre
# liaison : non installé ici) ; passerelle SMS d'alerte (composant à trancher, SVC-10) ; dossier des journaux d'application
# /var/log/souverain/journaux (producteur : la plateforme, à confirmer).
# shellcheck shell=bash
# shellcheck disable=SC2034

ROLE_SUPERVISION_UNITES="souverain-prometheus souverain-alertmanager souverain-loki souverain-alloy-noeud souverain-alloy-journaux souverain-grafana rapport-mensuel.timer"
ROLE_SUPERVISION_FICHIERS="/etc/systemd/system/souverain-prometheus.service /etc/systemd/system/souverain-alertmanager.service /etc/systemd/system/souverain-loki.service /etc/systemd/system/souverain-alloy-noeud.service /etc/systemd/system/souverain-alloy-journaux.service /etc/systemd/system/souverain-grafana.service /etc/systemd/system/rapport-mensuel.service /etc/systemd/system/rapport-mensuel.timer /etc/souverain/supervision/prometheus/prometheus.yml /etc/souverain/supervision/prometheus/regles/alertes.yml /etc/souverain/supervision/prometheus/regles-autonomie/autonomie.yml /etc/souverain/supervision/alertmanager/alertmanager.yml /etc/souverain/supervision/loki/loki.yml /etc/souverain/supervision/alloy/noeud.alloy /etc/souverain/supervision/alloy/journaux.alloy /etc/souverain/supervision/grafana/provisioning/datasources/sources.yml /etc/souverain/supervision/grafana/provisioning/dashboards/tableaux.yml /usr/local/lib/souverain/supervision/rapport-mensuel.sh /usr/local/lib/souverain/supervision/rapport_mensuel.py /usr/local/lib/souverain/supervision/autonomie.py /usr/local/lib/souverain/supervision/objectifs-classes.json"
SUP=$DEPOT/infra/supervision
SUP_ETC=/etc/souverain/supervision

supervision_images() {
  IMG_PROMETHEUS=$(image_figee prometheus "$INV_REGISTRE")
  IMG_ALERTMANAGER=$(image_figee alertmanager "$INV_REGISTRE")
  IMG_LOKI=$(image_figee loki "$INV_REGISTRE")
  IMG_GRAFANA=$(image_figee grafana "$INV_REGISTRE")
  IMG_ALLOY=$(image_figee alloy "$INV_REGISTRE")
  MOTEUR=$(moteur_conteneurs)
}

supervision_tirer() {
  local i
  for i in "$IMG_PROMETHEUS" "$IMG_ALERTMANAGER" "$IMG_LOKI" "$IMG_GRAFANA" "$IMG_ALLOY"; do tirer_image "$MOTEUR" "$i"; done
}

supervision_secrets() { secret_local grafana-admin 24 hex >/dev/null; }

supervision_dossiers() {
  dossier_proprietaire /var/lib/souverain/supervision/prometheus 65534 0750
  dossier_proprietaire /var/lib/souverain/supervision/alertmanager 65534 0750
  dossier_proprietaire /var/lib/souverain/supervision/loki 10001 0750
  dossier_proprietaire /var/lib/souverain/supervision/grafana 472 0750
  creer_dossier /var/lib/souverain/supervision/alloy-noeud 0750
  creer_dossier /var/lib/souverain/supervision/alloy-journaux 0750
  creer_dossier /var/lib/souverain/rapports 0750
  creer_dossier /var/log/souverain/journaux 0750
}

supervision_configuration() {
  local sms=$INV_SUP_SMS
  [ -n "$sms" ] || die "$E_INVENTAIRE" "bloc supervision absent pour $INV_MACHINE"
  # Prometheus : modèle du banc → cibles de production (voir lib/complements.py).
  python3 -I "$INSTALL_DIR/lib/complements.py" prometheus "$SUP/prometheus/prometheus.yml" "$INV_MACHINE" |
    ecrire_fichier $SUP_ETC/prometheus/prometheus.yml 0644
  copier_depot infra/supervision/prometheus/regles/alertes.yml $SUP_ETC/prometheus/regles/alertes.yml
  copier_depot infra/supervision/prometheus/regles-autonomie/autonomie.yml $SUP_ETC/prometheus/regles-autonomie/autonomie.yml
  # Alertmanager : seul le destinataire hors bande change (OBS-02 : canal SMS du socle, sur son propre réseau).
  modele_contient "$SUP/alertmanager/alertmanager.yml" "url: http://sup-passerelle-sms:8080/alerte"
  sed "s#url: http://sup-passerelle-sms:8080/alerte#url: $sms#" "$SUP/alertmanager/alertmanager.yml" |
    ecrire_fichier $SUP_ETC/alertmanager/alertmanager.yml 0644
  # Loki : écoute limitée à la boucle locale (le modèle écoute partout).
  modele_contient "$SUP/loki/loki.yml" "  http_listen_port: 3100"
  sed 's#^  http_listen_port: 3100#  http_listen_address: 127.0.0.1\n  http_listen_port: 3100#' "$SUP/loki/loki.yml" |
    ecrire_fichier $SUP_ETC/loki/loki.yml 0644
  # Alloy : l'agent de nœud est repris tel quel ; celui des journaux pousse vers Loki sur la boucle locale.
  copier_depot infra/supervision/alloy/noeud.alloy $SUP_ETC/alloy/noeud.alloy
  modele_contient "$SUP/alloy/journaux.alloy" 'url = "http://sup-loki:3100/loki/api/v1/push"'
  sed 's#http://sup-loki:3100#http://127.0.0.1:3100#' "$SUP/alloy/journaux.alloy" | ecrire_fichier $SUP_ETC/alloy/journaux.alloy 0644
  # Grafana : sources sur la boucle locale ; tableaux repris tels quels.
  modele_contient "$SUP/grafana/provisioning/datasources/sources.yml" "url: http://sup-prometheus:9090"
  sed -e 's#http://sup-prometheus:9090#http://127.0.0.1:9090#' -e 's#http://sup-alertmanager:9093#http://127.0.0.1:9093#' \
    "$SUP/grafana/provisioning/datasources/sources.yml" | ecrire_fichier $SUP_ETC/grafana/provisioning/datasources/sources.yml 0644
  copier_depot infra/supervision/grafana/provisioning/dashboards/tableaux.yml $SUP_ETC/grafana/provisioning/dashboards/tableaux.yml
  local t
  for t in "$SUP"/grafana/tableaux/*.json; do copier_depot "infra/supervision/grafana/tableaux/$(basename "$t")" "$SUP_ETC/grafana/tableaux/$(basename "$t")"; done
  # Mot de passe administrateur de Grafana : fichier d'environnement 0600 lu par systemd (le conteneur ne reçoit que la variable).
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "écrirait le fichier d'environnement 0600 du mot de passe administrateur de Grafana (secret généré sur place, non affiché)"
  else
    printf 'GF_SECURITY_ADMIN_PASSWORD=%s\n' "$(cat "$SECRETS/grafana-admin")" | ecrire_fichier /etc/souverain/secrets/grafana-admin.env 0600
  fi
}

supervision_unites() {
  UNITE_PLUS=
  unite_conteneur souverain-prometheus "Prometheus" "$IMG_PROMETHEUS" \
    "--cap-drop=ALL --read-only --tmpfs /tmp --user 65534:65534 -v $SUP_ETC/prometheus:/etc/prometheus:ro -v /var/lib/souverain/supervision/prometheus:/prometheus" \
    --config.file=/etc/prometheus/prometheus.yml --storage.tsdb.path=/prometheus --storage.tsdb.retention.time=1y --web.listen-address=127.0.0.1:9090
  unite_conteneur souverain-alertmanager "Alertmanager" "$IMG_ALERTMANAGER" \
    "--cap-drop=ALL --read-only --tmpfs /tmp --user 65534:65534 -v $SUP_ETC/alertmanager:/etc/alertmanager:ro -v /var/lib/souverain/supervision/alertmanager:/alertmanager" \
    --config.file=/etc/alertmanager/alertmanager.yml --storage.path=/alertmanager --web.listen-address=127.0.0.1:9093 --cluster.listen-address=
  unite_conteneur souverain-loki "Loki (journaux cloisonnés par locataire)" "$IMG_LOKI" \
    "--cap-drop=ALL --read-only --tmpfs /tmp --user 10001:10001 -v $SUP_ETC/loki/loki.yml:/etc/loki/loki.yml:ro -v /var/lib/souverain/supervision/loki:/loki" \
    -config.file=/etc/loki/loki.yml
  unite_conteneur souverain-alloy-noeud "Agent Alloy du nœud" "$IMG_ALLOY" \
    "--cap-drop=ALL --read-only --tmpfs /tmp -v $SUP_ETC/alloy/noeud.alloy:/etc/alloy/config.alloy:ro -v /var/lib/souverain/supervision/alloy-noeud:/var/lib/alloy -v /:/hote:ro,rslave" \
    run --server.http.listen-addr=127.0.0.1:12345 --storage.path=/var/lib/alloy /etc/alloy/config.alloy
  unite_conteneur souverain-alloy-journaux "Agent Alloy des journaux (masquage avant stockage)" "$IMG_ALLOY" \
    "--cap-drop=ALL --read-only --tmpfs /tmp -v $SUP_ETC/alloy/journaux.alloy:/etc/alloy/config.alloy:ro -v /var/lib/souverain/supervision/alloy-journaux:/var/lib/alloy -v /var/log/souverain/journaux:/journaux:ro" \
    run --server.http.listen-addr=127.0.0.1:12346 --storage.path=/var/lib/alloy /etc/alloy/config.alloy
  UNITE_PLUS='EnvironmentFile=/etc/souverain/secrets/grafana-admin.env'
  unite_conteneur souverain-grafana "Grafana" "$IMG_GRAFANA" \
    "--cap-drop=ALL --user 472:472 -e GF_SECURITY_ADMIN_PASSWORD -e GF_SERVER_HTTP_ADDR=$INV_ADRESSE -e GF_AUTH_ANONYMOUS_ENABLED=false -e GF_ANALYTICS_REPORTING_ENABLED=false -e GF_ANALYTICS_CHECK_FOR_UPDATES=false -v $SUP_ETC/grafana/provisioning:/etc/grafana/provisioning:ro -v $SUP_ETC/grafana/tableaux:/var/lib/grafana-tableaux:ro -v /var/lib/souverain/supervision/grafana:/var/lib/grafana"
  UNITE_PLUS=
  local u
  for u in souverain-loki souverain-alertmanager souverain-prometheus souverain-alloy-noeud souverain-alloy-journaux souverain-grafana; do service_converger "$u"; done
}

supervision_rapport() {
  copier_depot infra/supervision/rapport-mensuel.sh /usr/local/lib/souverain/supervision/rapport-mensuel.sh 0755
  copier_depot infra/supervision/rapport_mensuel.py /usr/local/lib/souverain/supervision/rapport_mensuel.py 0644
  copier_depot infra/supervision/autonomie.py /usr/local/lib/souverain/supervision/autonomie.py 0644
  copier_depot infra/supervision/objectifs-classes.json /usr/local/lib/souverain/supervision/objectifs-classes.json 0644
  copier_depot infra/supervision/systemd/rapport-mensuel.service /etc/systemd/system/rapport-mensuel.service
  copier_depot infra/supervision/systemd/rapport-mensuel.timer /etc/systemd/system/rapport-mensuel.timer
  service_converger rapport-mensuel.timer
}

supervision_verifier() {
  attendre_http http://127.0.0.1:9090/-/ready 200 60
  attendre_http http://127.0.0.1:9093/-/ready 200 60
  attendre_http http://127.0.0.1:3100/ready 200 90
  attendre_http "http://$INV_ADRESSE:3000/api/health" 200 90
  attendre_http http://127.0.0.1:12345/-/ready 200 60
  journal ALERTE "agent Alloy seulement sur cette machine ; sources du TDR §17.1 (onduleur, capteurs du local, grappe, remédiation) non branchées (infra/supervision/README.md)"
}

role_supervision() {
  a_le_role supervision || die "$E_USAGE" "la machine $INV_MACHINE n'a pas le rôle supervision dans l'inventaire"
  [ -n "${INV_SUP_SMS:-}" ] || die "$E_INVENTAIRE" "bloc supervision absent pour $INV_MACHINE"
  supervision_images
  etape supervision images supervision_tirer
  etape supervision secrets supervision_secrets
  etape supervision dossiers supervision_dossiers
  etape supervision configuration supervision_configuration
  etape supervision unites supervision_unites
  etape supervision rapport supervision_rapport
  etape supervision verification supervision_verifier
}
