#!/usr/bin/env bash
# Banc d'essai de la supervision (T3-05) : conteneurs Docker réels, images figées par empreinte (mêmes empreintes
# que versions.lock pour Prometheus, Alertmanager, Alloy, Loki). Trois réseaux Docker internes, sans route vers
# Internet : « interne » (système supervisé), « hors-bande » (passerelle SMS d'essai, hors du système supervisé),
# « observateur » (observateur extérieur, autre liaison). Usage : banc.sh creer|detruire — idempotent.
# SUP_CONF : répertoire de configuration (défaut : infra/supervision) ; sert aux essais d'injection de défaut.
set -euo pipefail
ICI="$(cd "$(dirname "$0")" && pwd)"
CONF="$(cd "${SUP_CONF:-$ICI/..}" && pwd)"
PROM=mirror.gcr.io/prom/prometheus:v3.16.0@sha256:e04987641b57704f408e31f6373ba4138ecf27cb4a165d24aabb6c38fddd0f06
AM=mirror.gcr.io/prom/alertmanager:v0.35.1@sha256:4e3d029e69c7f61dd53a2b31a3dc427a2b81736cffca185c0854075e07969e36
ALLOY=mirror.gcr.io/grafana/alloy:v1.22.0@sha256:9acc2529bc1edb7f5b2bd801dd8334ebc80c158e3a9e5526ecd7c9a273d43189
LOKI=mirror.gcr.io/grafana/loki:3.7.11@sha256:4c86f2ad5003304c8da84d29da2279b04eb999d716f8089c88e4fa4a44b0781e
GRAFANA=mirror.gcr.io/grafana/grafana:13.3.2@sha256:81556409ba48b2b922e0adb69a2511337d8ba7578f11962eefa6149a2d815101
BUSYBOX=mirror.gcr.io/library/busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec
PYTHON=mirror.gcr.io/library/python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
CONTENEURS="sup-client sup-prometheus sup-alertmanager sup-noeud sup-site-argent sup-site-bronze sup-passerelle-sms sup-obs-prometheus sup-obs-alertmanager sup-obs-sms sup-loki sup-alloy-journaux sup-grafana sup-capteurs sup-membre-1 sup-membre-2 sup-membre-3 sup-exporteur-grappe"
RESEAUX="sup-interne sup-hors-bande sup-observateur sup-liaison sup-obs-hb"
detruire() {
  # shellcheck disable=SC2086
  docker rm -f $CONTENEURS >/dev/null 2>&1 || true
  for r in $RESEAUX; do docker network rm "$r" >/dev/null 2>&1 || true; done
}
attendre() { # attendre <nom> <url interne> — requête faite par la sonde d'essai (réseaux internes : rien n'est publié)
  local i
  for i in $(seq 1 60); do
    if docker exec sup-client wget -q -O /dev/null "$2" 2>/dev/null; then return 0; fi
    sleep 1
  done
  echo "$1 : pas prêt" >&2; docker logs "$1" 2>&1 | tail -20 >&2; return 1
}
case ${1:-creer} in
  detruire) detruire; echo "banc de supervision détruit" ;;
  creer)
    detruire
    for r in $RESEAUX; do docker network create --internal "$r" >/dev/null; done
    # Sonde d'essai (outil du banc, pas un composant de la plateforme) : interroge les API depuis l'intérieur des
    # réseaux ; elle n'est reliée à aucun réseau « hors-bande ».
    docker run -d --name sup-client --network sup-interne "$BUSYBOX" sleep 86400 >/dev/null
    docker network connect sup-observateur sup-client
    # Système supervisé : nœud (Alloy), deux sites de classes différentes, journaux (Alloy + Loki).
    docker run -d --name sup-noeud --network sup-interne --tmpfs /donnees:rw,size=100m,mode=1777 \
      -v "$CONF/alloy/noeud.alloy:/etc/alloy/config.alloy:ro" "$ALLOY" run \
      --server.http.listen-addr=0.0.0.0:12345 --storage.path=/tmp/alloy /etc/alloy/config.alloy >/dev/null
    for c in argent bronze; do
      docker run -d --name "sup-site-$c" --network sup-interne "$BUSYBOX" sh -c \
        'mkdir -p /www && echo "site_vivant 1" > /www/metrics && exec httpd -f -p 80 -h /www' >/dev/null
    done
    # Sources de mesure d'essai (le banc n'a ni onduleur, ni capteurs de local, ni moteur de remédiation) : « sup-capteurs »
    # sert les métriques attendues par les règles du TDR §17.1 (README) ; l'essai en écrit la valeur par capteur.sh.
    # Les trois « membres » de la grappe d'essai sont de vrais conteneurs ; l'exporteur de grappe compte ceux qui répondent
    # (quorum requis : 2 sur 3). Les valeurs des capteurs sont écrites, pas mesurées : le matériel reste « non vérifié ».
    docker run -d --name sup-capteurs --network sup-interne -v "$ICI/capteur.sh:/capteur.sh:ro" "$BUSYBOX" sh -c \
      'mkdir -p /www && printf "%s\n" "batterie_charge_pourcent{ressource=\"onduleur-1\"} 100" \
      "local_eau_detectee{ressource=\"local-1\"} 0" "local_fumee_detectee{ressource=\"local-1\"} 0" \
      "remediation_disjoncteur_ouvert{ressource=\"region-1\"} 0" > /www/metrics && exec httpd -f -p 80 -h /www' >/dev/null
    for m in 1 2 3; do
      docker run -d --name "sup-membre-$m" --network sup-interne "$BUSYBOX" sh -c \
        'mkdir -p /www && echo ok > /www/index.html && exec httpd -f -p 80 -h /www' >/dev/null
    done
    docker run -d --name sup-exporteur-grappe --network sup-interne "$BUSYBOX" sh -c \
      'mkdir -p /www; httpd -p 80 -h /www; while :; do v=0; for m in sup-membre-1 sup-membre-2 sup-membre-3; do
         wget -q -T 2 -O /dev/null "http://$m/" 2>/dev/null && v=$((v+1)); done
       printf "quorum_membres_vivants{ressource=\"grappe-1\"} %s\nquorum_membres_requis{ressource=\"grappe-1\"} 2\n" "$v" > /www/m.tmp
       mv /www/m.tmp /www/metrics; sleep 5; done' >/dev/null
    # Tableau de bord (ADR-18) : Grafana, sources et tableau provisionnés depuis le dépôt, lecture anonyme (banc seul).
    docker run -d --name sup-grafana --network sup-interne \
      -e GF_AUTH_ANONYMOUS_ENABLED=true -e GF_AUTH_ANONYMOUS_ORG_ROLE=Viewer \
      -e GF_ANALYTICS_REPORTING_ENABLED=false -e GF_ANALYTICS_CHECK_FOR_UPDATES=false \
      -v "$CONF/grafana/provisioning:/etc/grafana/provisioning:ro" \
      -v "$CONF/grafana/tableaux:/var/lib/grafana-tableaux:ro" "$GRAFANA" >/dev/null
    docker run -d --name sup-loki --network sup-interne --tmpfs /loki:rw,mode=1777 \
      -v "$CONF/loki/loki.yml:/etc/loki/loki.yml:ro" "$LOKI" -config.file=/etc/loki/loki.yml >/dev/null
    docker run -d --name sup-alloy-journaux --network sup-interne --tmpfs /journaux:rw,mode=1777 \
      -v "$CONF/alloy/journaux.alloy:/etc/alloy/config.alloy:ro" "$ALLOY" run \
      --server.http.listen-addr=0.0.0.0:12345 --storage.path=/tmp/alloy /etc/alloy/config.alloy >/dev/null
    # Passerelle SMS d'essai : réseau « hors-bande », sans lien avec le système supervisé.
    docker run -d --name sup-passerelle-sms --network sup-hors-bande --tmpfs /recus:rw,mode=1777 \
      -v "$ICI/recepteur.py:/recepteur.py:ro" "$PYTHON" python3 -I /recepteur.py 8080 >/dev/null
    # Supervision principale.
    docker run -d --name sup-alertmanager --network sup-interne \
      -v "$CONF/alertmanager/alertmanager.yml:/etc/alertmanager/alertmanager.yml:ro" "$AM" \
      --config.file=/etc/alertmanager/alertmanager.yml --storage.path=/tmp/am >/dev/null
    docker network connect sup-hors-bande sup-alertmanager
    docker network connect sup-liaison sup-alertmanager
    docker run -d --name sup-prometheus --network sup-interne \
      -v "$CONF/prometheus/prometheus.yml:/etc/prometheus/prometheus.yml:ro" \
      -v "$CONF/prometheus/regles:/etc/prometheus/regles:ro" "$PROM" \
      --config.file=/etc/prometheus/prometheus.yml --storage.tsdb.path=/tmp/prom >/dev/null
    docker network connect sup-liaison sup-prometheus
    # Observateur extérieur : son Prometheus voit le principal par « liaison » ; son Alertmanager et sa passerelle
    # SMS n'ont aucun lien avec l'Alertmanager principal.
    docker run -d --name sup-obs-sms --network sup-obs-hb --tmpfs /recus:rw,mode=1777 \
      -v "$ICI/recepteur.py:/recepteur.py:ro" "$PYTHON" python3 -I /recepteur.py 8080 >/dev/null
    docker run -d --name sup-obs-alertmanager --network sup-obs-hb \
      -v "$CONF/observateur/alertmanager.yml:/etc/alertmanager/alertmanager.yml:ro" "$AM" \
      --config.file=/etc/alertmanager/alertmanager.yml --storage.path=/tmp/am >/dev/null
    docker network connect sup-observateur sup-obs-alertmanager
    docker run -d --name sup-obs-prometheus --network sup-observateur \
      -v "$CONF/observateur/prometheus.yml:/etc/prometheus/prometheus.yml:ro" \
      -v "$CONF/observateur/regles.yml:/etc/prometheus/regles/regles.yml:ro" "$PROM" \
      --config.file=/etc/prometheus/prometheus.yml --storage.tsdb.path=/tmp/prom >/dev/null
    docker network connect sup-liaison sup-obs-prometheus
    attendre sup-prometheus http://sup-prometheus:9090/-/ready
    attendre sup-alertmanager http://sup-alertmanager:9093/-/ready
    attendre sup-obs-prometheus http://sup-obs-prometheus:9090/-/ready
    attendre sup-obs-alertmanager http://sup-obs-alertmanager:9093/-/ready
    attendre sup-loki http://sup-loki:3100/ready
    attendre sup-grafana http://sup-grafana:3000/api/health
    echo "banc de supervision prêt" ;;
  *) echo "usage : banc.sh creer|detruire" >&2; exit 2 ;;
esac
