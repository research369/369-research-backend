#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
PG_BIN=${PG_BIN:-/usr/lib/postgresql/16/bin}
if [[ ! -x "$PG_BIN/initdb" || ! -x "$PG_BIN/pg_ctl" ]]; then echo 'Local PostgreSQL 16 binaries required' >&2; exit 1; fi
if [[ "$(id -un)" != ubuntu ]]; then echo 'This isolated harness expects the ubuntu sandbox user' >&2; exit 1; fi
tmp=$(mktemp -d /tmp/rpp-read-test-XXXXXX)
cleanup() {
  "$PG_BIN/pg_ctl" -D "$tmp/data" -m immediate -w stop >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT
"$PG_BIN/initdb" -D "$tmp/data" --no-locale --encoding=UTF8 --auth=trust >"$tmp/init.log"
"$PG_BIN/pg_ctl" -D "$tmp/data" -l "$tmp/postgres.log" -w start -o "-k $tmp -p 25497 -c listen_addresses='' -c unix_socket_permissions=0700" >/dev/null
RPP_TEST_PG_SOCKET="$tmp" RPP_TEST_PG_PORT=25497 node --import tsx --test server/rppReadRouter.test.ts
