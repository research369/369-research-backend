#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
# Never inherit database/API secrets. The fixture owns a new Unix-only cluster.
if [[ "${ACETYL_TEST_SANITIZED:-}" != "1" ]]; then
  exec env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 ACETYL_TEST_SANITIZED=1 \
    SCREENSHOT_TEST_SANITIZED=1 EXTERNAL_AGENT_TEST_SANITIZED=1 DOTENV_CONFIG_PATH=/dev/null DATABASE_URL='' RAILWAY_DB_URL='' \
    JWT_SECRET='local-synthetic-acetyl-only' bash "$0"
fi
[[ "${SCREENSHOT_TEST_SANITIZED:-}" == '1' && "${DOTENV_CONFIG_PATH:-}" == '/dev/null' \
  && -z "${DATABASE_URL:-}" && -z "${RAILWAY_DB_URL:-}" ]] || exit 1
PG_BIN="$(pg_config --bindir)"
TEST_ROOT="$(mktemp -d /tmp/369-acetyl-pricing.XXXXXX)"
mkdir "$TEST_ROOT/socket"
cleanup() {
  "$PG_BIN/pg_ctl" -D "$TEST_ROOT/data" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$TEST_ROOT"
}
trap cleanup EXIT
printf 'Running pure nasal/price regressions with all sockets blocked.\n'
./node_modules/.bin/tsx --test server/nasalSalesPolicy.test.ts
printf 'Starting fresh Unix-only PostgreSQL for price label/audit/availability contracts.\n'
"$PG_BIN/initdb" -D "$TEST_ROOT/data" -A trust -U acetyl_local >/dev/null
"$PG_BIN/pg_ctl" -D "$TEST_ROOT/data" -l "$TEST_ROOT/postgres.log" \
  -o "-k $TEST_ROOT/socket -h '' -p 55465" start >/dev/null
"$PG_BIN/createdb" -h "$TEST_ROOT/socket" -p 55465 -U acetyl_local acetyl_local
./node_modules/.bin/tsx scripts/export-ledger-test-schema.ts "$TEST_ROOT/schema.sql"
"$PG_BIN/psql" -h "$TEST_ROOT/socket" -p 55465 -U acetyl_local -d acetyl_local \
  -v ON_ERROR_STOP=1 -f "$TEST_ROOT/schema.sql" >/dev/null
export ACETYL_TEST_PG_SOCKET="$TEST_ROOT/socket"
./node_modules/.bin/tsx --test server/productPricingLabel.postgres.test.ts
printf 'Checking real Agent API capabilities and POST label transport with the local HTTP harness.\n'
./node_modules/.bin/tsx --test --test-name-pattern='pricing label appears' server/externalAgentRouter.test.ts
