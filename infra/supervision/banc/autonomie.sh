#!/usr/bin/env bash
# Banc d'essai de la supervision d'autonomie (T3-06, OBS-09 à OBS-12) : conteneurs Docker réels, réseaux Docker internes (sans route
# vers Internet). Même schéma que banc.sh ; préfixe des conteneurs et réseaux : AUT_PREFIXE (défaut « aut »).
#  - sources : mesures d'environnement et d'énergie ÉCRITES (banc/mesure.sh) ; matériel réel : non vérifié ;
#  - lien-a, lien-b : émulateurs de liaison (banc/lien.py), chacun joint par DEUX réseaux : « -int » (vue de l'intérieur de la région)
#    et « -ext » (vue de l'observateur extérieur) ; iperf-a, iperf-b : serveurs iperf3 des mêmes liaisons ;
#  - sonde-liaisons (intérieur) et obs-sonde-liaisons (observateur) : Alloy (blackbox + fichiers texte) ; debit-int, debit-obs : clients
#    iperf3 réels dont chaque interface est bridée par `tc tbf` (débit de référence connu) ;
#  - prometheus (région), obs-prometheus (observateur) ; journal-audit (PostgreSQL) et grafana (OBS-12).
# Usage : autonomie.sh creer|detruire — idempotent. SUP_CONF : répertoire de configuration (défaut infra/supervision).
# AUT_DONNEES_PROM : volume de données de Prometheus déjà rempli (blocs d'historique d'essai), sinon un volume neuf.
set -euo pipefail
ICI="$(cd "$(dirname "$0")" && pwd)"
CONF="$(cd "${SUP_CONF:-$ICI/..}" && pwd)"
P="${AUT_PREFIXE:-aut}"
PROM=mirror.gcr.io/prom/prometheus:v3.16.0@sha256:e04987641b57704f408e31f6373ba4138ecf27cb4a165d24aabb6c38fddd0f06
ALLOY=mirror.gcr.io/grafana/alloy:v1.22.0@sha256:9acc2529bc1edb7f5b2bd801dd8334ebc80c158e3a9e5526ecd7c9a273d43189
GRAFANA=mirror.gcr.io/grafana/grafana:13.3.2@sha256:81556409ba48b2b922e0adb69a2511337d8ba7578f11962eefa6149a2d815101
BUSYBOX=mirror.gcr.io/library/busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec
PYTHON=mirror.gcr.io/library/python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
# PostgreSQL : l'image figée de versions.lock (ADR-04), comme les essais d'intégration (uuidv7 exige PostgreSQL 18).
RACINE="$(cd "$ICI/../../.." && pwd)"
POSTGRES="$(awk '/^\[postgresql\]/{f=1;next} /^\[/{f=0} f&&$1=="image"{i=$3} f&&$1=="empreinte"{e=$3} END{print i"@"e}' "$RACINE/versions.lock")"
IPERF=souverain-iperf3-banc:essai
CONTENEURS="sources lien-a lien-b iperf-a iperf-b sonde-liaisons obs-sonde-liaisons debit-int debit-obs prometheus obs-prometheus journal-audit grafana client"
RESEAUX="interne obs lien-a-int lien-a-ext lien-b-int lien-b-ext"
VOLUMES="metriques obs-metriques prom-donnees obs-prom-donnees conf-a conf-b"
detruire() {
  for c in $CONTENEURS; do docker rm -f "$P-$c" >/dev/null 2>&1 || true; done
  for r in $RESEAUX; do docker network rm "$P-$r" >/dev/null 2>&1 || true; done
  for v in $VOLUMES; do docker volume rm "$P-$v" >/dev/null 2>&1 || true; done
}
attendre() { # attendre <conteneur> <url> — requête faite par la sonde d'essai, depuis l'intérieur des réseaux
  local i
  for i in $(seq 1 90); do
    if docker exec "$P-client" wget -q -O /dev/null "$2" 2>/dev/null; then return 0; fi
    sleep 1
  done
  echo "$1 : pas prêt" >&2; docker logs "$P-$1" 2>&1 | tail -20 >&2; return 1
}
case ${1:-creer} in
  detruire) detruire; echo "banc d'autonomie détruit" ;;
  creer)
    detruire
    for r in $RESEAUX; do docker network create --internal "$P-$r" >/dev/null; done
    for v in $VOLUMES; do docker volume create "$P-$v" >/dev/null; done
    if [ -n "${AUT_DONNEES_PROM:-}" ]; then docker volume rm "$P-prom-donnees" >/dev/null; docker volume create "$P-prom-donnees" >/dev/null
      docker run --rm -v "$AUT_DONNEES_PROM:/src:ro" -v "$P-prom-donnees:/dst" "$BUSYBOX" sh -c 'cp -a /src/. /dst/ && chmod -R a+rwX /dst'; fi
    # Sonde d'essai : interroge les API depuis l'intérieur (outil du banc, pas un composant de la plateforme).
    docker run -d --name "$P-client" --network "$P-interne" "$BUSYBOX" sleep 86400 >/dev/null
    docker network connect "$P-obs" "$P-client"
    # Mesures d'environnement et d'énergie ÉCRITES : valeurs de départ plausibles d'un site au repos.
    docker run -d --name "$P-sources" --network "$P-interne" --network-alias sup-sources-mesures -v "$ICI/mesure.sh:/mesure.sh:ro" "$BUSYBOX" sh -c \
      'mkdir -p /www && printf "%s\n" \
      "local_temperature_celsius{ressource=\"local-1\"} 24" "local_temperature_seuil_constructeur_celsius{ressource=\"local-1\"} 45" "local_temperature_reference_celsius{ressource=\"local-1\"} 24.5" \
      "local_humidite_pourcent{ressource=\"local-1\"} 45" "local_eau_detectee{ressource=\"local-1\"} 0" \
      "local_fumee_detectee{ressource=\"local-1\"} 0" "local_porte_ouverte{ressource=\"local-1\"} 0" \
      "climatisation_unite_en_marche{ressource=\"local-1\",unite=\"a\"} 1" "climatisation_unite_en_marche{ressource=\"local-1\",unite=\"b\"} 0" \
      "energie_produite_watts{ressource=\"site-1\"} 3000" "energie_consommee_watts{ressource=\"site-1\"} 2000" \
      "energie_consommee_reference_watts{ressource=\"site-1\"} 2020" \
      "energie_produite_wh_total{ressource=\"site-1\"} 1000000" "energie_consommee_wh_total{ressource=\"site-1\"} 800000" \
      "batterie_charge_pourcent{ressource=\"batteries-1\"} 100" "batterie_charge_reference_pourcent{ressource=\"batteries-1\"} 99" \
      "batterie_tension_volts{ressource=\"batteries-1\"} 52" "batterie_courant_amperes{ressource=\"batteries-1\"} 10" \
      "batterie_etat_sante_pourcent{ressource=\"batteries-1\"} 90" "batterie_capacite_nominale_wh{ressource=\"batteries-1\"} 100000" \
      "onduleur_sur_batterie{ressource=\"onduleur-1\"} 0" "onduleur_charge_pourcent{ressource=\"onduleur-1\"} 40" \
      "onduleur_autonomie_restante_secondes{ressource=\"onduleur-1\"} 86000" "onduleur_alarme{ressource=\"onduleur-1\"} 0" \
      "groupe_electrogene_en_marche{ressource=\"groupe-1\"} 0" "groupe_electrogene_niveau_carburant_pourcent{ressource=\"groupe-1\"} 80" \
      "groupe_electrogene_autonomie_carburant_heures{ressource=\"groupe-1\"} 60" "groupe_electrogene_dernier_essai_mensuel_succes{ressource=\"groupe-1\"} 1" \
      > /www/metrics && exec httpd -f -p 80 -h /www' >/dev/null
    # Liaisons : émulateur HTTP (délai, coupures) et serveur iperf3 par opérateur, joints par la vue intérieure ET la vue extérieure.
    for l in a b; do
      docker run -d --name "$P-lien-$l" --network "$P-lien-$l-int" --network-alias "lien-$l" -v "$ICI/lien.py:/lien.py:ro" -v "$P-conf-$l:/conf" \
        "$PYTHON" python3 -I /lien.py >/dev/null
      docker network connect --alias "lien-$l" "$P-lien-$l-ext" "$P-lien-$l"
      docker run -d --name "$P-iperf-$l" --network "$P-lien-$l-int" --network-alias "iperf-$l" "$IPERF" iperf3 -s >/dev/null
      docker network connect --alias "iperf-$l" "$P-lien-$l-ext" "$P-iperf-$l"
    done
    # Clients iperf3 : une interface par liaison, bridée ensuite par `tc` (essai) ; NET_ADMIN pour tc seulement.
    docker run -d --name "$P-debit-int" --network "$P-lien-a-int" --cap-add NET_ADMIN -v "$P-metriques:/metriques" "$IPERF" sleep 86400 >/dev/null
    docker network connect "$P-lien-b-int" "$P-debit-int"
    docker run -d --name "$P-debit-obs" --network "$P-lien-a-ext" --cap-add NET_ADMIN -v "$P-obs-metriques:/metriques" "$IPERF" sleep 86400 >/dev/null
    docker network connect "$P-lien-b-ext" "$P-debit-obs"
    # Sondes de liaison (Alloy) : intérieur et observateur extérieur.
    docker run -d --name "$P-sonde-liaisons" --network "$P-interne" --network-alias sup-sonde-liaisons \
      -v "$CONF/alloy/liaisons-interieur.alloy:/etc/alloy/config.alloy:ro" -v "$P-metriques:/metriques:ro" "$ALLOY" run \
      --server.http.listen-addr=0.0.0.0:12345 --storage.path=/tmp/alloy /etc/alloy/config.alloy >/dev/null
    docker network connect "$P-lien-a-int" "$P-sonde-liaisons"; docker network connect "$P-lien-b-int" "$P-sonde-liaisons"
    docker run -d --name "$P-obs-sonde-liaisons" --network "$P-obs" --network-alias sup-obs-sonde-liaisons \
      -v "$CONF/alloy/liaisons-observateur.alloy:/etc/alloy/config.alloy:ro" -v "$P-obs-metriques:/metriques:ro" "$ALLOY" run \
      --server.http.listen-addr=0.0.0.0:12345 --storage.path=/tmp/alloy /etc/alloy/config.alloy >/dev/null
    docker network connect "$P-lien-a-ext" "$P-obs-sonde-liaisons"; docker network connect "$P-lien-b-ext" "$P-obs-sonde-liaisons"
    # Prometheus de la région (conservation 1 an, OBS-09) et Prometheus de l'observateur (autre réseau, autre stockage).
    docker run -d --name "$P-prometheus" --network "$P-interne" --network-alias sup-prometheus --user root \
      -v "$CONF/prometheus/banc-autonomie.yml:/etc/prometheus/prometheus.yml:ro" -v "$CONF/prometheus/scrape:/etc/prometheus/scrape:ro" \
      -v "$CONF/prometheus/regles-autonomie:/etc/prometheus/regles-autonomie:ro" -v "$P-prom-donnees:/prometheus" "$PROM" \
      --config.file=/etc/prometheus/prometheus.yml --storage.tsdb.path=/prometheus --storage.tsdb.retention.time=1y >/dev/null
    docker run -d --name "$P-obs-prometheus" --network "$P-obs" --network-alias sup-obs-prometheus \
      -v "$CONF/observateur/banc-autonomie.yml:/etc/prometheus/prometheus.yml:ro" -v "$CONF/observateur/scrape:/etc/prometheus/scrape:ro" \
      -v "$CONF/prometheus/regles-autonomie:/etc/prometheus/regles-autonomie:ro" -v "$P-obs-prom-donnees:/prometheus" "$PROM" \
      --config.file=/etc/prometheus/prometheus.yml --storage.tsdb.path=/prometheus --storage.tsdb.retention.time=1y >/dev/null
    # Journal d'audit (OBS-12) : PostgreSQL réel, joignable depuis l'hôte (port publié sur le réseau par défaut) et par Grafana.
    docker run -d --name "$P-journal-audit" -p 127.0.0.1::5432 "$POSTGRES" bash -c \
      'echo essai-banc > /tmp/pw && initdb -D /tmp/d -U postgres --encoding=UTF8 --locale=C --auth-local=trust --auth-host=scram-sha-256 --pwfile=/tmp/pw >/dev/null && echo "host all all 0.0.0.0/0 scram-sha-256" >> /tmp/d/pg_hba.conf && exec postgres -D /tmp/d -c listen_addresses="*" -c timezone=UTC -c cluster_name=souverain-essai' >/dev/null
    for i in $(seq 1 60); do docker exec "$P-journal-audit" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 && break; sleep 1; done
    docker exec "$P-journal-audit" psql -U postgres -q -c 'CREATE DATABASE souverain' >/dev/null
    docker network connect --alias sup-journal-audit "$P-interne" "$P-journal-audit"
    docker run -d --name "$P-grafana" --network "$P-interne" --network-alias sup-grafana \
      -e GF_AUTH_ANONYMOUS_ENABLED=true -e GF_AUTH_ANONYMOUS_ORG_ROLE=Viewer \
      -e GF_ANALYTICS_REPORTING_ENABLED=false -e GF_ANALYTICS_CHECK_FOR_UPDATES=false \
      -e GRAFANA_AUDIT_PASSWORD="${GRAFANA_AUDIT_PASSWORD:-essai-lecteur}" \
      -v "$CONF/grafana/provisioning/datasources/sources.yml:/etc/grafana/provisioning/datasources/sources.yml:ro" \
      -v "$CONF/grafana/provisioning-journal-audit/datasources/journal-audit.yml:/etc/grafana/provisioning/datasources/journal-audit.yml:ro" \
      -v "$CONF/grafana/provisioning/dashboards/tableaux.yml:/etc/grafana/provisioning/dashboards/tableaux.yml:ro" \
      -v "$CONF/grafana/tableaux:/var/lib/grafana-tableaux:ro" "$GRAFANA" >/dev/null
    attendre prometheus "http://sup-prometheus:9090/-/ready"
    attendre obs-prometheus "http://sup-obs-prometheus:9090/-/ready"
    attendre grafana "http://sup-grafana:3000/api/health"
    echo "banc d'autonomie prêt" ;;
  *) echo "usage : autonomie.sh creer|detruire" >&2; exit 2 ;;
esac
