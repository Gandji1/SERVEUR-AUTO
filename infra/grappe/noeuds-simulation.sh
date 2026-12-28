#!/usr/bin/env bash
# Extension et retrait de machines de la grappe simulée (T3-01 : CLU-05, CLU-06, TST-15). Simulation SEULEMENT :
# chaque « machine » est un conteneur k3s ; aucune preuve matérielle (disques, TPM, effacement) n'en découle.
#
# Ajout : même chaîne que l'inscription réelle (docs/exploitation/noeuds.md) — jeton d'amorçage PROPRE au nœud
# (Secret bootstrap.kubernetes.io/token, 1 h, supprimé dès l'adhésion), étiquette d'identité et teinte de
# non-admission imposées à l'enregistrement par la politique d'admission (CLU-04) ; la teinte n'est levée qu'une
# fois le nœud prêt ET ses images présentes (contrôles d'admission). Étiquettes de zone (CLU-01, CLU-09) et de rôle
# posées par l'administrateur, pas par le kubelet.
# Usage : noeuds-simulation.sh ajouter <nom> <zone> [cle=valeur ...]   (nom : lettres, chiffres, tirets)
#         noeuds-simulation.sh retirer <nom>                           (supprime la machine ; le cordon et la vidange
#                                                                       relèvent de maintenance-noeuds, CLU-05)
# Environnement : SOUVERAIN_GRAPPE (défaut : grappe d'essai partagée — à ne pas modifier : utiliser une grappe privée).
set -euo pipefail
cd "$(dirname "$0")/../.."
export PATH="$PWD/.outils/bin:$PATH"
NOM=${SOUVERAIN_GRAPPE:-souverain-grappe-essai}
IMAGE=mirror.gcr.io/rancher/k3s:v1.36.6-k3s1

k() {
  local s
  for s in 0 1 2; do
    docker exec "k3d-$NOM-server-$s" kubectl --request-timeout=20s "$@" 2>/dev/null && return 0
  done
  return 1
}
machine() { echo "k3d-$1-0"; }

case ${1:-} in
  ajouter)
    n=${2:?nom}; zone=${3:?zone}; shift 3
    [[ $n =~ ^[a-z0-9-]+$ ]] || { echo "nom invalide : $n" >&2; exit 2; }
    [ "$NOM" != souverain-grappe-essai ] || { echo "refus : grappe d'essai partagée, utiliser SOUVERAIN_GRAPPE" >&2; exit 2; }
    debut=$(date +%s)
    ca=$(docker exec "k3d-$NOM-server-0" sha256sum /var/lib/rancher/k3s/server/tls/server-ca.crt | cut -d' ' -f1)
    id=$(LC_ALL=C tr -dc 'a-z' </dev/urandom | head -c 6); sec=$(LC_ALL=C tr -dc 'a-z0-9' </dev/urandom | head -c 16)
    noeud_id=$(LC_ALL=C tr -dc 'a-f0-9' </dev/urandom | head -c 16)
    exp=$(date -u -d '+1 hour' +%Y-%m-%dT%H:%M:%SZ)
    docker exec -i "k3d-$NOM-server-0" kubectl apply -f - >/dev/null <<YAML
apiVersion: v1
kind: Secret
type: bootstrap.kubernetes.io/token
metadata:
  name: bootstrap-token-$id
  namespace: kube-system
  labels: { souverain.internal/noeud: "$noeud_id" }
stringData:
  token-id: "$id"
  token-secret: "$sec"
  expiration: "$exp"
  usage-bootstrap-authentication: "true"
  usage-bootstrap-signing: "true"
  auth-extra-groups: "system:bootstrappers:k3s:default-node-token"
YAML
    k3d node create "$n" --cluster "$NOM" --role agent --token "K10$ca::$id.$sec" --wait=false \
      --k3s-arg --kubelet-arg=fail-cgroupv1=false \
      --k3s-arg "--node-label=souverain.internal/noeud=$noeud_id" \
      --k3s-arg --node-taint=souverain.internal/non-admis=true:NoExecute >/dev/null
    h=$(machine "$n")
    for _ in $(seq 1 90); do k get node "$h" >/dev/null 2>&1 && break; sleep 2; done
    k get node "$h" >/dev/null
    # Usage unique : le jeton est supprimé dès l'adhésion.
    k -n kube-system delete secret "bootstrap-token-$id" --ignore-not-found >/dev/null
    for _ in $(seq 1 90); do k get node "$h" --no-headers | grep -q ' Ready ' && break; sleep 2; done
    k get node "$h" --no-headers | grep -q ' Ready '
    # Admission : les images de la région sont présentes (copiées d'un nœud existant : aucun registre joignable).
    donneur="k3d-$NOM-agent-0"; docker inspect "$donneur" >/dev/null 2>&1 || donneur="k3d-$NOM-server-0"
    for _ in $(seq 1 60); do docker exec "$h" ctr -n k8s.io version >/dev/null 2>&1 && break; sleep 2; done
    docker exec "$donneur" ctr -n k8s.io images export - | docker exec -i "$h" ctr -n k8s.io images import --digests - >/dev/null 2>&1
    k label node "$h" --overwrite "topology.kubernetes.io/zone=$zone" "topology.kubernetes.io/region=${SOUVERAIN_REGION:-mere}" "$@" >/dev/null
    k taint node "$h" souverain.internal/non-admis- >/dev/null
    echo "$h admis en $(( $(date +%s) - debut )) s"
    ;;
  retirer)
    n=${2:?nom}
    k3d node delete "$(machine "$n")" >/dev/null 2>&1 || docker rm -f "$(machine "$n")" >/dev/null 2>&1 || true
    echo "machine $n retirée"
    ;;
  *) echo "usage : $0 ajouter <nom> <zone> [cle=valeur ...] | retirer <nom>" >&2; exit 2 ;;
esac
