#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "${CI_EXTRA_SANITIZED:-}" != 1 ]]; then
  exec env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 NODE_ENV=test \
    CI_EXTRA_SANITIZED=1 DOTENV_CONFIG_PATH=/dev/null DATABASE_URL='' RAILWAY_DB_URL='' \
    RESEND_API_KEY='' RESEND_WEBHOOK_SECRET='' BUNQ_API_KEY='' FORGE_API_KEY='' \
    DHL_API_KEY='' DHL_TRACKING_API_KEY='' DHL_BUSINESS_USERNAME='' DHL_BUSINESS_PASSWORD='' \
    WAWI_INTERNAL_KEY='' ADMIN_PASSWORD='' JWT_SECRET='synthetic-ci-only-not-a-real-account-secret' \
    bash "$0" "$@"
fi
case "${1:-}" in
  dhl-returns) prefix=369-dhl-returns; role=returns_test; port=51494; database=manus_dhl_returns_20261209; listen='' ;;
  permissions) prefix=369-permissions-pg; role=ubuntu; port=55436; database=postgres; listen='' ;;
  ledger) prefix=369-ledger-ci; role=ledger; port=55448; database=ledger_isolated; listen=127.0.0.1 ;;
  invitation-read) prefix=369-partner-invitation-read; role=invitation_read_local; port=55476; database=postgres; listen='' ;;
  *) echo 'Unknown isolated fixture' >&2; exit 1 ;;
esac
PG_BIN="$(pg_config --bindir)"
fixture_root="$(mktemp -d "/tmp/$prefix.XXXXXX")"
mkdir "$fixture_root/socket"
cleanup() {
  "$PG_BIN/pg_ctl" -D "$fixture_root/data" -m immediate stop >/dev/null 2>&1 || true
  case "$fixture_root" in /tmp/369-dhl-returns.*|/tmp/369-permissions-pg.*|/tmp/369-ledger-ci.*|/tmp/369-partner-invitation-read.*) rm -rf -- "$fixture_root" ;; esac
}
trap cleanup EXIT
"$PG_BIN/initdb" -D "$fixture_root/data" -A trust -U "$role" >/dev/null
"$PG_BIN/pg_ctl" -D "$fixture_root/data" -l "$fixture_root/postgres.log" -o "-k $fixture_root/socket -h '$listen' -p $port" start >/dev/null
if [[ "$database" != postgres ]]; then "$PG_BIN/createdb" -h "$fixture_root/socket" -p "$port" -U "$role" "$database"; fi
case "$1" in
  dhl-returns)
    export DHL_RETURNS_TEST_DATABASE_URL="postgresql://$role@localhost:$port/$database?host=$fixture_root/socket"
    node --import tsx --test server/dhlReturnsStore.test.ts ;;
  permissions)
    export PERMISSIONS_TEST_PG_SOCKET="$fixture_root/socket" PERMISSIONS_TEST_PG_PORT="$port"
    node --import tsx --test server/permissionsHardening.postgres.test.ts
    # Keep workflow files unchanged; run agent authorization coverage in the
    # existing permissions CI job with its own separately sanitized fixture.
    bash scripts/test-external-agents.sh ;;
  ledger)
    node --import tsx scripts/export-ledger-test-schema.ts
    export LEDGER_LOCAL_POSTGRES=true
    node --import tsx --test server/partnerFinancialHardening.postgres.test.ts ;;
  invitation-read)
    node --import tsx scripts/export-ledger-test-schema.ts "$fixture_root/schema.sql"
    "$PG_BIN/psql" -h "$fixture_root/socket" -p "$port" -U "$role" -d "$database" -v ON_ERROR_STOP=1 -f "$fixture_root/schema.sql" >/dev/null
    export PARTNER_INVITATION_READ_TEST_PG_SOCKET="$fixture_root/socket" PARTNER_INVITATION_READ_TEST_SANITIZED=1
    node --import tsx --test server/partnerInvitationRead.postgres.test.ts ;;
esac
