#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."
# env -i is deliberate: no live database, delivery credentials, preload hooks or .env.
if [[ "${EXTERNAL_AGENT_TEST_SANITIZED:-}" != "1" ]]; then
  exec env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 NODE_ENV=test \
    EXTERNAL_AGENT_TEST_SANITIZED=1 DOTENV_CONFIG_PATH=/dev/null DATABASE_URL='' RAILWAY_DB_URL='' \
    JWT_SECRET='synthetic-local-external-agent-jwt-not-a-real-credential' \
    RESEND_API_KEY='' BUNQ_API_KEY='' FORGE_API_KEY='' DHL_API_KEY='' DHL_TRACKING_API_KEY='' \
    WAWI_INTERNAL_KEY='' ADMIN_PASSWORD='' bash "$0"
fi
PG_BIN="$(pg_config --bindir)"
TEST_ROOT="$(mktemp -d /tmp/369-external-agents.XXXXXX)"
mkdir "$TEST_ROOT/socket"
chmod 700 "$TEST_ROOT" "$TEST_ROOT/socket"
cleanup() { "$PG_BIN/pg_ctl" -D "$TEST_ROOT/data" -m immediate -w stop >/dev/null 2>&1 || true; rm -rf "$TEST_ROOT"; }
trap cleanup EXIT
"$PG_BIN/initdb" -D "$TEST_ROOT/data" -A trust -U external_agent_local --no-locale --encoding=UTF8 >"$TEST_ROOT/init.log"
"$PG_BIN/pg_ctl" -D "$TEST_ROOT/data" -l "$TEST_ROOT/postgres.log" -w start \
  -o "-k $TEST_ROOT/socket -h '' -p 55466 -c timezone=UTC -c unix_socket_permissions=0700 -c max_connections=30" >/dev/null
"$PG_BIN/createdb" -h "$TEST_ROOT/socket" -p 55466 -U external_agent_local external_agent_local
export EXTERNAL_AGENT_TEST_PG_SOCKET="$TEST_ROOT/socket"
export EXTERNAL_AGENT_TEST_PG_PORT=55466
./node_modules/.bin/tsx --test server/externalAgentService.test.ts server/externalAgentService.postgres.test.ts
# DB-free local HTTP contract tests; never initialize the live server here.
./node_modules/.bin/tsx --test server/externalAgentRouter.test.ts
./node_modules/.bin/tsx --test server/agentBatchMeasurement.postgres.test.ts
