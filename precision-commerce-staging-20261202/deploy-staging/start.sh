#!/bin/sh
set -eu
cd "$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
# Guard runs before requiring pg or importing any application module.
node deploy-staging/guard.cjs
# Only own pre-existing empty DB; no CREATE DATABASE, no production data import.
node deploy-staging/bootstrap-base.cjs
# Runtime initialization remains exactly the original npm run start.
# No quote/create traffic until the separate post-ready task blocker succeeds.
exec npm run start
