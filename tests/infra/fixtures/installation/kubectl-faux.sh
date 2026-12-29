#!/usr/bin/env bash
# kubectl FACTICE des essais d'installateur (tests/infra/installation-donnees*.test.ts). Il n'est PAS une grappe : il enregistre
# les appels (FAUX_ETAT/appels.log), garde les manifestes reçus par « apply » (FAUX_ETAT/apply-N.yaml) et répond aux lectures
# que fait l'installateur. Ce qu'il prouve : l'enchaînement, le contenu rendu et l'idempotence des appels ; PAS le comportement
# de Kubernetes (voir les essais sur la grappe d'essai). Les commandes « exec garage-N » sont transmises à de VRAIES instances
# Garage en conteneurs quand FAUX_GARAGE_PREFIXE est posé.
# Réglages : FAUX_ZONES="nœud=zone …", FAUX_NONADMIS="nœud …", FAUX_NONPRET="nœud …", FAUX_ABSENTS="nœud …",
#            FAUX_PODS="nœud nœud …" (nœuds des pods lus), FAUX_GARAGE_NOEUDS="garage-0=nœud …", FAUX_CLE_COSIGN=valeur.
set -u
ETAT=${FAUX_ETAT:?FAUX_ETAT requis}
mkdir -p "$ETAT"
printf '%s\n' "$*" >>"$ETAT/appels.log"
[ "${1:-}" = -n ] && shift 2
verbe=${1:-}
shift || true
dans() { case " $2 " in *" $1 "*) return 0 ;; *) return 1 ;; esac }
suivant() { local n; n=$(($(cat "$ETAT/compteur" 2>/dev/null || echo 0) + 1)); echo "$n" >"$ETAT/compteur"; echo "$n"; }
args="$*"
case "$verbe" in
  get)
    case "$args" in
      "--raw /readyz") exit 0 ;;
      node\ *)
        noeud=$2
        if dans "$noeud" "${FAUX_ABSENTS:-}"; then exit 1; fi
        case "$args" in
          *'type=="Ready"'*) if dans "$noeud" "${FAUX_NONPRET:-}"; then echo False; else echo True; fi ;;
          *taints*) if dans "$noeud" "${FAUX_NONADMIS:-}"; then echo "souverain.internal/non-admis"; fi ;;
          *topology*zone*) for p in ${FAUX_ZONES:-}; do [ "${p%%=*}" = "$noeud" ] && echo "${p#*=}"; done ;;
        esac
        ;;
      pod\ garage-*)
        for p in ${FAUX_GARAGE_NOEUDS:-}; do [ "${p%%=*}" = "$2" ] && echo "${p#*=}"; done
        ;;
      pod\ *) for n in ${FAUX_PODS:-}; do echo "$n"; done ;;
      storageclass\ longhorn*) echo 3 ;;
      nodes.longhorn.io*) echo True ;;
      cluster*readyInstances*) echo 3 ;;
      cluster*dataDurability*) echo required ;;
      mariadb*) echo True ;;
      daemonset*) echo 4 ;;
      statefulset*) echo 3 ;;
      deployment*) echo 1 ;;
      endpoints*) echo 10.0.0.1 ;;
      configmap\ souverain-cles-cosign*jsonpath*) echo "${FAUX_CLE_COSIGN:-}" ;;
      configmap*) exit 1 ;; # absente : l'installateur la crée
      imagevalidatingpolicies*) exit 0 ;;
    esac
    ;;
  create)
    case "$args" in
      *--dry-run=client*) printf 'apiVersion: v1\nkind: Fictif\nmetadata:\n  name: x\n' ;;
      *-f\ -*) cat >"$ETAT/create-$(suivant).yaml" ;;
    esac
    ;;
  apply)
    case "$args" in
      *-f\ -*) cat >"$ETAT/apply-$(suivant).yaml" ;;
    esac
    ;;
  exec)
    if [ -n "${FAUX_GARAGE_PREFIXE:-}" ]; then
      instance=$1
      shift 2 # instance --
      shift   # /garage
      exec docker exec "${FAUX_GARAGE_PREFIXE}-${instance##*-}" /garage "$@"
    fi
    exit 1
    ;;
  label | annotate | rollout | wait | delete | patch) : ;;
  *) : ;;
esac
exit 0
