#!/usr/bin/env bash
# EXP-05 — pré-production : mini-grappe de TROIS machines (3 serveurs k3s, etcd intégré) qui reproduit la production :
# même version de k3s (versions.lock), même configuration de serveur (lab/banc/k3s-config.yaml, aux écarts Docker près,
# infra/grappe/config-simulation.mjs). À l'essai, les trois machines sont des conteneurs k3d d'une grappe SÉPARÉE.
# ENG-10 : ce script ne crée, ne modifie ni ne détruit jamais la grappe d'essai partagée ni une grappe de production ;
# le nom de la grappe doit finir par « preprod » (ex. SOUVERAIN_PREPROD=c2-preprod).
# Usage : preprod.sh creer|detruire|etat|nom-valide
set -euo pipefail
cd "$(dirname "$0")/../.."
export PATH="$PWD/.outils/bin:$PATH"
NOM=${SOUVERAIN_PREPROD:-souverain-preprod}
# Même image que la production : la version vient de versions.lock ([k3s] version = v1.36.6+k3s1 → tag v1.36.6-k3s1).
VERSION_K3S=$(awk '/^\[k3s\]/ { s = 1; next } /^\[/ { s = 0 } s && $1 == "version" { print $3 }' versions.lock)
IMAGE=mirror.gcr.io/rancher/k3s:${VERSION_K3S/+/-}
# Images système et d'essai : mêmes références que infra/grappe/simulation.sh (un test vérifie qu'elles ne divergent pas).
PAUSE=docker.io/rancher/mirrored-pause:3.10.2
PAUSE_MIROIR=mirror.gcr.io/rancher/mirrored-pause:3.10.2@sha256:f548e0e8e3dc1896ca956272154dde3314e8cc4fde0a57577ee9fa1c63f5baf4
BUSYBOX=docker.io/library/busybox:1.37.0
BUSYBOX_MIROIR=mirror.gcr.io/library/busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec
SYSTEME=(
  "mirror.gcr.io/rancher/mirrored-coredns-coredns:1.14.7@sha256:7efd3c635b03efd68c4e8398fc45f0d993d0e9ab016f72c1cefb0fd6d01aa286=docker.io/rancher/mirrored-coredns-coredns:1.14.7"
  "mirror.gcr.io/rancher/local-path-provisioner:v0.0.37@sha256:e757967a5ec338f6a9b371c5a9688bedaa8c3578ea3dd4db329ea0084be0a86f=docker.io/rancher/local-path-provisioner:v0.0.37"
  "mirror.gcr.io/rancher/mirrored-metrics-server:v0.9.0@sha256:d9862115e7c7881280d3d75ca26bda8ffc0fc213315979575bf23ce9826205c0=docker.io/rancher/mirrored-metrics-server:v0.9.0"
  "mirror.gcr.io/rancher/mirrored-library-busybox:1.37.0@sha256:101b4afd76732482eff9b95cae5f94bcf295e521fbec4e01b69c5421f3f3f3e5=docker.io/rancher/mirrored-library-busybox:1.37.0"
)

# ENG-10 : seul un nom de pré-production est accepté — jamais la grappe d'essai partagée, jamais « prod ».
nom_valide() {
  local n=$1
  [[ $n =~ ^[a-z0-9]([a-z0-9-]{0,40}[a-z0-9])?$ ]] || { echo "nom de grappe invalide : $n" >&2; return 1; }
  [ "$n" != souverain-grappe-essai ] || { echo "refus : grappe d'essai partagée ($n)" >&2; return 1; }
  [[ $n == *preprod ]] || { echo "refus : le nom d'une pré-production finit par « preprod » ($n)" >&2; return 1; }
  [[ ${n//preprod/} != *prod* ]] || { echo "refus : nom évoquant la production ($n)" >&2; return 1; }
}
nom_valide "$NOM"

noeuds() { docker ps --format '{{.Names}}' | grep -E "^k3d-$NOM-server-[0-9]+$" | sort; }
kube() { docker exec "k3d-$NOM-server-0" kubectl "$@"; }
importer() {
  for n in $(noeuds); do
    for _ in $(seq 1 60); do docker exec "$n" ctr -n k8s.io version >/dev/null 2>&1 && break; sleep 2; done
    docker exec "$n" ctr -n k8s.io version >/dev/null
  done
  for ref in "$PAUSE_MIROIR=$PAUSE" "$BUSYBOX_MIROIR=$BUSYBOX" "${SYSTEME[@]}"; do
    miroir=${ref%%=*} local_=${ref#*=}
    docker pull -q "$miroir" >/dev/null
    docker tag "$miroir" "$local_"
    for n in $(noeuds); do
      docker exec "$n" crictl inspecti "$local_" >/dev/null 2>&1 && continue
      docker save "$local_" | docker exec -i "$n" ctr -n k8s.io images import - >/dev/null 2>&1
      docker exec "$n" crictl inspecti "$local_" >/dev/null
    done
  done
}
# Noyau d'essai : runc ne peut pas abaisser oom_score_adj dans un conteneur (« Permission denied ») ; containerd le borne
# alors à sa propre valeur (restrict_oom_score_adj), comme infra/grappe/simulation.sh. Jamais en production. Appliqué une
# fois par machine, redémarrée l'une après l'autre : le quorum etcd (2/3) est conservé.
noyau_essai() {
  for n in $(noeuds); do
    docker exec "$n" test -f /var/lib/rancher/k3s/agent/etc/containerd/config-v3.toml.tmpl && continue
    docker exec "$n" sh -c 'D=/var/lib/rancher/k3s/agent/etc/containerd; sed "/^\[plugins.\x27io.containerd.cri.v1.runtime\x27\]\$/a restrict_oom_score_adj = true" $D/config.toml > $D/config-v3.toml.tmpl'
    docker restart "$n" >/dev/null
    until docker exec "k3d-$NOM-server-0" kubectl get node "$n" --no-headers 2>/dev/null | grep -q " Ready "; do sleep 3; done
  done
}
prets() { kube get nodes --no-headers 2>/dev/null | grep -c ' Ready ' || true; }

case ${1:-etat} in
  nom-valide) echo "nom valide : $NOM" ;;
  creer)
    mkdir -p .outils/preprod
    CONFIG=.outils/preprod/$NOM.yaml
    node infra/grappe/config-simulation.mjs "$CONFIG"
    if k3d cluster list "$NOM" >/dev/null 2>&1; then
      k3d cluster start "$NOM" >/dev/null 2>&1 || true
      for _ in $(seq 1 60); do [ "$(prets)" = 3 ] && break; sleep 3; done
      if [ "$(prets)" != 3 ]; then k3d cluster delete "$NOM" >/dev/null 2>&1 || true; fi
    fi
    if ! k3d cluster list "$NOM" >/dev/null 2>&1; then
      k3d cluster create "$NOM" --servers 3 --agents 0 --image "$IMAGE" --wait --timeout 300s \
        --volume "$PWD/$CONFIG:/etc/rancher/k3s/config.yaml@server:*" >/dev/null
    fi
    importer
    noyau_essai
    for _ in $(seq 1 60); do [ "$(prets)" = 3 ] && break; sleep 3; done
    [ "$(prets)" = 3 ] || { echo "pré-production $NOM : trois machines prêtes attendues" >&2; exit 1; }
    echo "pré-production $NOM prête"
    ;;
  detruire) k3d cluster delete "$NOM" >/dev/null 2>&1 || true; echo "pré-production $NOM détruite" ;;
  etat) k3d cluster list "$NOM" 2>/dev/null || echo "pré-production absente" ;;
  *) echo "usage : $0 creer|detruire|etat|nom-valide" >&2; exit 2 ;;
esac
