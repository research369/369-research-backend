#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "${WISE_CONFIG_SANITIZED:-}" != 1 ]]; then
  exec env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 NODE_ENV=test \
    WISE_CONFIG_SANITIZED=1 DOTENV_CONFIG_PATH=/dev/null DATABASE_URL='' RAILWAY_DB_URL='' \
    bash "$0" "$@"
fi
PG_BIN="$(pg_config --bindir)"
TEST_ROOT="$(mktemp -d /tmp/369-wise-config.XXXXXX)"
mkdir "$TEST_ROOT/socket"
cleanup() { "$PG_BIN/pg_ctl" -D "$TEST_ROOT/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$TEST_ROOT"; }
trap cleanup EXIT
"$PG_BIN/initdb" -D "$TEST_ROOT/data" -A trust -U wise_config_fixture >/dev/null
"$PG_BIN/pg_ctl" -D "$TEST_ROOT/data" -l "$TEST_ROOT/postgres.log" -o "-k $TEST_ROOT/socket -h 127.0.0.1 -p 55459" start >/dev/null
"$PG_BIN/createdb" -h "$TEST_ROOT/socket" -p 55459 -U wise_config_fixture wise_config_fixture
export DATABASE_URL='postgresql://wise_config_fixture@127.0.0.1:55459/wise_config_fixture'
export WISE_CONFIG_PG_FIXTURE=true
./node_modules/.bin/tsx --test "$@" server/wisePaymentConfig.postgres.test.ts
