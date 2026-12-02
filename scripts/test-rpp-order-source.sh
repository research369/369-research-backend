#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."
PG_BIN=${PG_BIN:-/usr/lib/postgresql/18/bin}
unset DATABASE_URL TEST_DATABASE_URL NODE_OPTIONS NODE_PATH
export LC_ALL=C
tmp=$(mktemp -d /tmp/rpp-read-test-XXXXXX)
cleanup(){ "$PG_BIN/pg_ctl" -D "$tmp/data" -m fast -w stop >/dev/null 2>&1 || true; rm -rf "$tmp"; }
trap cleanup EXIT
"$PG_BIN/initdb" -D "$tmp/data" -U ubuntu --no-locale --encoding=UTF8 --auth=trust >"$tmp/init.log"
"$PG_BIN/pg_ctl" -D "$tmp/data" -l "$tmp/postgres.log" -w start -o "-k $tmp -p 25497 -c listen_addresses='' -c timezone=UTC -c unix_socket_permissions=0700" >/dev/null
"$PG_BIN/createdb" -h "$tmp" -p 25497 -U ubuntu rpp_order_source_test
RPP_TEST_PG_SOCKET="$tmp" RPP_TEST_PG_PORT=25497 node --import tsx --test server/rppReadRouter.test.ts server/rppOrderSource.test.ts server/kwkCalculations.test.ts server/partnerCreditService.test.ts
