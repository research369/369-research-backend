#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "${CHECKOUT_STOCK_SANITIZED:-}" != 1 ]]; then
  exec env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 NODE_ENV=test CHECKOUT_STOCK_SANITIZED=1 SCREENSHOT_TEST_SANITIZED=1 DOTENV_CONFIG_PATH=/dev/null DATABASE_URL='' RAILWAY_DB_URL='' RESEND_API_KEY='' BUNQ_API_KEY='' JWT_SECRET='synthetic-fixture-not-account-secret' bash "$0"
fi
PG_BIN="$(pg_config --bindir)"
ROOT="$(mktemp -d /tmp/369-checkout-stock.XXXXXX)"
cleanup() { "$PG_BIN/pg_ctl" -D "$ROOT/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf -- "$ROOT"; }
trap cleanup EXIT
"$PG_BIN/initdb" -D "$ROOT/data" -A trust -U postgres >/dev/null
"$PG_BIN/pg_ctl" -D "$ROOT/data" -l "$ROOT/postgres.log" -o "-k $ROOT -h 127.0.0.1 -p 55446" start >/dev/null
"$PG_BIN/createdb" -h 127.0.0.1 -p 55446 -U postgres ops_rehearsal
./node_modules/.bin/tsx scripts/export-ledger-test-schema.ts "$ROOT/schema.sql"
"$PG_BIN/psql" -h 127.0.0.1 -p 55446 -U postgres -d ops_rehearsal -v ON_ERROR_STOP=1 -f "$ROOT/schema.sql" >/dev/null
DATABASE_URL=postgresql://postgres@127.0.0.1:55446/ops_rehearsal OPS_ISOLATED_REHEARSAL=true ./node_modules/.bin/tsx --test server/checkoutStock.postgres.test.ts
./node_modules/.bin/tsx --test server/checkoutStockIdentity.test.ts server/orderItemIdentity.test.ts server/articleRouter.test.ts server/publicCheckoutPricing.test.ts server/publicGiftAuthorization.test.ts server/nasalSalesPolicy.test.ts server/screenshotOrderContract.test.ts
