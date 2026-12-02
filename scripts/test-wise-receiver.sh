#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "${WISE_RECEIVER_SANITIZED:-}" != 1 ]]; then
  exec env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 NODE_ENV=test \
    WISE_RECEIVER_SANITIZED=1 DOTENV_CONFIG_PATH=/dev/null DATABASE_URL='' RAILWAY_DB_URL='' \
    bash "$0" "$@"
fi
PG_BIN="$(pg_config --bindir)"
TEST_ROOT="$(mktemp -d /tmp/369-wise-receiver.XXXXXX)"
mkdir "$TEST_ROOT/socket"
cleanup() { "$PG_BIN/pg_ctl" -D "$TEST_ROOT/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$TEST_ROOT"; }
trap cleanup EXIT
"$PG_BIN/initdb" -D "$TEST_ROOT/data" -A trust -U wise_fixture >/dev/null
"$PG_BIN/pg_ctl" -D "$TEST_ROOT/data" -l "$TEST_ROOT/postgres.log" -o "-k $TEST_ROOT/socket -h 127.0.0.1 -p 55448" start >/dev/null
"$PG_BIN/createdb" -h "$TEST_ROOT/socket" -p 55448 -U wise_fixture wise_webhook_fixture
export WISE_TEST_DATABASE_URL='postgresql://wise_fixture@127.0.0.1:55448/wise_webhook_fixture'
export WISE_ISOLATED_POSTGRES=true
./node_modules/.bin/tsx --test "$@" server/wiseWebhookReceiver.postgres.test.ts
