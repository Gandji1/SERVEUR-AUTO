#!/usr/bin/env bash
# SEC-11, E-28, ADR-32 : installe Kyverno (admission) dans la grappe simulée (infra/grappe/simulation.sh).
#
# Le manifeste amont (kyverno/kyverno-1.20.0.yaml) est figé par son empreinte et jamais modifié sur disque ;
# kyverno/rendre.mjs en tire le manifeste installé (images par empreinte de versions.lock, webhook restreint aux
# espaces de locataires, sans service public). Les images sont tirées par empreinte puis importées dans chaque
# nœud par `ctr` : les nœuds k3d n'atteignent aucun registre (infra/platform/images.sh). L'installation elle-même
# n'exige donc aucun accès Internet côté grappe, et Kyverno n'en utilise aucun à l'exécution.
# `installer` pose aussi les politiques (politique-locataires.yaml) : les ConfigMaps de clés et de registres ne
# sont créées que si elles manquent (jamais réécrites : une clé ou un registre déjà posé est conservé), les
# politiques sont appliquées à chaque fois. Sans clé cosign posée (cle-1..3), aucune image n'est admise (échec fermé).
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

# Sépare politique-locataires.yaml : $1 = « ConfigMap » ou « politiques » (tout le reste).
documents() {
  awk -v mode="$1" 'BEGIN{RS="\n---\n"; ORS="\n---\n"} {cm = ($0 ~ /(^|\n)kind: ConfigMap\n/); if ((mode=="ConfigMap") == cm) print}' \
    infra/platform/admission/politique-locataires.yaml
}
politiques() {
  local doc nom
  # ConfigMaps : créées seulement si absentes.
  for nom in souverain-registres-admis souverain-cles-cosign; do
    k -n kube-system get configmap "$nom" >/dev/null 2>&1 && continue
    documents ConfigMap | awk -v n="$nom" 'BEGIN{RS="\n---\n"; ORS="\n"} $0 ~ ("name: " n "\n") {print}' | k create -f - >/dev/null
  done
  documents politiques | k apply --server-side --force-conflicts -f - >/dev/null
  k wait --for=condition=Ready=true imagevalidatingpolicies.policies.kyverno.io/souverain-signatures-images --timeout=120s >/dev/null 2>&1 || true
}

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
    politiques
    echo "Kyverno et politiques d'admission installés"
    ;;
  desinstaller)
    node "$ICI/rendre.mjs" --replicas "$REPLICAS" | k delete -f - --ignore-not-found --wait=false >/dev/null 2>&1 || true
    echo "Kyverno retiré"
    ;;
  etat) k -n "$NS" get deployment 2>/dev/null || echo "Kyverno absent" ;;
  *) echo "usage : $0 installer|desinstaller|etat" >&2; exit 2 ;;
esac
