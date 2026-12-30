#!/usr/bin/env bash
# Fonctions communes aux rôles de données de la grappe (stockage-blocs, stockage-objets, bases-postgres, bases-mariadb,
# admission). À sourcer, jamais à lancer. Ces rôles s'exécutent UNE fois par région, depuis un serveur de contrôle
# (kubectl) ; le placement des répliques vient de l'inventaire (donnees.* et machines[].donnees), jamais d'une valeur
# écrite ici. Les manifestes du dépôt ne sont jamais modifiés : lib/rendu.py les adapte en mémoire (ENG-01).
# shellcheck shell=bash
# shellcheck disable=SC2034

# Étiquette qui confine un genre de répliques aux machines porteuses (TDR §7.1 : sto, db).
donnees_cle() { printf 'souverain.internal/donnees-%s' "$1"; }

# « nom=zone nom=zone » des machines qui portent un genre (objets, blocs, postgres, mariadb).
donnees_porteurs() {
  local v="INV_PORTEURS_${1^^}"
  printf '%s' "${!v:-}"
}

# Alertes de placement de l'inventaire (zone unique, aucune machine de réserve…) : jamais un silence.
donnees_alertes() {
  local a
  while IFS= read -r a; do
    [ -n "$a" ] && journal ALERTE "$a"
  done <<<"${INV_ALERTES//|/$'\n'}"
  return 0
}

donnees_rendre() { # genre répliques volume [facteur] < manifeste → manifeste rendu
  python3 -I "$INSTALL_DIR/lib/rendu.py" "$1" --repliques "$2" ${3:+--volume "$3"} ${4:+--facteur "$4"}
}

donnees_extraire() { python3 -I "$INSTALL_DIR/lib/rendu.py" extraire "$@"; }

# La grappe répond (kubectl) et les machines porteuses d'un genre sont des nœuds Ready ET admis (CLU-04 : un nœud non
# admis porte la teinte souverain.internal/non-admis et ne reçoit aucune charge).
donnees_prerequis() { # genre
  local genre=$1 p nom etat taintes
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "contrôlerait que la grappe répond (kubectl get --raw /readyz) et que les machines porteuses du genre « $genre » ($(donnees_porteurs "$genre")) sont des nœuds Ready et admis"
    return 0
  fi
  kc get --raw /readyz >/dev/null 2>&1 || die "$E_PREREQUIS" "la grappe ne répond pas : installer et démarrer le rôle serveur-controle d'abord"
  for p in $(donnees_porteurs "$genre"); do
    nom=${p%%=*}
    etat=$(kc get node "$nom" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null || true)
    [ -n "$etat" ] || die "$E_PREREQUIS" "la machine $nom, porteuse de répliques ($genre), n'a pas rejoint la grappe : installer son rôle noeud-travail (ou serveur-controle) d'abord"
    [ "$etat" = True ] || die "$E_PREREQUIS" "la machine $nom n'est pas Ready ; attendre ou réparer avant de poser des répliques"
    taintes=$(kc get node "$nom" -o jsonpath='{.spec.taints[*].key}' 2>/dev/null || true)
    case " $taintes " in
      *" souverain.internal/non-admis "*) die "$E_PREREQUIS" "la machine $nom n'est pas admise (CLU-04 : approuver son empreinte, voir infra/grappe/inscription-noeuds.md) : aucune réplique n'y est posée" ;;
    esac
  done
}

# Pose la zone physique et l'étiquette du genre sur chaque machine porteuse (idempotent : --overwrite).
donnees_etiqueter() { # genre [étiquette=valeur…]
  local genre=$1 p nom zone
  shift
  if [ "$SIMULER" = 1 ]; then
    journal SIMULER "étiqueterait les nœuds porteurs du genre « $genre » ($(donnees_porteurs "$genre")) : topology.kubernetes.io/zone et $(donnees_cle "$genre")=true"
    return 0
  fi
  for p in $(donnees_porteurs "$genre"); do
    nom=${p%%=*}
    zone=${p#*=}
    kc label node "$nom" --overwrite "topology.kubernetes.io/zone=$zone" "$(donnees_cle "$genre")=true" "$@" >/dev/null
    journal INFO "nœud $nom : zone $zone, répliques $genre"
  done
}

# Noms DISTINCTS et zones distinctes des pods portant l'étiquette, lus sur la grappe : « machines zones ».
donnees_dispersion() { # espace sélecteur
  local noeuds zones n z
  noeuds=$(kc -n "$1" get pod -l "$2" -o jsonpath='{range .items[*]}{.spec.nodeName}{"\n"}{end}' 2>/dev/null | sort -u | grep -c . || true)
  zones=""
  for n in $(kc -n "$1" get pod -l "$2" -o jsonpath='{range .items[*]}{.spec.nodeName}{"\n"}{end}' 2>/dev/null | sort -u); do
    z=$(kc get node "$n" -o jsonpath='{.metadata.labels.topology\.kubernetes\.io/zone}' 2>/dev/null || true)
    zones="$zones $z"
  done
  printf '%s %s' "$noeuds" "$(tr ' ' '\n' <<<"$zones" | sed '/^$/d' | sort -u | grep -c . || true)"
}

# Désinstallation des données : toujours demandée explicitement (--purger-donnees --confirmer-destruction).
donnees_refuser_sans_purge() { # rôle
  journal ALERTE "rôle $1 : les données et la grappe sont conservées (retrait : --purger-donnees --confirmer-destruction)"
}
