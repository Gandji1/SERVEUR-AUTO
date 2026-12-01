#!/usr/bin/env bash
# Simulation de la grappe d'une région (T1-05) : 3 serveurs k3s (etcd intégré, quorum 2/3) derrière un
# équilibreur (rôle de l'adresse virtuelle keepalived, CLU-13). Les serveurs reçoivent la configuration de
# référence lab/banc/k3s-config.yaml, dérivée par config-simulation.mjs avec les seuls écarts propres à Docker
# (jeton, vxlan, simple pile IPv4, cgroup v1), listés dans ce fichier, plus restrict_oom_score_adj (ci-dessous).
# Usage : simulation.sh creer|detruire|etat — idempotent.
set -euo pipefail
cd "$(dirname "$0")/../.."
export PATH="$PWD/.outils/bin:$PATH"
NOM=${SOUVERAIN_GRAPPE:-souverain-grappe-essai}
IMAGE=mirror.gcr.io/rancher/k3s:v1.36.6-k3s1
PAUSE=docker.io/rancher/mirrored-pause:3.10.2
PAUSE_MIROIR=mirror.gcr.io/rancher/mirrored-pause:3.10.2@sha256:f548e0e8e3dc1896ca956272154dde3314e8cc4fde0a57577ee9fa1c63f5baf4
# Image d'essai des pods (injection de secrets, SEC-02).
BUSYBOX=docker.io/library/busybox:1.37.0
BUSYBOX_MIROIR=mirror.gcr.io/library/busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec
# Les nœuds n'atteignent pas Docker Hub : les images (bac à sable, essai), figées par empreinte, sont importées
# depuis le miroir (idempotent). « k3d image import » se dit réussi sans rien importer ici : import par ctr, vérifié.
importer() {
  for ref in "$PAUSE_MIROIR=$PAUSE" "$BUSYBOX_MIROIR=$BUSYBOX"; do
    miroir=${ref%%=*} local_=${ref#*=}
    docker pull -q "$miroir" >/dev/null
    docker tag "$miroir" "$local_"
    for i in 0 1 2; do
      docker exec "k3d-$NOM-server-$i" crictl inspecti "$local_" >/dev/null 2>&1 && continue
      docker save "$local_" | docker exec -i "k3d-$NOM-server-$i" ctr -n k8s.io images import - >/dev/null 2>&1
      docker exec "k3d-$NOM-server-$i" crictl inspecti "$local_" >/dev/null
    done
  done
}
CONFIG=.outils/grappe/$NOM.yaml
case ${1:-etat} in
  creer)
    mkdir -p .outils/grappe
    # La configuration des serveurs est celle du banc (lab/banc/k3s-config.yaml), aux écarts Docker près.
    node infra/grappe/config-simulation.mjs "$CONFIG.neuf"
    if k3d cluster list "$NOM" >/dev/null 2>&1; then
      # Grappe présente : réutilisée si sa configuration est inchangée et ses 3 serveurs prêts ; sinon recréée.
      k3d cluster start "$NOM" >/dev/null 2>&1 || true
      prets=$(docker exec "k3d-$NOM-server-0" kubectl get nodes --no-headers 2>/dev/null | grep -c " Ready " || true)
      if [ "$prets" = 3 ] && cmp -s "$CONFIG" "$CONFIG.neuf"; then rm -f "$CONFIG.neuf"; importer; echo "grappe $NOM présente"; exit 0; fi
      k3d cluster delete "$NOM" >/dev/null 2>&1 || true
    fi
    mv "$CONFIG.neuf" "$CONFIG"
    k3d cluster create "$NOM" --servers 3 --agents 0 --image "$IMAGE" --wait --timeout 300s \
      --volume "$PWD/$CONFIG:/etc/rancher/k3s/config.yaml@server:*" >/dev/null
    importer
    # Noyau d'essai : runc ne peut pas abaisser oom_score_adj dans un conteneur (« Permission denied ») ;
    # containerd le borne alors à sa propre valeur (restrict_oom_score_adj). Jamais en production.
    # Redémarrage un serveur après l'autre : le quorum etcd (2/3) est conservé.
    for i in 0 1 2; do
      n="k3d-$NOM-server-$i"
      docker exec "$n" sh -c 'D=/var/lib/rancher/k3s/agent/etc/containerd; sed "/^\[plugins.\x27io.containerd.cri.v1.runtime\x27\]\$/a restrict_oom_score_adj = true" $D/config.toml > $D/config-v3.toml.tmpl'
      docker restart "$n" >/dev/null
      until docker exec "$n" kubectl get node "$n" --no-headers 2>/dev/null | grep -q " Ready "; do sleep 3; done
    done
    echo "grappe $NOM créée"
    ;;
  detruire) k3d cluster delete "$NOM" >/dev/null 2>&1 || true; echo "grappe $NOM détruite" ;;
  etat) k3d cluster list "$NOM" 2>/dev/null || echo "grappe absente" ;;
  *) echo "usage : $0 creer|detruire|etat" >&2; exit 2 ;;
esac
