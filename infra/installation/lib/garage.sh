#!/usr/bin/env bash
# Disposition de Garage (DAT-09) : présentation mutuelle des instances, une zone physique par instance (celle de la
# machine qui l'héberge), application de la disposition. Lit et écrit seulement par la ligne de commande de Garage
# (« garage_exec »). À sourcer. Les fonctions garage_exec, garage_zone_de et garage_adresse_de sont redéfinies par les
# essais (instances en conteneurs, sans Kubernetes) ; les autres sont celles de l'installation.
# shellcheck shell=bash
# shellcheck disable=SC2034

NS_OBJETS=${NS_OBJETS:-objets}

garage_exec() { # instance args…
  local i=$1
  shift
  kc -n "$NS_OBJETS" exec "$i" -- /garage "$@"
}

# Zone physique de l'instance : celle du nœud qui l'héberge (étiquette topology.kubernetes.io/zone).
garage_zone_de() { # instance
  local noeud
  noeud=$(kc -n "$NS_OBJETS" get pod "$1" -o jsonpath='{.spec.nodeName}')
  kc get node "$noeud" -o jsonpath='{.metadata.labels.topology\.kubernetes\.io/zone}'
}

garage_adresse_de() { printf '%s.garage.%s.svc.cluster.local:3901' "$1" "$NS_OBJETS"; }

# Identifiant court (16 hexadécimaux) d'une instance.
garage_id() { garage_exec "$1" node id -q 2>/dev/null | tr -d '\r' | tail -n 1 | cut -c1-16; }

garage_statut() { garage_exec "${1:-garage-0}" status 2>/dev/null | tr -d '\r'; }

# Les instances se présentent les unes aux autres (Garage ne se découvre pas seul sans compte de service Kubernetes).
garage_connecter() { # nombre
  local i=1 long
  while [ "$i" -lt "$1" ]; do
    long=$(garage_exec "garage-$i" node id -q 2>/dev/null | tr -d '\r' | tail -n 1)
    [ -n "$long" ] || die 1 "identité de garage-$i illisible"
    garage_exec garage-0 node connect "${long%@*}@$(garage_adresse_de "garage-$i")" >/dev/null 2>&1 || true
    i=$((i + 1))
  done
}

# Assigne zone et capacité aux instances sans rôle, puis applique la disposition. Déjà assignée : rien n'est changé
# (une disposition existante ne se modifie pas en silence ; un écart de zone est signalé).
garage_disposer() { # nombre capacité
  local n=$1 capacite=$2 i id zone ligne assigne=0 version
  i=0
  while [ "$i" -lt "$n" ]; do
    id=$(garage_id "garage-$i")
    [[ "$id" =~ ^[0-9a-f]{16}$ ]] || die 1 "identité de garage-$i illisible"
    zone=$(garage_zone_de "garage-$i")
    [ -n "$zone" ] || die "$E_PREREQUIS" "le nœud de garage-$i n'a pas d'étiquette de zone (topology.kubernetes.io/zone) : disposition refusée (DAT-09)"
    ligne=$(garage_statut | grep "^$id" || true)
    [ -n "$ligne" ] || die 1 "garage-$i ($id) est absent de « garage status » : les instances ne se voient pas"
    if grep -q 'NO ROLE ASSIGNED' <<<"$ligne"; then
      garage_exec garage-0 layout assign "$id" -z "$zone" -c "$capacite" >/dev/null 2>&1
      assigne=1
      journal INFO "garage-$i ($id) : zone $zone, capacité $capacite"
    elif ! grep -q " $zone " <<<"$ligne"; then
      journal ALERTE "garage-$i ($id) : sa zone dans la disposition diffère de celle de son nœud ($zone) ; la disposition n'est pas modifiée en silence"
    fi
    i=$((i + 1))
  done
  if [ "$assigne" = 1 ]; then
    version=$(garage_exec garage-0 layout show 2>/dev/null | sed -n 's/^Current cluster layout version: *//p' | tr -d '\r')
    garage_exec garage-0 layout apply --version "$((${version:-0} + 1))" >/dev/null 2>&1 || die 1 "la disposition de Garage n'a pas pu être appliquée (garage layout apply)"
    journal INFO "disposition de Garage appliquée (version $((${version:-0} + 1)))"
  else
    journal INFO "disposition de Garage déjà en place : inchangée"
  fi
}

# Post-installation : n instances, toutes avec un rôle, dans au moins « zones_min » zones distinctes (DAT-09).
garage_verifier() { # nombre zones_min
  local n=$1 zones_min=$2 statut assignes zones
  statut=$(garage_statut)
  assignes=$(grep -cE '^[0-9a-f]{16} ' <<<"$statut" || true)
  [ "$assignes" -ge "$n" ] || die 1 "Garage voit $assignes instance(s) pour $n attendues"
  if grep -q 'NO ROLE ASSIGNED' <<<"$statut"; then die 1 "Garage : une instance n'a pas de rôle dans la disposition"; fi
  zones=$(garage_exec garage-0 layout show 2>/dev/null | tr -d '\r' | awk '/CURRENT CLUSTER LAYOUT/{d=1;next} d && $1 ~ /^[0-9a-f]{16}$/ { print $3 }' | sort -u | grep -c . || true)
  [ "$zones" -ge "$zones_min" ] || die 1 "Garage : $zones zone(s) dans la disposition, $zones_min exigées (DAT-09)"
  journal INFO "Garage : $assignes instances en disposition, $zones zones distinctes"
}
