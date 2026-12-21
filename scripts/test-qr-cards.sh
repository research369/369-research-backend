#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
pgbin="$(pg_config --bindir)"
qr_tmp="$(mktemp -d /tmp/369-qr-cards.XXXXXX)"
cleanup() {
  "$pgbin/pg_ctl" -D "$qr_tmp/data" -m fast stop >/dev/null 2>&1 || true
  rm -rf "$qr_tmp"
}
trap cleanup EXIT
"$pgbin/initdb" -D "$qr_tmp/data" -A trust -U qrtest --no-locale >/dev/null
"$pgbin/pg_ctl" -D "$qr_tmp/data" -l "$qr_tmp/pg.log" -o "-h '' -k $qr_tmp -p 51492" -w start >/dev/null
"$pgbin/createdb" -h "$qr_tmp" -p 51492 -U qrtest qr_card_test
env -i PATH="$PATH" HOME="$HOME" DOTENV_CONFIG_PATH=/dev/null ./node_modules/.bin/tsx scripts/export-ledger-test-schema.ts "$qr_tmp/schema.sql"
"$pgbin/psql" -h "$qr_tmp" -p 51492 -U qrtest -d qr_card_test -v ON_ERROR_STOP=1 -f "$qr_tmp/schema.sql" >/dev/null
env -i PATH="$PATH" HOME="$HOME" NODE_ENV=test DOTENV_CONFIG_PATH=/dev/null \
  QR_TEST_DATABASE_URL="postgresql://qrtest@localhost:51492/qr_card_test?host=$qr_tmp" \
  ./node_modules/.bin/tsx --test --test-concurrency=1 server/productQrCard.postgres.test.ts server/productQrLot.postgres.test.ts
env -i PATH="$PATH" HOME="$HOME" NODE_ENV=test DOTENV_CONFIG_PATH=/dev/null \
  QR_TEST_DATABASE_URL="postgresql://qrtest@localhost:51492/qr_card_test?host=$qr_tmp" \
  ./node_modules/.bin/tsx --test server/lotDirectory.postgres.test.ts

# Video fixture creates its own schema in an empty database on the same isolated socket.
"$pgbin/createdb" -h "$qr_tmp" -p 51492 -U qrtest qr_video_test
env -i PATH="$PATH" HOME="$HOME" NODE_ENV=test DOTENV_CONFIG_PATH=/dev/null \
  QR_TEST_DATABASE_URL="postgresql://qrtest@localhost:51492/qr_video_test?host=$qr_tmp" \
  ./node_modules/.bin/tsx --test server/productQrVideos.postgres.test.ts
