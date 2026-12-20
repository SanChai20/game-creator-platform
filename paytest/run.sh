#!/bin/bash
# Runs the sandbox suites against the payments test Worker and rewrites the results in docs/wise-sandbox-test-results.md.
#   bash paytest/run.sh            every suite
#   bash paytest/run.sh wise       the Wise suites (04 to 09)
#   bash paytest/run.sh stripe     the Stripe suites (01 to 03 with 03b, 10 to 14; 14 is the 30-purchase load run)
#   bash paytest/run.sh 05 07      the suites whose file names start with these numbers
# Needs PAYTEST_KEY (or paytest/out/key, written by `PAYTEST_ROTATE_KEY=1 bash paytest/deploy.sh`). PAYTEST_URL defaults
# to the test Worker. Suites run one after another: they share the payout queue, the settings and Wise's rate limits.
cd "$(dirname "$0")/.."
if [ -z "${NODE_USE_ENV_PROXY:-}" ] && [ -n "${HTTP_PROXY:-}${HTTPS_PROXY:-}${http_proxy:-}${https_proxy:-}" ]; then
  export NODE_USE_ENV_PROXY=1
fi
export PAYTEST_URL="${PAYTEST_URL:-https://gcp-staging.sanchai-a65.workers.dev}"
[ -n "$PAYTEST_KEY" ] || { [ -f paytest/out/key ] && PAYTEST_KEY="$(cat paytest/out/key)"; }
[ -n "$PAYTEST_KEY" ] || { echo "Set PAYTEST_KEY, or run: PAYTEST_ROTATE_KEY=1 bash paytest/deploy.sh"; exit 2; }
export PAYTEST_KEY
mkdir -p paytest/out
code=$(curl -s -o paytest/out/env.json -w '%{http_code}' -H "x-paytest-key: $PAYTEST_KEY" "$PAYTEST_URL/t/env")
[ "$code" = 200 ] || { echo "The test Worker answered $code on /t/env (wrong key, not deployed, or not on sandbox credentials)."; exit 2; }
want="${*:-all}"
pick() {
  case "$want" in
    all) ls paytest/tests/[0-9][0-9]-*.mjs paytest/tests/[0-9][0-9][a-z]-*.mjs 2>/dev/null | sort ;;
    wise) ls paytest/tests/[0-9][0-9]-*.mjs paytest/tests/[0-9][0-9][a-z]-*.mjs 2>/dev/null | sort | grep -v '/0[123][a-z]\?-' | grep -v '/1[0-4][a-z]\?-' ;;
    stripe) ls paytest/tests/0[123]-*.mjs paytest/tests/0[123][a-z]-*.mjs paytest/tests/1[0-4]-*.mjs 2>/dev/null | sort ;;
    *) for n in $want; do ls paytest/tests/"$n"-*.mjs; done ;;
  esac
}
fail=0
for f in $(pick); do
  name=$(basename "$f" .mjs)
  echo "== $name"
  ( cd paytest/tests && node "$name.mjs" ) > "paytest/out/$name.out" 2>&1; rc=$?
  echo "exit $rc" >> "paytest/out/$name.out"
  grep -E '^(FAIL|FINDING|NOT TESTABLE|SUMMARY) ' "paytest/out/$name.out" | cut -c1-400
  grep -q '^SUMMARY ' "paytest/out/$name.out" || { echo "   the suite stopped before its summary:"; tail -5 "paytest/out/$name.out" | cut -c1-400; }
  [ $rc = 0 ] || fail=1
done
node paytest/report.mjs
exit $fail
