#!/usr/bin/env bash
# Simulation du socle de site (T1-04) : deux socles et le miroir d'images sur un réseau Docker INTERNE (aucune
# route vers Internet), sans aucune grappe. Écarts propres à la simulation : pas de GNSS, de modems SMS ni de
# console hors bande (matériel, AUT-03), miroirs en HTTP (TLS de step-ca sur le banc), DHCP validé sans
# attribution réelle. Usage : simulation.sh creer|detruire — idempotent.
set -euo pipefail
cd "$(dirname "$0")"
RESEAU=souverain-socle
IMAGE=souverain-socle:essai
ZOT=ghcr.io/project-zot/zot-linux-amd64:v2.1.23@sha256:b68f727fe35c1eb45b2ae91519dfb0e33192d69b5104882c3e7809b7146c4a02
BUSYBOX=mirror.gcr.io/library/busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec
detruire() { docker rm -f socle-a socle-b socle-miroir socle-miroir-b socle-client >/dev/null 2>&1 || true; docker network rm "$RESEAU" >/dev/null 2>&1 || true; }
case ${1:-creer} in
  detruire) detruire; echo "socle détruit" ;;
  creer)
    detruire
    docker build -q -t "$IMAGE" . >/dev/null
    docker network create --internal --subnet 10.70.0.0/24 "$RESEAU" >/dev/null
    docker run -d --name socle-a --hostname socle-a --network "$RESEAU" --ip 10.70.0.11 -e SOCLE_PAIR=10.70.0.12 "$IMAGE" >/dev/null
    docker run -d --name socle-b --hostname socle-b --network "$RESEAU" --ip 10.70.0.12 -e SOCLE_PAIR=10.70.0.11 "$IMAGE" >/dev/null
    docker run -d --name socle-miroir --network "$RESEAU" --ip 10.70.0.20 -v "$PWD/zot.json:/etc/zot/config.json:ro" "$ZOT" serve /etc/zot/config.json >/dev/null
    # AUT-01 : un miroir d'images par socle (même contenu), sous le même nom interne.
    docker run -d --name socle-miroir-b --network "$RESEAU" --ip 10.70.0.21 -v "$PWD/zot.json:/etc/zot/config.json:ro" "$ZOT" serve /etc/zot/config.json >/dev/null
    docker run -d --name socle-client --network "$RESEAU" --ip 10.70.0.50 --dns 10.70.0.11 "$IMAGE" client >/dev/null
    for s in socle-a socle-b; do
      until docker logs "$s" 2>&1 | grep -q "socle prêt"; do
        if [ "$(docker inspect -f '{{.State.Running}}' "$s")" != true ]; then docker logs "$s"; exit 1; fi
        sleep 1
      done
    done
    # Approvisionnement du miroir d'images (sur le banc : depuis le lot de reconstruction signé).
    docker pull -q "$BUSYBOX" >/dev/null
    docker save "$BUSYBOX" | docker exec -i socle-a sh -c 'cat > /tmp/busybox.tar'
    for m in 10.70.0.20 10.70.0.21; do
      until docker exec socle-a skopeo copy -q --dest-tls-verify=false docker-archive:/tmp/busybox.tar \
        "docker://$m:5000/library/busybox:1.37.0" 2>/dev/null; do sleep 1; done
    done
    echo "socle créé"
    ;;
  *) echo "usage : $0 creer|detruire" >&2; exit 2 ;;
esac
