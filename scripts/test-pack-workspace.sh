#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
pgbin="$(pg_config --bindir)"
pack_tmp="$(mktemp -d /tmp/369-pack-workspace.XXXXXX)"
cleanup() {
  "$pgbin/pg_ctl" -D "$pack_tmp/data" -m fast stop >/dev/null 2>&1 || true
  rm -rf "$pack_tmp"
}
trap cleanup EXIT
"$pgbin/initdb" -D "$pack_tmp/data" -A trust -U packtest --no-locale >/dev/null
"$pgbin/pg_ctl" -D "$pack_tmp/data" -l "$pack_tmp/pg.log" -o "-h '' -k $pack_tmp -p 51489" -w start >/dev/null
"$pgbin/createdb" -h "$pack_tmp" -p 51489 -U packtest pack_workspace_test
env -i PATH="$PATH" HOME="$HOME" DOTENV_CONFIG_PATH=/dev/null ./node_modules/.bin/tsx scripts/export-ledger-test-schema.ts "$pack_tmp/schema.sql"
"$pgbin/psql" -h "$pack_tmp" -p 51489 -U packtest -d pack_workspace_test -v ON_ERROR_STOP=1 -f "$pack_tmp/schema.sql" >/dev/null
env -i PATH="$PATH" HOME="$HOME" NODE_ENV=test DOTENV_CONFIG_PATH=/dev/null \
  PACK_TEST_DATABASE_URL="postgresql://packtest@localhost:51489/pack_workspace_test?host=$pack_tmp" \
  ./node_modules/.bin/tsx --test server/packWorkspace.test.ts
