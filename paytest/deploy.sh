#!/bin/bash
# Deploys the payments test Worker (see paytest/README.md) from the checked-out commit: the platform's own code behind
# paytest/index.ts, on its own database, bucket and KV, with the same bindings and crons as wrangler.jsonc.
# Needs CLOUDFLARE_API_TOKEN. Secrets (Stripe test key, Wise sandbox token, PAYTEST_KEY ...) are set once with
# `wrangler secret put -c wrangler.paytest.jsonc`; the Worker refuses to run on anything but sandbox credentials.
set -e
cd "$(dirname "$0")/.."
NAME="${PAYTEST_NAME:-gcp-staging}"
HOST="${PAYTEST_ORIGIN:-https://gcp-staging.sanchai-a65.workers.dev}"
D1="${PAYTEST_D1_ID:?the test database id}" KV="${PAYTEST_KV_ID:?the test KV namespace id}"
[ "${PAYTEST_SKIP_BUILD:-}" = 1 ] || { node scripts/prepare.mjs >/dev/null; npm run build >/dev/null; }
NAME="$NAME" HOST="$HOST" D1="$D1" KV="$KV" python3 - <<'PY'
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
sub(r'^\s*"services":.*$', '', flags=re.M)   # the creator assistant Worker is bound to the live database: not bound here
for k in ('PUBLIC_ORIGIN', 'CREATOR_ORIGIN', 'ADMIN_ORIGIN'): sub(r'"%s": "[^"]+"' % k, '"%s": "%s"' % (k, o))
sub(r'^\s*"GAME_HOST": "hearthcade.app",\s*$', '', flags=re.M); sub(r'^\s*"GAME_ZONE_ID": "[^"]+",\s*$', '', flags=re.M)
sub(r'"GAMES_BUCKET": "gcp-games"', '"GAMES_BUCKET": "%s-games"' % name)
open('wrangler.paytest.jsonc', 'w').write(t)
PY
if grep -v '^\s*//' wrangler.paytest.jsonc | grep -q '"gcp-db"\|"bucket_name": "gcp-games"\|custom_domain\|hearthcade\.com"'; then echo "the generated config still points at production"; exit 1; fi
npx wrangler d1 migrations apply "$NAME-db" --remote -c wrangler.paytest.jsonc
npx wrangler deploy -c wrangler.paytest.jsonc
echo "deployed $(git log --oneline -1)"
