#!/usr/bin/env bash
# DAT-06 : installe l'opérateur MariaDB (ADR-05, versions.lock) dans la grappe simulée, puis la grappe Galera
# mutualisée à trois membres. Manifestes de l'opérateur rendus une fois depuis les archives Helm officielles
# 26.10.2 (empreintes : mariadb-operator-26.10.2.tgz db364a22…, crds 08c35404…), image figée par empreinte,
# contrôlés par manifestes.sha256. Images importées dans les nœuds par infra/platform/images.sh.
# Usage : simulation.sh installer|installer-si-demande <manifeste>…|etat — idempotent.
# `installer-si-demande` n'installe l'opérateur que si un manifeste demande `spec.services.database.engine: mariadb`
# (décision : decider.mjs → mariadbDemandee) ; sinon rien n'est touché dans la grappe.
set -euo pipefail
cd "$(dirname "$0")/../../.."
export PATH="$PWD/.outils/bin:$PATH"
NOM=${SOUVERAIN_GRAPPE:-souverain-grappe-essai}
ICI=infra/platform/mariadb
NS=mariadb-operator
k() { docker exec -i "k3d-$NOM-server-0" kubectl "$@"; }
noeuds() { docker ps --format '{{.Names}}' | grep -E "^k3d-$NOM-(server|agent)-[0-9]+$" | sort; }
# shellcheck source=../images.sh
. infra/platform/images.sh

case ${1:-etat} in
  installer)
    (cd "$ICI" && sha256sum -c --quiet manifestes.sha256)
    importer "mariadb-operator=ghcr.io/mariadb-operator/mariadb-operator:26.10.2" \
      "mariadb-11.8=docker.io/library/mariadb:11.8.10"
    k create namespace "$NS" --dry-run=client -o yaml | k apply -f - >/dev/null
    k apply --server-side --force-conflicts -f - < "$ICI/crds-26.10.2.yaml" >/dev/null
    k -n "$NS" apply --server-side --force-conflicts -f - < "$ICI/operateur-26.10.2.yaml" >/dev/null
    for d in mariadb-operator mariadb-operator-webhook mariadb-operator-cert-controller; do
      k -n "$NS" rollout status "deployment/$d" --timeout=300s >/dev/null
    done
    for _ in $(seq 1 60); do
      [ "$(k -n "$NS" get endpoints mariadb-operator-webhook -o jsonpath='{.subsets[*].addresses[*].ip}' 2>/dev/null | wc -w)" -ge 1 ] && break
      sleep 2
    done
    echo "opérateur MariaDB installé"
    ;;
  installer-si-demande)
    shift
    set +e
    node "$ICI/decider.mjs" "$@"
    decision=$?
    set -e
    case $decision in
      0) "$0" installer ;;
      10) echo "MariaDB non demandée : opérateur non installé" ;;
      *) echo "décision impossible (manifeste illisible) : opérateur non installé" >&2; exit 2 ;;
    esac
    ;;
  etat) k -n "$NS" get deployments 2>/dev/null || echo "opérateur absent" ;;
  *) echo "usage : $0 installer|installer-si-demande <manifeste>…|etat" >&2; exit 2 ;;
esac
