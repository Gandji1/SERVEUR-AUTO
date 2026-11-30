#!/usr/bin/env bash
# Simulation de la grappe d'une région (T1-05) : 3 serveurs k3s (etcd intégré, quorum 2/3) derrière un
# équilibreur (rôle de l'adresse virtuelle keepalived, CLU-13), avec les réglages de la configuration de
# référence lab/banc/k3s-config.yaml : chiffrement des secrets au repos (SEC-02), 200 pods par nœud et /23 par
# nœud (CLU-14), traefik et servicelb désactivés.
# Écarts propres à la simulation (Docker), documentés et sans effet sur les preuves visées :
#  - flannel « wireguard-native » n'est pas disponible dans un conteneur : vxlan est utilisé ici ;
#  - le noyau de l'environnement d'essai est en cgroup v1 : « fail-cgroupv1=false » (jamais en production).
# Usage : simulation.sh creer|detruire|etat — idempotent.
set -euo pipefail
cd "$(dirname "$0")/../.."
export PATH="$PWD/.outils/bin:$PATH"
NOM=${SOUVERAIN_GRAPPE:-souverain-grappe-essai}
IMAGE=mirror.gcr.io/rancher/k3s:v1.36.6-k3s1
case ${1:-etat} in
  creer)
    if k3d cluster list "$NOM" >/dev/null 2>&1; then
      # Grappe présente : réutilisée si ses 3 serveurs sont prêts ; sinon (redémarrage de l'hôte) recréée.
      k3d cluster start "$NOM" >/dev/null 2>&1 || true
      prets=$(docker exec "k3d-$NOM-server-0" kubectl get nodes --no-headers 2>/dev/null | grep -c " Ready " || true)
      if [ "$prets" = 3 ]; then echo "grappe $NOM présente"; exit 0; fi
      k3d cluster delete "$NOM" >/dev/null 2>&1 || true
    fi
    k3d cluster create "$NOM" --servers 3 --agents 0 --image "$IMAGE" --wait --timeout 300s \
      --k3s-arg "--secrets-encryption@server:*" \
      --k3s-arg "--cluster-cidr=10.42.0.0/16@server:*" \
      --k3s-arg "--service-cidr=10.43.0.0/16@server:*" \
      --k3s-arg "--kube-controller-manager-arg=node-cidr-mask-size-ipv4=23@server:*" \
      --k3s-arg "--kubelet-arg=max-pods=200@server:*" \
      --k3s-arg "--kubelet-arg=fail-cgroupv1=false@server:*" \
      --k3s-arg "--disable=traefik@server:*" \
      --k3s-arg "--disable=servicelb@server:*" >/dev/null
    echo "grappe $NOM créée"
    ;;
  detruire) k3d cluster delete "$NOM" >/dev/null 2>&1 || true; echo "grappe $NOM détruite" ;;
  etat) k3d cluster list "$NOM" 2>/dev/null || echo "grappe absente" ;;
  *) echo "usage : $0 creer|detruire|etat" >&2; exit 2 ;;
esac
