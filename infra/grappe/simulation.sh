#!/usr/bin/env bash
# Simulation de la grappe d'une région (T1-05) : 3 serveurs k3s (etcd intégré, quorum 2/3) derrière un
# équilibreur (rôle de l'adresse virtuelle keepalived, CLU-13). Les serveurs reçoivent la configuration de
# référence lab/banc/k3s-config.yaml, dérivée par config-simulation.mjs avec les seuls écarts propres à Docker
# (jeton, vxlan, simple pile IPv4, cgroup v1), listés dans ce fichier, plus restrict_oom_score_adj (ci-dessous).
# Un agent (nœud de travail) reçoit la configuration d'agent du banc. Région simulée : SOUVERAIN_REGION (mere).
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
# Images système de k3s (DNS des pods, stockage local, métriques), figées par empreinte.
SYSTEME=(
  "mirror.gcr.io/rancher/mirrored-coredns-coredns:1.14.7@sha256:7efd3c635b03efd68c4e8398fc45f0d993d0e9ab016f72c1cefb0fd6d01aa286=docker.io/rancher/mirrored-coredns-coredns:1.14.7"
  "mirror.gcr.io/rancher/local-path-provisioner:v0.0.37@sha256:e757967a5ec338f6a9b371c5a9688bedaa8c3578ea3dd4db329ea0084be0a86f=docker.io/rancher/local-path-provisioner:v0.0.37"
  "mirror.gcr.io/rancher/mirrored-metrics-server:v0.9.0@sha256:d9862115e7c7881280d3d75ca26bda8ffc0fc213315979575bf23ce9826205c0=docker.io/rancher/mirrored-metrics-server:v0.9.0"
  # Pod auxiliaire du fournisseur de volumes local-path (kube-system/local-path-config) : sans cette image
  # sur le nœud, aucun volume n'est créé (« create process timeout ») et toute demande de volume reste en
  # attente — ce qui bloque la grappe PostgreSQL dédiée du plan de contrôle (CLU-18).
  "mirror.gcr.io/rancher/mirrored-library-busybox:1.37.0@sha256:101b4afd76732482eff9b95cae5f94bcf295e521fbec4e01b69c5421f3f3f3e5=docker.io/rancher/mirrored-library-busybox:1.37.0"
)
# Les nœuds n'atteignent pas Docker Hub : les images (bac à sable, essai), figées par empreinte, sont importées
# depuis le miroir (idempotent). « k3d image import » se dit réussi sans rien importer ici : import par ctr, vérifié.
noeuds() { docker ps --format '{{.Names}}' | grep -E "^k3d-$NOM-(server|agent)-[0-9]+$" | sort; }
importer() {
  # Après un redémarrage, un nœud peut être encore marqué « Ready » (état périmé) alors que son containerd
  # n'a pas redémarré : l'import échouerait. On attend le containerd de chaque nœud (2 min au plus).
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
# CLU-04 : politique d'admission des nœuds ; exemptés : les serveurs de contrôle et l'agent de la simulation (rejoint
# par le jeton de grappe de k3d, hors inscription).
admission() {
  exemptes=$(noeuds | sed 's/^/"system:node:/; s/$/"/' | paste -sd, -)
  sed "s|@EXEMPTES@|[$exemptes]|" infra/grappe/admission-noeuds.yaml |
    docker exec -i "k3d-$NOM-server-0" kubectl apply -f - >/dev/null
  # CLU-08 : la politique de révocation est toujours appliquée ; la liste elle-même n'est CRÉÉE que si elle
  # manque. L'appliquer la viderait, et une réinstallation effacerait silencieusement les révocations en
  # cours — le plan de contrôle est le seul à écrire son contenu, à chaque cycle de réconciliation.
  awk '/^---$/ { d = 1 } d' infra/grappe/identites-revoquees.yaml |
    docker exec -i "k3d-$NOM-server-0" kubectl apply -f - >/dev/null
  docker exec "k3d-$NOM-server-0" kubectl -n kube-system get configmap souverain-identites-revoquees >/dev/null 2>&1 ||
    awk '/^---$/ { exit } { print }' infra/grappe/identites-revoquees.yaml |
    docker exec -i "k3d-$NOM-server-0" kubectl create -f - >/dev/null
}
# CLU-13 : adresse virtuelle de l'API portée par keepalived, un par serveur (même espace réseau que le serveur).
# Sous-réseau et adresse virtuelle : ceux de la grappe d'essai partagée par défaut ; une grappe PRIVÉE d'un agent
# (SOUVERAIN_GRAPPE=<nom>) en prend d'autres, sinon k3d échoue (« Pool overlaps »).
SOUS_RESEAU=${SOUVERAIN_SOUS_RESEAU:-172.28.0.0/16}
VIP=${SOUVERAIN_VIP:-172.28.0.250}
export SOUVERAIN_VIP=$VIP
vip() {
  docker build -q -t souverain-keepalived:essai infra/grappe/keepalived >/dev/null
  ips=$(for i in 0 1 2; do docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "k3d-$NOM-server-$i"; done)
  for i in 0 1 2; do
    ip=$(echo "$ips" | sed -n "$((i + 1))p")
    pairs=$(echo "$ips" | grep -vx "$ip" | sed 's/^/    /')
    mkdir -p ".outils/grappe/vip-$i"
    awk -v ip="$ip" -v vip="$VIP/16" -v prio="$((150 - i * 10))" -v pairs="$pairs" \
      '{ gsub("@INTERFACE@", "eth0"); gsub("@PRIORITE@", prio); gsub("@IP@", ip); gsub("@VIP@", vip);
         if ($0 ~ /@PAIRS@/) print pairs; else print }' infra/grappe/keepalived/keepalived.conf.modele \
      > ".outils/grappe/vip-$i/keepalived.conf"
    docker rm -f "k3d-$NOM-vip-$i" >/dev/null 2>&1 || true
    docker run -d --name "k3d-$NOM-vip-$i" --network "container:k3d-$NOM-server-$i" --cap-add NET_ADMIN \
      --cap-add NET_RAW --cap-add NET_BROADCAST -v "$PWD/.outils/grappe/vip-$i/keepalived.conf:/etc/keepalived/keepalived.conf:ro" \
      souverain-keepalived:essai >/dev/null
  done
}
CONFIG=.outils/grappe/$NOM.yaml
AGENT=.outils/grappe/$NOM-agent.yaml
REGION=${SOUVERAIN_REGION:-mere}
case ${1:-etat} in
  creer)
    mkdir -p .outils/grappe
    # La configuration des serveurs est celle du banc (lab/banc/k3s-config.yaml), aux écarts Docker près.
    node infra/grappe/config-simulation.mjs "$CONFIG.neuf" "$AGENT.neuf"
    # Grappe listée mais incomplète : réseau Docker disparu (redémarrage de Docker : k3d plante à la création,
    # « nil pointer » dans GetIP) ou conteneur de nœud absent (création interrompue). Irréparable : elle est
    # supprimée, avec ses restes, puis recréée (constats du 2026-12-07).
    presents=$(docker ps -a --format '{{.Names}}' | grep -cE "^k3d-$NOM-(server-[0-2]|agent-0)$" || true)
    if k3d cluster list "$NOM" >/dev/null 2>&1 &&
      { ! docker network inspect "k3d-$NOM" >/dev/null 2>&1 || [ "$presents" != 4 ]; }; then
      k3d cluster delete "$NOM" >/dev/null 2>&1 || true
      docker ps -a --format '{{.Names}}' | grep -E "^k3d-$NOM-" | xargs -r docker rm -f >/dev/null 2>&1 || true
    fi
    if k3d cluster list "$NOM" >/dev/null 2>&1; then
      # Grappe présente : réutilisée si sa configuration est inchangée et ses 3 serveurs prêts ; sinon recréée.
      # Après un redémarrage de Docker, les conteneurs repartent dans le désordre : l'agent (adresse attribuée
      # dynamiquement) peut prendre l'adresse fixe d'un serveur, qui ne redémarre plus (« Address already in
      # use », constat du 2026-12-04). Arrêt puis démarrage ordonné par k3d : serveurs d'abord, agent ensuite.
      if [ "$(noeuds | wc -l)" != 4 ]; then k3d cluster stop "$NOM" >/dev/null 2>&1 || true; fi
      k3d cluster start "$NOM" >/dev/null 2>&1 || true
      # L'agent qui a changé d'adresse échoue au premier démarrage (adresse du nœud périmée) puis repart : il
      # est relancé une fois s'il n'est pas prêt, plutôt que de recréer toute la grappe.
      pret_agent() { docker exec "k3d-$NOM-server-0" kubectl get node "k3d-$NOM-agent-0" --no-headers 2>/dev/null | grep -q " Ready "; }
      for _ in $(seq 1 30); do pret_agent && break; sleep 3; done
      pret_agent || { docker restart "k3d-$NOM-agent-0" >/dev/null; for _ in $(seq 1 40); do pret_agent && break; sleep 3; done; }
      prets=$(docker exec "k3d-$NOM-server-0" kubectl get nodes --no-headers 2>/dev/null | grep -c " Ready " || true)
      if [ "$prets" = 4 ] && cmp -s "$CONFIG" "$CONFIG.neuf" && cmp -s "$AGENT" "$AGENT.neuf"; then
        rm -f "$CONFIG.neuf" "$AGENT.neuf"; importer; admission; vip; echo "grappe $NOM présente"; exit 0
      fi
      k3d cluster delete "$NOM" >/dev/null 2>&1 || true
    fi
    mv "$CONFIG.neuf" "$CONFIG"; mv "$AGENT.neuf" "$AGENT"
    k3d cluster create "$NOM" --servers 3 --agents 1 --image "$IMAGE" --subnet "$SOUS_RESEAU" --wait --timeout "${SOUVERAIN_DELAI_CREATION:-300}s" \
      --volume "$PWD/$CONFIG:/etc/rancher/k3s/config.yaml@server:*" \
      --volume "$PWD/$AGENT:/etc/rancher/k3s/config.yaml@agent:*" >/dev/null
    importer
    # Noyau d'essai : runc ne peut pas abaisser oom_score_adj dans un conteneur (« Permission denied ») ;
    # containerd le borne alors à sa propre valeur (restrict_oom_score_adj). Jamais en production.
    # Redémarrage un serveur après l'autre : le quorum etcd (2/3) est conservé.
    for n in $(noeuds); do
      docker exec "$n" sh -c 'D=/var/lib/rancher/k3s/agent/etc/containerd; sed "/^\[plugins.\x27io.containerd.cri.v1.runtime\x27\]\$/a restrict_oom_score_adj = true" $D/config.toml > $D/config-v3.toml.tmpl'
      docker restart "$n" >/dev/null
      until docker exec "k3d-$NOM-server-0" kubectl get node "$n" --no-headers 2>/dev/null | grep -q " Ready "; do sleep 3; done
    done
    # CLU-01 : les serveurs portent la région et le site déclarés dans infra/grappe/regions.yaml.
    node -e '
      const { parse } = require("yaml");
      const r = parse(require("fs").readFileSync("infra/grappe/regions.yaml", "utf8")).regions.find((x) => x.nom === process.argv[1]);
      if (!r) { console.error("région inconnue : " + process.argv[1]); process.exit(1); }
      r.serveurs.forEach((s, i) => console.log(i, r.nom, s.site));
    ' "$REGION" | while read -r i region site; do
      docker exec "k3d-$NOM-server-0" kubectl label node "k3d-$NOM-server-$i" --overwrite \
        "topology.kubernetes.io/region=$region" "topology.kubernetes.io/zone=$site" >/dev/null
    done
    admission
    vip
    echo "grappe $NOM créée"
    ;;
  detruire) docker rm -f "k3d-$NOM-vip-0" "k3d-$NOM-vip-1" "k3d-$NOM-vip-2" >/dev/null 2>&1 || true; k3d cluster delete "$NOM" >/dev/null 2>&1 || true; echo "grappe $NOM détruite" ;;
  etat) k3d cluster list "$NOM" 2>/dev/null || echo "grappe absente" ;;
  *) echo "usage : $0 creer|detruire|etat" >&2; exit 2 ;;
esac
