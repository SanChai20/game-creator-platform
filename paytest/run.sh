#!/bin/bash
# Runs the Stripe Connect + USD sandbox suites against HearthCade Sandbox (`https://sandbox.hearthcade.com`) and writes
# a summary report to paytest/out/report.md (or --write <doc> inside paytest/report.mjs).
#   bash paytest/run.sh            every suite
#   bash paytest/run.sh connect    the Connect onboarding/safety and jam-prize suites (04, 05)
#   bash paytest/run.sh stripe     the Stripe direct-charge suites (01 to 03b, 10, 12 to 14)
#   bash paytest/run.sh 01 04      the suites whose file names start with these numbers
# Needs PAYTEST_KEY (or paytest/out/key, written by `PAYTEST_ROTATE_KEY=1 bash paytest/deploy.sh`). PAYTEST_URL defaults
# to https://sandbox.hearthcade.com. Suites run one after another: they share the pool of selling accounts and settings.
set -e
cd "$(dirname "$0")/.."
if [ -z "${NODE_USE_ENV_PROXY:-}" ] && [ -n "${HTTP_PROXY:-}${HTTPS_PROXY:-}${http_proxy:-}${https_proxy:-}" ]; then
  export NODE_USE_ENV_PROXY=1
fi
export PAYTEST_URL="${PAYTEST_URL:-https://sandbox.hearthcade.com}"
# Hard production guard: NEVER allow paytest suites to hit live production hosts
host="$(node -e 'try{console.log(new URL(process.argv[1]).hostname.toLowerCase())}catch{process.exit(2)}' "$PAYTEST_URL")"
case "$host" in
  hearthcade.com|www.hearthcade.com|creator.hearthcade.com|admin.hearthcade.com)
    echo "REFUSED: PAYTEST_URL ($PAYTEST_URL) targets production ($host). Use https://sandbox.hearthcade.com."
    exit 2
    ;;
  *.hearthcade.app)
    case "$host" in
      *--sandbox.hearthcade.app) ;;
      *)
        echo "REFUSED: PAYTEST_URL ($PAYTEST_URL) targets production game host ($host). Use https://sandbox.hearthcade.com."
        exit 2
        ;;
    esac
    ;;
esac
[ -n "$PAYTEST_KEY" ] || { [ -f paytest/out/key ] && PAYTEST_KEY="$(cat paytest/out/key)"; }
[ -n "$PAYTEST_KEY" ] || { echo "Set PAYTEST_KEY, or run: PAYTEST_ROTATE_KEY=1 bash paytest/deploy.sh"; exit 2; }
export PAYTEST_KEY
mkdir -p paytest/out
cf_access_args=()
if [ -n "${CF_ACCESS_CLIENT_ID:-}" ] && [ -n "${CF_ACCESS_CLIENT_SECRET:-}" ]; then
  cf_access_args=(-H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET")
fi
code=$(curl -s -o paytest/out/env.json -w '%{http_code}' -H "x-paytest-key: $PAYTEST_KEY" "${cf_access_args[@]}" "$PAYTEST_URL/t/env")
[ "$code" = 200 ] || { echo "Sandbox answered $code on $PAYTEST_URL/t/env (wrong key, not deployed, or not on sandbox credentials)."; exit 2; }
want="${*:-all}"
pick() {
  case "$want" in
    all) ls paytest/tests/[0-9][0-9]-*.mjs paytest/tests/[0-9][0-9][a-z]-*.mjs 2>/dev/null | sort ;;
    connect) ls paytest/tests/0[45]-*.mjs 2>/dev/null | sort ;;
    stripe) ls paytest/tests/0[123]-*.mjs paytest/tests/0[123][a-z]-*.mjs paytest/tests/1[0234]-*.mjs 2>/dev/null | sort ;;
    *) for n in $want; do ls paytest/tests/"$n"-*.mjs; done ;;
  esac
}
fail=0
for f in $(pick); do
  name=$(basename "$f" .mjs)
  echo "== $name"
  rc=0
  ( cd paytest/tests && node "$name.mjs" ) > "paytest/out/$name.out" 2>&1 || rc=$?
  echo "exit $rc" >> "paytest/out/$name.out"
  grep -E '^(FAIL|FINDING|NOT TESTABLE|SUMMARY) ' "paytest/out/$name.out" | cut -c1-400 || true
  grep -q '^SUMMARY ' "paytest/out/$name.out" || { echo "   the suite stopped before its summary:"; tail -5 "paytest/out/$name.out" | cut -c1-400; }
  [ $rc = 0 ] || fail=1
done
node paytest/report.mjs
exit $fail
