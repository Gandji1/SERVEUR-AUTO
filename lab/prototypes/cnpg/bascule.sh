#!/usr/bin/env bash
# Prototype T0-07 « bascule de base » (DAT-03, INV-04, TST-20) — à exécuter sur le banc P0 (ENG-07).
# Critère écrit avant l'essai : après arrêt brutal du nœud portant le primaire, sous écritures, toute écriture
# acquittée au client est présente après bascule (perdues = 0) ; essai répété N fois (D27 : 100).
# Critère d'abandon : une seule écriture acquittée perdue → ADR de remplacement (ENG-15).
# NON VÉRIFIÉ ici : les pods ne peuvent pas démarrer dans le conteneur de développement (oom_score_adj refusé).
set -euo pipefail
N=${N:-100}; NS=donnees; CL=pg-mutualisee-1
kubectl apply --server-side -f "$(dirname "$0")/../../../infra/platform/cnpg/cnpg-1.30.2.yaml" >/dev/null
kubectl get ns $NS >/dev/null 2>&1 || kubectl create ns $NS
kubectl apply -f "$(dirname "$0")/../../../infra/platform/cnpg/grappe-mutualisee.yaml"
kubectl -n $NS wait cluster/$CL --for=condition=Ready --timeout=600s
perdues_total=0
for essai in $(seq 1 "$N"); do
  kubectl -n $NS exec $CL-1 -- psql -qAt -c "CREATE TABLE IF NOT EXISTS essai(id bigint PRIMARY KEY)" postgres 2>/dev/null || true
  primaire=$(kubectl -n $NS get cluster $CL -o jsonpath='{.status.currentPrimary}')
  noeud=$(kubectl -n $NS get pod "$primaire" -o jsonpath='{.spec.nodeName}')
  acquittes=$(mktemp)
  ( i=$((essai * 1000000)); while :; do i=$((i+1)); kubectl -n $NS exec svc/$CL-rw -- psql -qAt -c "INSERT INTO essai VALUES ($i)" postgres >/dev/null 2>&1 && echo $i >>"$acquittes"; done ) &
  ecrivain=$!
  sleep 5; virsh destroy "sp0-${noeud#k3s-}" >/dev/null; sleep 20; kill $ecrivain
  kubectl -n $NS wait cluster/$CL --for=condition=Ready --timeout=600s
  presents=$(kubectl -n $NS exec svc/$CL-rw -- psql -qAt -c "SELECT id FROM essai" postgres | sort -n)
  perdues=$(comm -23 <(sort -n "$acquittes") <(echo "$presents") | wc -l)
  echo "essai $essai : acquittées $(wc -l <"$acquittes"), perdues $perdues"
  perdues_total=$((perdues_total + perdues)); virsh start "sp0-${noeud#k3s-}" >/dev/null; rm -f "$acquittes"; sleep 60
done
echo "RÉSULTAT : $N essais, écritures acquittées perdues : $perdues_total"; [ "$perdues_total" -eq 0 ]
