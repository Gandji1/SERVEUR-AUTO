#!/usr/bin/env bash
# SEC-11, E-28, ADR-32 : installe Kyverno (admission) dans la grappe simulée (infra/grappe/simulation.sh).
#
# Le manifeste amont (kyverno/kyverno-1.20.0.yaml) est figé par son empreinte et jamais modifié sur disque ;
# kyverno/rendre.mjs en tire le manifeste installé (images par empreinte de versions.lock, webhook restreint aux
# espaces de locataires, sans service public). Les images sont tirées par empreinte puis importées dans chaque
# nœud par `ctr` : les nœuds k3d n'atteignent aucun registre (infra/platform/images.sh). L'installation elle-même
# n'exige donc aucun accès Internet côté grappe, et Kyverno n'en utilise aucun à l'exécution.
# Usage : simulation.sh installer|desinstaller|etat — idempotent.
set -euo pipefail
cd "$(dirname "$0")/../../.."
export PATH="$PWD/.outils/bin:$PATH"
NOM=${SOUVERAIN_GRAPPE:-souverain-grappe-essai}
ICI=infra/platform/admission/kyverno
NS=kyverno
REPLICAS=${SOUVERAIN_KYVERNO_REPLICAS:-3}

k() { docker exec -i "k3d-$NOM-server-0" kubectl "$@"; }
noeuds() { docker ps --format '{{.Names}}' | grep -E "^k3d-$NOM-(server|agent)-[0-9]+$" | sort; }

# shellcheck source=../images.sh
. infra/platform/images.sh

case ${1:-etat} in
  installer)
    sha256sum -c --quiet "$ICI/kyverno-1.20.0.yaml.sha256"
    importer "kyverno=ghcr.io/kyverno/kyverno:v1.20.0" "kyverno-pre=ghcr.io/kyverno/kyvernopre:v1.20.0" \
      "kyverno-background=ghcr.io/kyverno/background-controller:v1.20.0" \
      "kyverno-cleanup=ghcr.io/kyverno/cleanup-controller:v1.20.0" \
      "kyverno-reports=ghcr.io/kyverno/reports-controller:v1.20.0"
    node "$ICI/rendre.mjs" --replicas "$REPLICAS" | k apply --server-side --force-conflicts -f - >/dev/null
    for d in kyverno-admission-controller kyverno-background-controller kyverno-cleanup-controller kyverno-reports-controller; do
      k -n "$NS" rollout status "deployment/$d" --timeout=400s >/dev/null
    done
    echo "Kyverno installé"
    ;;
  desinstaller)
    node "$ICI/rendre.mjs" --replicas "$REPLICAS" | k delete -f - --ignore-not-found --wait=false >/dev/null 2>&1 || true
    echo "Kyverno retiré"
    ;;
  etat) k -n "$NS" get deployment 2>/dev/null || echo "Kyverno absent" ;;
  *) echo "usage : $0 installer|desinstaller|etat" >&2; exit 2 ;;
esac
