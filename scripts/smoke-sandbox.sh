#!/usr/bin/env bash
# Cross-platform bash wrapper for HearthCade 1:1 Mirror Sandbox smoke suite (Stripe Connect + USD).
# Enforces an upfront shell-level prod-host & prod-ID guard (exit code 2) before invoking Node,
# and enables Node's native env-proxy support (NODE_USE_ENV_PROXY=1).
set -euo pipefail

PROD_GUARD_EXIT=2

fail_prod_guard() {
  printf '[PROD-GUARD] %s\n' "$1" >&2
  exit "${PROD_GUARD_EXIT}"
}

check_target_url() {
  local label="$1"
  local raw="$2"
  [[ -z "${raw}" ]] && return 0

  # Extract host[:port] from URL (strip scheme, path, query, fragment, userinfo)
  local no_scheme="${raw#*://}"
  local authority="${no_scheme%%/*}"
  authority="${authority%%\?*}"
  authority="${authority%%#*}"
  authority="${authority##*@}"
  local host="${authority%%:*}"
  # Lowercase + strip trailing dots
  host="$(printf '%s' "${host}" | tr '[:upper:]' '[:lower:]' | sed 's/\.\+$//')"

  case "${host}" in
    hearthcade.com|www.hearthcade.com|creator.hearthcade.com|admin.hearthcade.com|hearthcade.app)
      fail_prod_guard "Refusing production host \"${host}\" in ${label} (${raw})"
      ;;
  esac

  # Reject gcp-staging* anywhere in hostname
  if printf '%s' "${host}" | grep -Eq '(^|\.)gcp-staging($|[.-])'; then
    fail_prod_guard "Refusing staging/paytest host \"${host}\" in ${label} (${raw})"
  fi

  # Reject non-sandbox *.hearthcade.com
  if printf '%s' "${host}" | grep -Eq '\.hearthcade\.com$'; then
    if ! printf '%s' "${host}" | grep -Eq '^([a-z0-9-]+-)?sandbox\.hearthcade\.com$'; then
      fail_prod_guard "Refusing non-sandbox hearthcade.com host \"${host}\" in ${label} (${raw})"
    fi
  fi

  # Reject non---sandbox *.hearthcade.app
  if printf '%s' "${host}" | grep -Eq '\.hearthcade\.app$'; then
    if ! printf '%s' "${host}" | grep -Eq '^[a-z0-9][a-z0-9-]*--sandbox\.hearthcade\.app$'; then
      fail_prod_guard "Refusing non---sandbox hearthcade.app host \"${host}\" in ${label} (${raw})"
    fi
  fi

  # Reject non-sandbox workers.dev hosts (e.g. game-creator-platform.<acct>.workers.dev)
  if printf '%s' "${host}" | grep -Eq '\.workers\.dev$'; then
    if ! printf '%s' "${host}" | grep -Eq '-sandbox\.[^.]+\.workers\.dev$'; then
      fail_prod_guard "Refusing non-sandbox workers.dev host \"${host}\" in ${label} (${raw})"
    fi
  fi
}

check_prod_id() {
  local label="$1"
  local val="$2"
  [[ -z "${val}" ]] && return 0
  local lower
  lower="$(printf '%s' "${val}" | tr '[:upper:]' '[:lower:]')"
  case "${lower}" in
    111e0b7d-ed5f-4e81-97bd-8ba0444e54bf|9515f845-fe1a-4f43-879a-e0ae9761fda1|d573f7e6dbe34a35993fd1ac678687c0|64f5549cd4be46db9a7d80f9cbb45be4|gcp-games|gcp-staging-games|gcp-db|gcp-staging-db)
      fail_prod_guard "Refusing production/staging resource identifier \"${val}\" in ${label}"
      ;;
  esac
}

# 1. Guard environment variables
for var_name in SANDBOX_PLAY_ORIGIN SANDBOX_CREATOR_ORIGIN SANDBOX_ADMIN_ORIGIN SANDBOX_PLUGIN_UI_ORIGIN SANDBOX_GAME_SAMPLE_ORIGIN SANDBOX_BASE BASE; do
  check_target_url "env:${var_name}" "${!var_name:-}"
done

if [[ -n "${STRIPE_SECRET_KEY:-}" ]] && printf '%s' "${STRIPE_SECRET_KEY}" | grep -Eiq '^(sk|rk)_live_'; then
  fail_prod_guard "Refusing live Stripe key in STRIPE_SECRET_KEY"
fi

for id_var in D1_DATABASE_ID SANDBOX_D1_ID D1_DATABASE_NAME SANDBOX_D1_NAME OAUTH_KV_ID SANDBOX_KV_ID GAMES_BUCKET SANDBOX_R2_BUCKET R2_BUCKET; do
  check_prod_id "env:${id_var}" "${!id_var:-}"
done

# 2. Guard CLI override arguments
prev_flag=""
for arg in "$@"; do
  if [[ -n "${prev_flag}" ]]; then
    check_target_url "arg:${prev_flag}" "${arg}"
    prev_flag=""
    continue
  fi
  case "${arg}" in
    --play|--creator|--admin|--plugin-ui|--origin)
      prev_flag="${arg}"
      ;;
    --play=*|--creator=*|--admin=*|--plugin-ui=*|--origin=*)
      check_target_url "arg:${arg%%=*}" "${arg#*=}"
      ;;
    http://*|https://*)
      check_target_url "arg" "${arg}"
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

export NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY:-1}"

exec node "${REPO_ROOT}/tests/sandbox-smoke/run.mjs" "$@"
