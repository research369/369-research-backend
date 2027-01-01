#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export DATABASE_URL='' RAILWAY_DB_URL='' DOTENV_CONFIG_PATH=/dev/null RESEND_API_KEY='' JWT_SECRET='synthetic-browser-fixture-secret-only-no-real-provider' NODE_ENV=test OPS_CAMPAIGNS_ENABLED=true
LEAD_PG_BIN=${PG_BIN:-/usr/lib/postgresql/16/bin}
if [[ ! -x "$LEAD_PG_BIN/initdb" && -x /opt/homebrew/opt/postgresql@17/bin/initdb ]]; then LEAD_PG_BIN=/opt/homebrew/opt/postgresql@17/bin; fi
[[ -x "$LEAD_PG_BIN/initdb" ]] || { echo 'Local throwaway PostgreSQL binaries required' >&2; exit 1; }
LEAD_TEST_ROOT="$(mktemp -d /tmp/369-lead-browser.XXXXXXXX)"
mkdir "$LEAD_TEST_ROOT/socket"
cleanup(){ "$LEAD_PG_BIN/pg_ctl" -D "$LEAD_TEST_ROOT/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$LEAD_TEST_ROOT"; }
trap cleanup EXIT
"$LEAD_PG_BIN/initdb" -D "$LEAD_TEST_ROOT/data" -A trust -U lead_local >/dev/null
"$LEAD_PG_BIN/pg_ctl" -D "$LEAD_TEST_ROOT/data" -l "$LEAD_TEST_ROOT/postgres.log" -o "-k $LEAD_TEST_ROOT/socket -h 127.0.0.1 -p 56575" start >/dev/null
export DATABASE_URL='postgresql://lead_local@127.0.0.1:56575/postgres'
./node_modules/.bin/tsx scripts/lead-campaign-browser-fixture.ts
