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
# Usage : simulation.sh installer|desinstaller|purger|etat — idempotent.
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
# nœud, et vérifie qu'elle y est résolvable SOUS LES DEUX FORMES que les manifestes emploient : l'étiquette
# (le manifeste amont de l'opérateur désigne ainsi son image) et l'empreinte (le « Cluster » du plan de
# contrôle désigne ainsi la sienne, SEC-11).
#
# Deux pièges, tous deux constatés sur un nœud vierge par la vérification indépendante du 2026-12-02 :
#  - « docker save » par la SEULE empreinte produit une archive sans étiquette (RepoTags nul) ; « ctr import »
#    l'enregistre alors sous un nom inventé (« import-<date>@sha256:… ») et le nœud reste sans image utile.
#    L'archive porte donc les deux références ;
#  - sans « --digests », aucun enregistrement ne porte l'empreinte, et le nœud, qui n'atteint aucun registre,
#    tente un téléchargement et reste en ErrImagePull.
# Les deux noms ne sont posés qu'à partir de l'enregistrement qui porte EXACTEMENT l'empreinte attendue : si
# l'import n'a rien produit de tel, le script échoue au lieu de nommer un contenu non contrôlé.
importer() {
  for ref in "cloudnative-pg=ghcr.io/cloudnative-pg/cloudnative-pg:1.30.2" \
    "postgresql=ghcr.io/cloudnative-pg/postgresql:18.6"; do
    section=${ref%%=*} etiquette=${ref#*=}
    nom=${etiquette%%:*}
    e=$(empreinte "$section")
    [ -n "$e" ] || { echo "empreinte absente de versions.lock : $section" >&2; exit 1; }
    docker pull -q "$nom@$e" >/dev/null
    docker tag "$nom@$e" "$etiquette"
    for n in $(noeuds); do
      if docker exec "$n" crictl inspecti "$etiquette" >/dev/null 2>&1 &&
        docker exec "$n" crictl inspecti "$nom@$e" >/dev/null 2>&1; then
        continue
      fi
      docker save "$etiquette" "$nom@$e" |
        docker exec -i "$n" ctr -n k8s.io images import --digests - >/dev/null 2>&1
      src=$(docker exec "$n" ctr -n k8s.io images ls 2>/dev/null | awk -v e="$e" '$3 == e { print $1; exit }')
      [ -n "$src" ] || { echo "$n : aucune image importée ne porte l'empreinte $e" >&2; exit 1; }
      docker exec "$n" ctr -n k8s.io images tag --force "$src" "$etiquette" >/dev/null
      docker exec "$n" ctr -n k8s.io images tag --force "$src" "$nom@$e" >/dev/null
      docker exec "$n" crictl inspecti "$etiquette" >/dev/null
      docker exec "$n" crictl inspecti "$nom@$e" >/dev/null
    done
  done
}

# Retire les images de l'opérateur et de PostgreSQL de chaque nœud, pour qu'un essai reparte d'un nœud
# vierge : sans cela il réussit sur l'état résiduel d'une exécution précédente et ne détecte plus qu'un
# import est cassé (constat de la vérification du 2026-12-02).
purger() {
  for n in $(noeuds); do
    for img in $(docker exec "$n" ctr -n k8s.io images ls -q 2>/dev/null | grep '^ghcr.io/cloudnative-pg/' || true); do
      docker exec "$n" ctr -n k8s.io images remove "$img" >/dev/null 2>&1 || true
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
  purger) purger; echo "images de l'opérateur et de PostgreSQL retirées des nœuds" ;;
  desinstaller)
    k delete -f - < "$MANIFESTE" --ignore-not-found --wait=false >/dev/null 2>&1 || true
    echo "opérateur CloudNativePG retiré"
    ;;
  etat)
    k -n "$NS" get deployment cnpg-controller-manager 2>/dev/null || echo "opérateur absent"
    ;;
  *) echo "usage : $0 installer|desinstaller|purger|etat" >&2; exit 2 ;;
esac
