#!/bin/bash
# Deploys HearthCade Sandbox (`game-creator-platform-sandbox` + `hearthcade-assistant-sandbox`) using
# `wrangler.sandbox.jsonc` & `gcp-sandbox-db`, where the `/t/*` paytest harness is mounted under `if (IS_SANDBOX)`
# (100% dead-code-eliminated from production bundles).
#
# Refuses any production target (`gcp-db`, `game-creator-platform`, `hearthcade.com`).
# Set PAYTEST_LEGACY_STAGING=1 only if rolling back to the deprecated single-origin `gcp-staging` worker before retirement.
#
# Usage:
#   CLOUDFLARE_API_TOKEN=... bash paytest/deploy.sh
#   PAYTEST_ROTATE_KEY=1 bash paytest/deploy.sh
set -e
cd "$(dirname "$0")/.."

if [ "${PAYTEST_LEGACY_STAGING:-}" = "1" ]; then
  NAME="${PAYTEST_NAME:-gcp-staging}"
  HOST="${PAYTEST_ORIGIN:-https://gcp-staging.sanchai-a65.workers.dev}"
  D1="${PAYTEST_D1_ID:-$(npx wrangler d1 list --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{try{console.log((JSON.parse(s).find((x)=>x.name===process.argv[1])||{}).uuid||"")}catch{console.log("")}})' "$NAME-db")}"
  KV="${PAYTEST_KV_ID:-$(npx wrangler kv namespace list 2>/dev/null | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{try{console.log((JSON.parse(s.slice(s.indexOf("["))).find((x)=>x.title===process.argv[1])||{}).id||"")}catch{console.log("")}})' "$NAME-oauth")}"
  [ -n "$D1" ] && [ -n "$KV" ] || { echo "could not find the test database ($NAME-db) or KV namespace ($NAME-oauth): set PAYTEST_D1_ID and PAYTEST_KV_ID"; exit 1; }
  [ "${PAYTEST_SKIP_BUILD:-}" = 1 ] || { node scripts/prepare.mjs >/dev/null; npm run build >/dev/null; }
  NAME="$NAME" HOST="$HOST" D1="$D1" KV="$KV" PAYTEST_ENABLE_AI_CRON="${PAYTEST_ENABLE_AI_CRON:-}" python3 - <<'PY'
import re, os
t = open('wrangler.jsonc').read()
o, name = os.environ['HOST'], os.environ['NAME']
def sub(p, r, flags=0):
    global t
    n = re.subn(p, r, t, count=1, flags=flags)
    assert n[1] >= 1, p
    t = n[0]
sub(r'"name": "game-creator-platform"', '"name": "%s"' % name)
sub(r'"main": "src/index.ts"', '"main": "paytest/index.ts"')
sub(r'"workers_dev": false', '"workers_dev": true')
sub(r'"routes": \[[\s\S]*?\n  \],', '')
sub(r'"database_name": "gcp-db", "database_id": "[^"]+"', '"database_name": "%s-db", "database_id": "%s"' % (name, os.environ['D1']))
sub(r'"bucket_name": "gcp-games"', '"bucket_name": "%s-games"' % name)
sub(r'"binding": "OAUTH_KV", "id": "[^"]+"', '"binding": "OAUTH_KV", "id": "%s"' % os.environ['KV'])
for a in ('4201', '4202', '4203', '4204', '4205'): sub('"namespace_id": "%s"' % a, '"namespace_id": "5%s"' % a[1:])
sub(r'^\s*"send_email":.*$', '', flags=re.M)   # no real email from the test Worker: paytest/index.ts keeps an outbox (GET /t/mail)
sub(r'^\s*"services":.*$', '', flags=re.M)   # the creator assistant Worker is bound to the live database: not bound here
if os.environ.get('PAYTEST_ENABLE_AI_CRON') != '1':
    # Staging guard: omit Lane B (CRON_AI) from automatic background triggers; paytest runs jobs/crons on demand via /t/job and /t/cron.
    sub(r'(?:,\s*"4,14,24,34,44,54 \* \* \* \*"|"4,14,24,34,44,54 \* \* \* \*",\s*)', '')
for k in ('PUBLIC_ORIGIN', 'CREATOR_ORIGIN', 'ADMIN_ORIGIN'): sub(r'"%s": "[^"]+"' % k, '"%s": "%s"' % (k, o))
sub(r'^\s*"GAME_HOST": "hearthcade.app",\s*$', '', flags=re.M); sub(r'^\s*"GAME_ZONE_ID": "[^"]+",\s*$', '', flags=re.M)
sub(r'"GAMES_BUCKET": "gcp-games"', '"GAMES_BUCKET": "%s-games"' % name)
open('wrangler.paytest.jsonc', 'w').write(t)
PY
  if grep -v '^\s*//' wrangler.paytest.jsonc | grep -q '"gcp-db"\|"bucket_name": "gcp-games"\|custom_domain\|hearthcade\.com"'; then echo "the generated config still points at production"; exit 1; fi
  if [ "${PAYTEST_ENABLE_AI_CRON:-}" != 1 ] && grep -v '^\s*//' wrangler.paytest.jsonc | grep -q '4,14,24,34,44,54 \* \* \* \*'; then echo "the generated config still schedules the background AI cron lane"; exit 1; fi
  npx wrangler d1 migrations apply "$NAME-db" --remote -c wrangler.paytest.jsonc
  npx wrangler deploy -c wrangler.paytest.jsonc
  if [ "${PAYTEST_ROTATE_KEY:-}" = 1 ]; then
    mkdir -p paytest/out && node -e 'process.stdout.write(require("crypto").randomBytes(24).toString("hex"))' > paytest/out/key
    npx wrangler secret put PAYTEST_KEY -c wrangler.paytest.jsonc < paytest/out/key >/dev/null && echo "new PAYTEST_KEY written to paytest/out/key"
  fi
  echo "deployed legacy staging $(git log --oneline -1)"
  exit 0
fi

CONFIG="${SANDBOX_CONFIG:-wrangler.sandbox.jsonc}"
DB_NAME="${SANDBOX_DB_NAME:-gcp-sandbox-db}"

if [ "$CONFIG" = "wrangler.jsonc" ] || [ "$DB_NAME" = "gcp-db" ]; then
  echo "REFUSED: paytest/deploy.sh must target Sandbox (wrangler.sandbox.jsonc / gcp-sandbox-db), never production."
  exit 2
fi

if [ "${PAYTEST_SKIP_BUILD:-}" = "1" ]; then
  node scripts/sandbox-deploy.mjs --skip-build
else
  node scripts/sandbox-deploy.mjs
fi

# PAYTEST_ROTATE_KEY=1: generate a fresh PAYTEST_KEY on game-creator-platform-sandbox and save to paytest/out/key (gitignored).
if [ "${PAYTEST_ROTATE_KEY:-}" = "1" ]; then
  mkdir -p paytest/out
  node -e 'process.stdout.write(require("crypto").randomBytes(24).toString("hex"))' > paytest/out/key
  node node_modules/wrangler/bin/wrangler.js secret put PAYTEST_KEY -c "$CONFIG" < paytest/out/key >/dev/null
  echo "new PAYTEST_KEY written to paytest/out/key"
fi
echo "deployed sandbox $(git log --oneline -1)"
