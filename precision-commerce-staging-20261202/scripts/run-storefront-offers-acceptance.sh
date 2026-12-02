#!/usr/bin/env bash
set -u
ROOT=/home/ubuntu/369-product-selection-20261202
BACKEND="$ROOT/candidate/backend"
NODE=/home/ubuntu/.nvm/versions/node/v22.23.4/bin/node
PATH_CLEAN=/home/ubuntu/.nvm/versions/node/v22.23.4/bin:/usr/bin:/bin
LABEL=${1:?Unique evidence label required}
MODE=${2:-offers}
case "$LABEL" in *[!a-zA-Z0-9-]*|'') echo 'Invalid label' >&2; exit 2 ;; esac
case "$MODE" in offers|types|existing|fixture) ;; *) echo 'Invalid mode' >&2; exit 2 ;; esac
LOG="$ROOT/evidence/backend-$LABEL-$MODE.log"
EXIT="$ROOT/evidence/backend-$LABEL-$MODE.exit"
if [ -e "$LOG" ] || [ -e "$EXIT" ]; then echo 'Evidence exists; refusing overwrite' >&2; exit 2; fi
cd "$BACKEND" || exit 2
case "$MODE" in
  offers) args=("$NODE" --experimental-test-module-mocks --import tsx --test --test-concurrency=1 server/storefrontProductOffers.test.ts server/storefrontProductOffersRouter.test.ts) ;;
  types) args=("$NODE" ./node_modules/typescript/bin/tsc --noEmit) ;;
  existing) args=("$NODE" --import tsx --test --test-concurrency=1 server/articleRouter.test.ts server/mainshopCheckoutIntegration.test.ts server/mainshopCheckoutParity.test.ts server/publicCheckoutPricing.test.ts server/precisionCommerce.test.ts server/vialOnlyMainshop.test.ts) ;;
  fixture) args=("$NODE" --import tsx scripts/export-storefront-offers-fixture.ts) ;;
esac
printf '[Backend Offers] START %s %s: no external network, empty environment, Node22.23.4\n' "$LABEL" "$MODE"
sudo unshare --net /bin/bash -c 'ip link set lo up; exec /usr/sbin/runuser -u ubuntu -- "$@"' _ \
  /usr/bin/env -i HOME=/home/ubuntu PATH="$PATH_CLEAN" NODE_ENV=test DATABASE_URL= "${args[@]}" > "$LOG" 2>&1
code=$?
printf '%s\n' "$code" > "$EXIT"
printf '[Backend Offers] END exit=%s; %s\n' "$code" "$LOG"
tail -25 "$LOG"
exit "$code"
