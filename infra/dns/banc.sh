#!/usr/bin/env bash
# T2-02 — banc du service de résolution (§9.5) sur conteneurs réels : un primaire masqué, deux secondaires,
# deux frontaux dnsdist (deux points de résolution sur deux « passerelles », DNS-12) et trois passerelles
# factices (deux en région A, une en région B) qui n'écoutent que le port HTTPS vérifié par DNS-13.
#
# Deux réseaux : « public » (172.31.53.0/24) et « usagers » (172.31.54.0/24, réseau local de la région A).
# L'hôte est routeur des deux : une question envoyée à l'adresse « usagers » d'un frontal part de
# 172.31.54.1 (appareil du réseau local), une question envoyée à son adresse « publique » part de 172.31.53.1
# (client distant). C'est ce qui permet d'essayer la vue différenciée (DNS-14) sans rien simuler.
#
# Les secrets (clé d'API, clé TSIG, certificat du frontal) sont tirés au hasard dans .outils/dns, jamais
# commités. Usage : banc.sh demarrer | frontaux <dnsdist.conf> | arreter | etat. Idempotent.
set -euo pipefail
cd "$(dirname "$0")/../.."
D=.outils/dns
PDNS=mirror.gcr.io/powerdns/pdns-auth-51@$(awk '/^\[pdns-auth\]/{f=1;next} /^\[/{f=0} f&&$1=="empreinte"{print $3;exit}' versions.lock)
DNSDIST=mirror.gcr.io/powerdns/dnsdist-20@$(awk '/^\[dnsdist\]/{f=1;next} /^\[/{f=0} f&&$1=="empreinte"{print $3;exit}' versions.lock)
# Même image figée que la grappe simulée (infra/grappe/simulation.sh).
BUSYBOX=mirror.gcr.io/library/busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec
PUBLIC=souverain-dns-public
USAGERS=souverain-dns-usagers

reseau() { docker network inspect "$1" >/dev/null 2>&1 || docker network create --subnet "$2" "$1" >/dev/null; }

secrets() {
  mkdir -p "$D"
  chmod 700 "$D"
  [ -s "$D/cle-api" ] || head -c 24 /dev/urandom | base64 | tr -d '/+=' >"$D/cle-api"
  [ -s "$D/tsig" ] || head -c 32 /dev/urandom | base64 >"$D/tsig"
  # Certificat d'essai valable 7 jours : régénéré s'il est absent ou s'il expire dans moins d'un jour.
  if [ ! -s "$D/cert.pem" ] || ! openssl x509 -checkend 86400 -noout -in "$D/cert.pem" >/dev/null 2>&1; then
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 7 -subj /CN=resolution.essai \
      -addext 'subjectAltName=DNS:resolution.essai,IP:172.31.53.21,IP:172.31.53.22,IP:172.31.54.21,IP:172.31.54.22' \
      -keyout "$D/cle.pem" -out "$D/cert.pem" 2>/dev/null
  fi
  # Les conteneurs tournent sous un utilisateur non root : lecture seule pour eux, sur ce banc seulement.
  chmod 644 "$D/cle.pem" "$D/cert.pem"
}

conf() { # $1 modèle, $2 sortie
  sed -e "s#@SECONDAIRES@#172.31.53.11,172.31.53.12#" -e "s#@PRIMAIRE@#172.31.53.10#" \
    -e "s#@CLE_API@#$(cat "$D/cle-api")#" -e "s#@RESEAU_ADMINISTRATION@#172.31.53.1/32#" "$1" >"$2"
  chmod 644 "$2"
}

lance() { # $1 nom, $2 ip publique, $3 ip usagers (ou -), puis image et arguments
  local nom=$1 ip=$2 ipu=$3
  shift 3
  docker inspect "$nom" >/dev/null 2>&1 && return 0
  docker create --name "$nom" --network "$PUBLIC" --ip "$ip" "$@" >/dev/null
  [ "$ipu" = - ] || docker network connect --ip "$ipu" "$USAGERS" "$nom"
  docker start "$nom" >/dev/null
}

api() { # $1 ip, $2 méthode, $3 chemin, $4 corps
  curl -sS --fail-with-body --noproxy '*' -m 10 -H "X-API-Key: $(cat "$D/cle-api")" -X "$2" \
    "http://$1:8081/api/v1/servers/localhost$3" ${4:+-d "$4"}
}

attendre_api() {
  for _ in $(seq 1 60); do api "$1" GET "" >/dev/null 2>&1 && return 0; sleep 0.5; done
  echo "API PowerDNS muette sur $1" >&2
  docker logs --tail 20 "$2" >&2 || true
  exit 1
}

demarrer() {
  for i in "$PDNS" "$DNSDIST" "$BUSYBOX"; do docker image inspect "$i" >/dev/null 2>&1 || docker pull -q "$i" >/dev/null; done
  secrets
  reseau "$PUBLIC" 172.31.53.0/24
  reseau "$USAGERS" 172.31.54.0/24
  conf infra/dns/pdns-primaire.conf "$D/primaire.conf"
  conf infra/dns/pdns-secondaire.conf "$D/secondaire.conf"
  lance souverain-dns-primaire 172.31.53.10 - -v "$PWD/$D/primaire.conf:/etc/powerdns/pdns.conf:ro" "$PDNS"
  # Les secondaires évaluent les contrôles de santé : ils joignent les passerelles des deux réseaux.
  lance souverain-dns-sec-a1 172.31.53.11 172.31.54.11 -v "$PWD/$D/secondaire.conf:/etc/powerdns/pdns.conf:ro" "$PDNS"
  lance souverain-dns-sec-a2 172.31.53.12 172.31.54.12 -v "$PWD/$D/secondaire.conf:/etc/powerdns/pdns.conf:ro" "$PDNS"
  for g in a1:31:31 a2:32:32 b1:41:-; do
    IFS=: read -r n p u <<<"$g"
    lance "souverain-dns-gw-$n" "172.31.53.$p" "$([ "$u" = - ] && echo - || echo "172.31.54.$u")" \
      "$BUSYBOX" httpd -f -p 443 -h /tmp
  done
  attendre_api 172.31.53.10 souverain-dns-primaire
  attendre_api 172.31.53.11 souverain-dns-sec-a1
  attendre_api 172.31.53.12 souverain-dns-sec-a2
  # Clé TSIG des transferts, identique sur le primaire et ses secondaires.
  for ip in 172.31.53.10 172.31.53.11 172.31.53.12; do
    api "$ip" GET /tsigkeys/transfert. >/dev/null 2>&1 ||
      api "$ip" POST /tsigkeys "{\"name\":\"transfert\",\"algorithm\":\"hmac-sha256\",\"key\":\"$(cat "$D/tsig")\"}" >/dev/null
  done
}

frontaux() { # $1 configuration dnsdist calculée par configurationDnsdist
  [ -s "${1:-}" ] || { echo "usage : banc.sh frontaux <dnsdist.conf>" >&2; exit 2; }
  secrets
  cp "$1" "$D/dnsdist.conf"
  chmod 644 "$D/dnsdist.conf"
  for g in a1:21 a2:22; do
    IFS=: read -r n p <<<"$g"
    docker rm -f "souverain-dns-frontal-$n" >/dev/null 2>&1 || true
    lance "souverain-dns-frontal-$n" "172.31.53.$p" "172.31.54.$p" \
      -v "$PWD/$D/dnsdist.conf:/etc/dnsdist/dnsdist.conf:ro" \
      -v "$PWD/$D/cert.pem:/etc/dnsdist/cert.pem:ro" -v "$PWD/$D/cle.pem:/etc/dnsdist/cle.pem:ro" "$DNSDIST"
  done
}

arreter() {
  # Aucun conteneur du banc : grep ne trouve rien et sort en 1 (pipefail) ; ce n'est pas une erreur.
  { docker ps -a --format '{{.Names}}' | grep -E '^souverain-dns-' || true; } | xargs -r docker rm -f >/dev/null
  for n in "$PUBLIC" "$USAGERS"; do docker network rm "$n" >/dev/null 2>&1 || true; done
}

etat() { docker ps -a --filter name=souverain-dns- --format '{{.Names}} {{.Status}}'; }

case "${1:-}" in
  demarrer) demarrer ;;
  frontaux) frontaux "${2:-}" ;;
  arreter) arreter ;;
  etat) etat ;;
  *)
    echo "usage : $0 demarrer | frontaux <dnsdist.conf> | arreter | etat" >&2
    exit 2
    ;;
esac
