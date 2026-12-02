#!/usr/bin/env bash
# CLU-18 : installe l'opérateur CloudNativePG (ADR-04) dans la grappe simulée (infra/grappe/simulation.sh),
# pour que le plan de contrôle dispose de sa propre grappe PostgreSQL dédiée.
#
# Le manifeste de l'opérateur est celui publié en amont, figé par son empreinte (cnpg-1.30.2.yaml.sha256) ;
# il n'est jamais modifié sur disque. Les images sont tirées par empreinte de versions.lock, puis importées
# dans chaque nœud par `ctr` : les nœuds k3d n'atteignent aucun registre (même raison que la fonction
# `importer()` de infra/grappe/simulation.sh).
#
# Écart propre à la simulation, jamais en production : le manifeste amont porte
# `imagePullPolicy: Always` sur l'opérateur ; sans registre joignable, le pod resterait en ErrImagePull.
# La politique est donc ramenée à IfNotPresent après application, sur la seule ressource de l'opérateur.
#
# Usage : simulation.sh installer|desinstaller|etat — idempotent.
set -euo pipefail
cd "$(dirname "$0")/../../.."
export PATH="$PWD/.outils/bin:$PATH"
NOM=${SOUVERAIN_GRAPPE:-souverain-grappe-essai}
ICI=infra/platform/cnpg
MANIFESTE=$ICI/cnpg-1.30.2.yaml
NS=cnpg-system

k() { docker exec -i "k3d-$NOM-server-0" kubectl "$@"; }
noeuds() { docker ps --format '{{.Names}}' | grep -E "^k3d-$NOM-(server|agent)-[0-9]+$" | sort; }

# Empreinte d'une image de versions.lock, par le nom de sa section.
empreinte() {
  awk -v s="[$1]" '$0 == s { d = 1; next } d && /^\[/ { exit } d && /^empreinte = sha256:/ { print $3; exit }' versions.lock
}

# Tire l'image par empreinte (versions.lock), l'étiquette comme le manifeste la nomme, l'importe dans chaque
# nœud et vérifie qu'elle y est résolvable SOUS LA FORME QUE LE MANIFESTE EMPLOIE :
#  - « empreinte » pour l'image PostgreSQL, que le « Cluster » du plan de contrôle désigne par son empreinte
#    (SEC-11) : l'archive est donc enregistrée avec « ctr import --digests », sans quoi le nœud, qui n'atteint
#    aucun registre, resterait en ErrImagePull ;
#  - « étiquette » pour l'opérateur, que son manifeste amont désigne par l'étiquette 1.30.2 ; son contenu est
#    tout de même tiré par empreinte sur l'hôte.
importer() {
  for ref in "cloudnative-pg=ghcr.io/cloudnative-pg/cloudnative-pg:1.30.2=etiquette" \
    "postgresql=ghcr.io/cloudnative-pg/postgresql:18.6=empreinte"; do
    section=${ref%%=*} reste=${ref#*=} etiquette=${reste%%=*} forme=${reste##*=}
    nom=${etiquette%%:*}
    e=$(empreinte "$section")
    [ -n "$e" ] || { echo "empreinte absente de versions.lock : $section" >&2; exit 1; }
    [ "$forme" = empreinte ] && attendu="$nom@$e" || attendu="$etiquette"
    docker pull -q "$nom@$e" >/dev/null
    docker tag "$nom@$e" "$etiquette"
    for n in $(noeuds); do
      docker exec "$n" crictl inspecti "$attendu" >/dev/null 2>&1 && continue
      docker save "$nom@$e" | docker exec -i "$n" ctr -n k8s.io images import --digests - >/dev/null 2>&1
      if [ "$forme" = empreinte ]; then
        # L'archive est enregistrée sous son étiquette ; le nom par empreinte n'est créé qu'après avoir
        # CONSTATÉ que l'enregistrement du nœud porte bien l'empreinte attendue. Sans ce nom, le nœud, qui
        # n'atteint aucun registre, tente un téléchargement et reste en ErrImagePull.
        d=$(docker exec "$n" ctr -n k8s.io images ls "name==$etiquette" 2>/dev/null | awk 'NR==2 { print $3 }')
        [ "$d" = "$e" ] || { echo "$n : empreinte importée $d, attendue $e" >&2; exit 1; }
        docker exec "$n" ctr -n k8s.io images tag "$etiquette" "$attendu" >/dev/null 2>&1 || true
      fi
      docker exec "$n" crictl inspecti "$attendu" >/dev/null
    done
  done
}

case ${1:-etat} in
  installer)
    sha256sum -c --quiet "$MANIFESTE.sha256"
    importer
    k apply --server-side --force-conflicts -f - < "$MANIFESTE" >/dev/null
    k -n "$NS" patch deployment cnpg-controller-manager --type=json \
      -p '[{"op":"replace","path":"/spec/template/spec/containers/0/imagePullPolicy","value":"IfNotPresent"}]' >/dev/null
    k -n "$NS" rollout status deployment/cnpg-controller-manager --timeout=300s >/dev/null
    # Le point d'entrée du webhook doit répondre avant toute création de Cluster, sinon l'API la refuse.
    for _ in $(seq 1 60); do
      [ "$(k -n "$NS" get endpoints cnpg-webhook-service -o jsonpath='{.subsets[*].addresses[*].ip}' 2>/dev/null | wc -w)" -ge 1 ] && break
      sleep 2
    done
    echo "opérateur CloudNativePG installé"
    ;;
  desinstaller)
    k delete -f - < "$MANIFESTE" --ignore-not-found --wait=false >/dev/null 2>&1 || true
    echo "opérateur CloudNativePG retiré"
    ;;
  etat)
    k -n "$NS" get deployment cnpg-controller-manager 2>/dev/null || echo "opérateur absent"
    ;;
  *) echo "usage : $0 installer|desinstaller|etat" >&2; exit 2 ;;
esac
