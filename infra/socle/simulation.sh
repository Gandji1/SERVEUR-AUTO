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
# OBS-07 : dépendances des constructions (npm) servies par le registre de paquets de Forgejo (ADR-19), image figée.
FORGEJO=codeberg.org/forgejo/forgejo:17.0.2@sha256:879f4f10a98e3e167b32cde5f7ae3af0163d50bfacf567559a27a0e95a95670c
BUSYBOX=mirror.gcr.io/library/busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec
detruire() { docker rm -f socle-a socle-b socle-miroir socle-miroir-b socle-forgejo socle-client >/dev/null 2>&1 || true; docker network rm "$RESEAU" >/dev/null 2>&1 || true; }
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
    # Registre de dépendances : Forgejo (SQLite, paquets activés), compte de dépôt et jeton créés à chaud, jamais
    # écrits dans le dépôt ; approvisionné depuis l'hôte (sur le banc : lot de reconstruction signé).
    docker run -d --name socle-forgejo --network "$RESEAU" --ip 10.70.0.30 \
      -e FORGEJO__security__INSTALL_LOCK=true -e FORGEJO__database__DB_TYPE=sqlite3 \
      -e FORGEJO__packages__ENABLED=true -e FORGEJO__server__ROOT_URL=http://10.70.0.30:3000/ "$FORGEJO" >/dev/null
    until docker exec socle-forgejo wget -qO- http://127.0.0.1:3000/api/healthz >/dev/null 2>&1; do sleep 2; done
    mdp=$(head -c 24 /dev/urandom | base64 | tr -d '/+=')
    docker exec -u git socle-forgejo forgejo admin user create --username souverain --password "$mdp" \
      --email depot@site.souverain.internal --admin --must-change-password=false >/dev/null
    jeton=$(docker exec -u git socle-forgejo forgejo admin user generate-access-token --username souverain \
      --token-name depot --scopes write:package --raw)
    travail=$(mktemp -d)
    (
      cd "$travail" && npm pack -q ms@2.1.3 >/dev/null
      printf '//10.70.0.30:3000/api/packages/souverain/npm/:_authToken=%s\n' "$jeton" > .npmrc
      env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy npm publish -q ms-2.1.3.tgz --userconfig .npmrc --noproxy=10.70.0.30 \
        --registry http://10.70.0.30:3000/api/packages/souverain/npm/ >/dev/null
    )
    rm -rf "$travail"
    # Dépendance Go : module tiré du proxy public par l'hôte, déposé dans le registre Go de Forgejo.
    zip=$(cd /tmp && GOFLAGS=-mod=mod go mod download -json golang.org/x/text@v0.21.0 | sed -n 's/.*"Zip": "\(.*\)".*/\1/p')
    curl -sf --noproxy '*' -X PUT -H "Authorization: token $jeton" -F "file=@$zip" \
      http://10.70.0.30:3000/api/packages/souverain/go/upload >/dev/null
    echo "socle créé"
    ;;
  *) echo "usage : $0 creer|detruire" >&2; exit 2 ;;
esac
