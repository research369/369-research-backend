#!/usr/bin/env bash
set -euo pipefail

# Explicit fixture owner for the existing ci-test-manifest.mjs:
# server/widgetStatusMailNative.test.ts
# No existing fixture/test is excluded or reclassified by this harness.
PG_BIN="${WIDGET_TEST_PG_BIN:-/usr/lib/postgresql/16/bin}"
for binary in initdb pg_ctl; do
  test -x "$PG_BIN/$binary" || { echo "PostgreSQL 16 fixture binary unavailable: $binary" >&2; exit 1; }
done
ROOT="$(mktemp -d /tmp/widget-statusmail-XXXXXX)"
cleanup() {
  if test -f "$ROOT/data/postmaster.pid"; then
    "$PG_BIN/pg_ctl" -D "$ROOT/data" -m fast -w stop || return 1
  fi
  case "$ROOT" in /tmp/widget-statusmail-*) rm -rf -- "$ROOT" ;; *) return 1 ;; esac
}
trap cleanup EXIT
mkdir -m 700 "$ROOT/socket"
"$PG_BIN/initdb" -D "$ROOT/data" --auth=trust --username=widget_fixture --encoding=UTF8 --no-locale > "$ROOT/init.log"
"$PG_BIN/pg_ctl" -D "$ROOT/data" -l "$ROOT/postgres.log" -o "-k $ROOT/socket -c listen_addresses=''" -w start

echo 'Running widget tests in fresh local Unixsocket-only PostgreSQL fixture'
env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 TZ=UTC NODE_ENV=test \
  DATABASE_URL='' RAILWAY_DB_URL='' DOTENV_CONFIG_PATH=/dev/null RESEND_API_KEY='' \
  WIDGET_STATUS_MAIL_ENABLED=false WIDGET_TEST_PG_SOCKET="$ROOT/socket" WIDGET_TEST_PG_USER=widget_fixture \
  "$(command -v node)" --import tsx --test server/widgetStatusMail*.test.ts
