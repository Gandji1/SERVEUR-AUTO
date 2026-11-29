#!/usr/bin/env bash
# Aperçu local du plan de contrôle (profil dev) : PostgreSQL 18.6 et Valkey 9.2.1 réels (images figées par
# empreinte, versions.lock), API NestJS réelle, panneau React. Tout écoute sur 127.0.0.1 seulement.
# Arrêt : Ctrl+C (API et panneau) ; `infra/dev/apercu.sh arreter` retire aussi les conteneurs.
set -euo pipefail
cd "$(dirname "$0")/../.."

PG=souverain-apercu-pg
VK=souverain-apercu-valkey
PORT_PG=55432
PORT_VK=56379

if [ "${1:-}" = "arreter" ]; then
  docker rm -f "$PG" "$VK" >/dev/null 2>&1 || true
  echo "aperçu arrêté"
  exit 0
fi

infra/dev/docker.sh
image() { # section de versions.lock → image@empreinte (Docker Hub remplacé par son miroir, même empreinte)
  awk -v s="[$1]" '$0==s{f=1;next} /^\[/{f=0} f&&$1=="image"{i=$3} f&&$1=="empreinte"{e=$3} END{print i"@"e}' versions.lock \
    | sed 's#^docker.io/#mirror.gcr.io/#'
}

if ! docker ps --format '{{.Names}}' | grep -qx "$PG"; then
  docker rm -f "$PG" >/dev/null 2>&1 || true
  docker run -d --name "$PG" -p "127.0.0.1:$PORT_PG:5432" "$(image postgresql)" bash -c \
    'echo apercu > /tmp/pw && initdb -D /tmp/d -U postgres --encoding=UTF8 --locale=C --auth-local=trust --auth-host=scram-sha-256 --pwfile=/tmp/pw >/dev/null && echo "host all all 0.0.0.0/0 scram-sha-256" >> /tmp/d/pg_hba.conf && exec postgres -D /tmp/d -c listen_addresses="*" -c timezone=UTC' >/dev/null
fi
if ! docker ps --format '{{.Names}}' | grep -qx "$VK"; then
  docker rm -f "$VK" >/dev/null 2>&1 || true
  docker run -d --name "$VK" -p "127.0.0.1:$PORT_VK:6379" "$(image valkey)" valkey-server --save '' --appendonly no >/dev/null
fi
for _ in $(seq 1 60); do docker exec "$PG" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 && break; sleep 1; done

# Mot de passe du rôle applicatif : propre à l'aperçu, jamais réutilisé ailleurs.
MDP_APP="apercu-$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')"
export SOUVERAIN_PROFIL=dev
export SOUVERAIN_PG_MIGRATION="postgres://postgres:apercu@127.0.0.1:$PORT_PG/postgres"
export SOUVERAIN_PG_APP="postgres://souverain_app:$MDP_APP@127.0.0.1:$PORT_PG/postgres"
export SOUVERAIN_VALKEY="redis://127.0.0.1:$PORT_VK"
export SOUVERAIN_ECOUTE=127.0.0.1:8080
export SOUVERAIN_APERCU_DEMO=oui

npx --no-install tsc -b apps/api
# Les migrations créent le rôle souverain_app ; son mot de passe est posé juste après, avant la connexion.
node -e '
  const pg = require("pg");
  (async () => {
    const c = new pg.Client({ connectionString: process.env.SOUVERAIN_PG_MIGRATION }); await c.connect();
    await c.query("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $q$souverain_app$q$) THEN CREATE ROLE souverain_app LOGIN NOSUPERUSER NOINHERIT; END IF; END $$");
    await c.query("ALTER ROLE souverain_app PASSWORD " + c.escapeLiteral(process.argv[1]));
    await c.end();
  })().catch((e) => { console.error(e.message); process.exit(1); });' "$MDP_APP"

node apps/api/dist/principal.js &
API=$!
trap 'kill $API 2>/dev/null || true' EXIT INT TERM
for _ in $(seq 1 30); do curl -s -o /dev/null http://127.0.0.1:8080/api/v1/jobs && break; sleep 1; done

echo "Panneau : http://127.0.0.1:5173/   ·   API : http://127.0.0.1:8080/api/v1"
npm --workspace apps/web run dev
