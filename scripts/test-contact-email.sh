#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."
PG_BIN=${PG_BIN:-/usr/lib/postgresql/16/bin}
unset DATABASE_URL TEST_DATABASE_URL RAILWAY_DB_URL NODE_OPTIONS NODE_PATH
export LC_ALL=C DOTENV_CONFIG_PATH=/dev/null
tmp=$(mktemp -d /tmp/contact-email-test-XXXXXX)
cleanup(){ "$PG_BIN/pg_ctl" -D "$tmp/data" -m fast -w stop >/dev/null 2>&1 || true; rm -rf "$tmp"; }
trap cleanup EXIT
"$PG_BIN/initdb" -D "$tmp/data" -U contact_test --no-locale --encoding=UTF8 --auth=trust >"$tmp/init.log"
"$PG_BIN/pg_ctl" -D "$tmp/data" -l "$tmp/postgres.log" -w start -o "-k $tmp -p 56453 -c listen_addresses='127.0.0.1' -c timezone=UTC -c unix_socket_permissions=0700" >/dev/null
CONTACT_EMAIL_TEST_DATABASE_URL=postgres://contact_test@127.0.0.1:56453/postgres node --import tsx --test --test-concurrency=1 server/contactEmailCorrection.postgres.test.ts server/contactEmailCorrection.route.test.ts
