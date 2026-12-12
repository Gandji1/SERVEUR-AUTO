#!/usr/bin/env bash
# T2-08 : installe Garage (ADR-07) dans la grappe simulée — image importée dans chaque nœud, manifeste
# appliqué, disposition assignée (une zone par instance, DAT-09). Idempotent.
#
# Les nœuds k3d n'atteignent aucun registre : l'image est tirée par empreinte (versions.lock) sur l'hôte,
# puis importée avec son étiquette ET son empreinte — « docker save » par la seule empreinte produit une
# archive sans étiquette, que ctr enregistre sous un nom inventé (constat du 2026-12-02, CLU-18).
#
# Usage : simulation.sh installer|desinstaller|etat
set -euo pipefail
cd "$(dirname "$0")/../../.."
export PATH="$PWD/.outils/bin:$PATH"
NOM=${SOUVERAIN_GRAPPE:-souverain-grappe-essai}
# Espace de noms réglable (essais parallèles) ; « objets » par défaut.
NS=${SOUVERAIN_NS_OBJETS:-objets}
ETIQUETTE=docker.io/dxflrs/garage:v2.6.0
MIROIR=mirror.gcr.io/dxflrs/garage

k() { docker exec -i "k3d-$NOM-server-1" kubectl "$@"; }
noeuds() { docker ps --format '{{.Names}}' | grep -E "^k3d-$NOM-(server|agent)-[0-9]+$" | sort; }
empreinte() {
  awk '/^\[garage\]/{f=1;next} /^\[/{f=0} f&&$1=="empreinte"{print $3;exit}' versions.lock
}

importer() {
  e=$(empreinte)
  [ -n "$e" ] || { echo "empreinte de garage absente de versions.lock" >&2; exit 1; }
  nom=${ETIQUETTE%%:*}
  docker pull -q "$MIROIR@$e" >/dev/null
  docker tag "$MIROIR@$e" "$ETIQUETTE"
  # Docker refuse une étiquette contenant une empreinte ; « docker save » accepte en revanche la référence
  # par empreinte, résolue par le contenu quel que soit le nom du registre d'où elle vient.
  for n in $(noeuds); do
    docker exec "$n" crictl inspecti "$nom@$e" >/dev/null 2>&1 && continue
    docker save "$ETIQUETTE" "$nom@$e" |
      docker exec -i "$n" ctr -n k8s.io images import --digests - >/dev/null 2>&1
    src=$(docker exec "$n" ctr -n k8s.io images ls 2>/dev/null | awk -v e="$e" '$3 == e { print $1; exit }')
    [ -n "$src" ] || { echo "$n : aucune image importée ne porte l'empreinte $e" >&2; exit 1; }
    docker exec "$n" ctr -n k8s.io images tag --force "$src" "$ETIQUETTE" >/dev/null
    docker exec "$n" ctr -n k8s.io images tag --force "$src" "$nom@$e" >/dev/null
    docker exec "$n" crictl inspecti "$nom@$e" >/dev/null
  done
}

case ${1:-etat} in
  installer)
    importer
    # Secrets tirés au hasard à la première installation et conservés ensuite : les régénérer couperait la
    # réplication entre instances déjà en place.
    mkdir -p .outils/garage
    for s in rpc_secret admin_token metrics_token; do
      [ -f ".outils/garage/$s" ] || openssl rand -hex 32 > ".outils/garage/$s"
    done
    sed -e "s/namespace: objets\b/namespace: $NS/" -e "s/^metadata: { name: objets }/metadata: { name: $NS }/" \
      infra/platform/garage/grappe-objets.yaml | k apply -f - >/dev/null
    # SEC-02 : le Secret est créé ici, jamais versionné.
    { printf 'rpc_secret=%s\n' "$(cat .outils/garage/rpc_secret)"
      printf 'admin_token=%s\n' "$(cat .outils/garage/admin_token)"
      printf 'metrics_token=%s\n' "$(cat .outils/garage/metrics_token)"; } > .outils/garage/secrets.env
    docker cp .outils/garage/secrets.env "k3d-$NOM-server-1:/tmp/garage-secrets.env"
    docker exec "k3d-$NOM-server-1" sh -c "kubectl -n $NS create secret generic garage-secrets \
      --from-env-file=/tmp/garage-secrets.env --dry-run=client -o yaml | kubectl apply -f - >/dev/null; rm -f /tmp/garage-secrets.env"
    for _ in $(seq 1 150); do
      prets=$(k -n "$NS" get pods -l app=garage -o jsonpath='{.items[*].status.phase}' 2>/dev/null |
        tr ' ' '\n' | grep -c '^Running$' || true)
      [ "$prets" = 3 ] && break
      sleep 4
    done
    [ "${prets:-0}" = 3 ] || { echo "les trois instances de Garage ne sont pas prêtes" >&2; exit 1; }
    # Les instances ne se découvrent pas d'elles-mêmes : chacune est présentée aux autres. La découverte
    # par l'API Kubernetes existe, mais elle demande un compte de service et une ressource propre à Garage ;
    # ici la présentation explicite suffit et ne donne aucun droit sur la grappe.
    for i in 1 2; do
      pair=$(docker exec "k3d-$NOM-server-1" kubectl -n "$NS" exec "garage-$i" -- /garage node id -q 2>/dev/null |
        tr -d '\r' | tail -1)
      [ -n "$pair" ] || { echo "identité de garage-$i illisible" >&2; exit 1; }
      # L'adresse annoncée est celle du pod ; elle est remplacée par le nom stable de l'instance.
      docker exec "k3d-$NOM-server-1" kubectl -n "$NS" exec garage-0 -- \
        /garage node connect "${pair%@*}@garage-$i.garage.$NS.svc.cluster.local:3901" >/dev/null 2>&1 || true
    done
    sleep 5

    # DAT-09 : une zone par instance. Sans disposition assignée, Garage n'accepte aucune donnée.
    if ! docker exec "k3d-$NOM-server-1" kubectl -n "$NS" exec garage-0 -- /garage layout show 2>/dev/null |
      grep -q zone-1; then
      i=0
      # Seules les lignes de la section « HEALTHY NODES » comptent : le reste de la sortie répète les mêmes
      # identités (changements en attente), ce qui ferait croire à plus d'instances qu'il n'y en a.
      for id in $(docker exec "k3d-$NOM-server-1" kubectl -n "$NS" exec garage-0 -- /garage status 2>/dev/null |
        awk '/HEALTHY NODES/{d=1;next} /^====/{d=0} d && $1 ~ /^[0-9a-f]{16}$/{print $1}' | sort -u); do
        i=$((i + 1))
        docker exec "k3d-$NOM-server-1" kubectl -n "$NS" exec garage-0 -- \
          /garage layout assign "$id" -z "zone-$i" -c 500M >/dev/null
      done
      [ "$i" = 3 ] || { echo "les trois instances ne se voient pas (vu : $i)" >&2; exit 1; }
      docker exec "k3d-$NOM-server-1" kubectl -n "$NS" exec garage-0 -- /garage layout apply --version 1 >/dev/null
    fi
    echo "Garage installé"
    ;;
  desinstaller) k delete namespace "$NS" --ignore-not-found --wait=false >/dev/null 2>&1 || true; echo "Garage retiré" ;;
  etat) k -n "$NS" get pods -l app=garage 2>/dev/null || echo "Garage absent" ;;
  *) echo "usage : $0 installer|desinstaller|etat" >&2; exit 2 ;;
esac
