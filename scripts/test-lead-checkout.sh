#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export DATABASE_URL='' RAILWAY_DB_URL='' DOTENV_CONFIG_PATH=/dev/null RESEND_API_KEY='' RESEND_WEBHOOK_SECRET='' BUNQ_API_KEY='' DHL_API_KEY='' DHL_TRACKING_API_KEY='' FORGE_API_KEY='' WAWI_INTERNAL_KEY='' ADMIN_PASSWORD=''
export OPS_CONSOLE_KEY='synthetic-ops-console-signing-key-not-real-0123456789abcdef'
export JWT_SECRET='synthetic-key-for-lead-checkout-tests-only-not-a-real-secret'
LEAD_PG_BIN=${PG_BIN:-/usr/lib/postgresql/16/bin}
if [[ ! -x "$LEAD_PG_BIN/initdb" && -x /opt/homebrew/opt/postgresql@17/bin/initdb ]]; then LEAD_PG_BIN=/opt/homebrew/opt/postgresql@17/bin; fi
[[ -x "$LEAD_PG_BIN/initdb" ]] || { echo 'Local throwaway PostgreSQL binaries required' >&2; exit 1; }
LEAD_TEST_ROOT="$(mktemp -d /tmp/369-lead-checkout.XXXXXXXX)"
mkdir "$LEAD_TEST_ROOT/socket"
cleanup(){ "$LEAD_PG_BIN/pg_ctl" -D "$LEAD_TEST_ROOT/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$LEAD_TEST_ROOT"; }
trap cleanup EXIT
"$LEAD_PG_BIN/initdb" -D "$LEAD_TEST_ROOT/data" -A trust -U lead_local >/dev/null
"$LEAD_PG_BIN/pg_ctl" -D "$LEAD_TEST_ROOT/data" -l "$LEAD_TEST_ROOT/postgres.log" -o "-k $LEAD_TEST_ROOT/socket -h 127.0.0.1 -p 56574" start >/dev/null
./node_modules/.bin/tsx scripts/export-ledger-test-schema.ts "$LEAD_TEST_ROOT/schema.sql"
"$LEAD_PG_BIN/psql" -h "$LEAD_TEST_ROOT/socket" -p 56574 -U lead_local -d postgres -v ON_ERROR_STOP=1 -f "$LEAD_TEST_ROOT/schema.sql" >/dev/null
export DATABASE_URL='postgresql://lead_local@127.0.0.1:56574/postgres' LEAD_CHECKOUT_TEST='true' OPS_CAMPAIGNS_ENABLED='true'
./node_modules/.bin/tsx --test server/leadCampaignCheckout.postgres.test.ts
