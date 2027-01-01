#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export DATABASE_URL='' RAILWAY_DB_URL='' DOTENV_CONFIG_PATH=/dev/null RESEND_API_KEY='' WISE_API_TOKEN='' BUNQ_API_KEY='' DHL_API_KEY=''
RPP_LOCAL_BIN="$(pg_config --bindir)"
RPP_LOCAL_ROOT="$(mktemp -d /tmp/369-rpp-eligibility.XXXXXXXX)"
mkdir "$RPP_LOCAL_ROOT/socket"
cleanup(){ "$RPP_LOCAL_BIN/pg_ctl" -D "$RPP_LOCAL_ROOT/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$RPP_LOCAL_ROOT"; }
trap cleanup EXIT
"$RPP_LOCAL_BIN/initdb" -D "$RPP_LOCAL_ROOT/data" -A trust -U postgres >/dev/null
"$RPP_LOCAL_BIN/pg_ctl" -D "$RPP_LOCAL_ROOT/data" -l "$RPP_LOCAL_ROOT/postgres.log" -o "-k $RPP_LOCAL_ROOT/socket -h 127.0.0.1 -p 55446" start >/dev/null
./node_modules/.bin/tsx scripts/export-ledger-test-schema.ts "$RPP_LOCAL_ROOT/schema.sql"
"$RPP_LOCAL_BIN/createdb" -h "$RPP_LOCAL_ROOT/socket" -p 55446 -U postgres ops_rehearsal
for rpp_sql in "$RPP_LOCAL_ROOT/schema.sql" drizzle/migrations/0026_operations_console.sql drizzle/migrations/0027_operations_drafts.sql drizzle/migrations/0040_manuel_partner_benefit_block.sql; do
 "$RPP_LOCAL_BIN/psql" -h "$RPP_LOCAL_ROOT/socket" -p 55446 -U postgres -d ops_rehearsal -v ON_ERROR_STOP=1 -f "$rpp_sql" >/dev/null
done
export DATABASE_URL=postgresql://postgres@127.0.0.1:55446/ops_rehearsal OPS_ISOLATED_REHEARSAL=true
./node_modules/.bin/tsx --test server/rppCheckout.postgres.test.ts
