import assert from "node:assert/strict";
import test from "node:test";
import { assertMultiBuyAllowsCodes, removeExpiredMultiBuyGifts } from "./publicGiftAuthorization.js";
import { calculateAuthoritativeKwkOrder } from "./kwkCheckoutPricing.js";
import { calculateAuthoritativeShopCheckoutPricing } from "./shopCheckoutPricing.js";
const active = { enabled: true, expiresAt: "2099-01-01T00:00:00Z", mode: "all" as const, products: [] };
const paid = { shopProductId: "test", dosage: "10 mg", price: 100, quantity: 2 };
const gift = { ...paid, price: 0, quantity: 1, isFreeGift: true, variant: "2f3 Gratis (10 mg)" };

test("3 for 2 excludes all code families, including stale or invalid submitted codes", () => {
  for (const field of ["discountCode", "partnerCode", "kwkCode", "rppReferralCode"])
    assert.throws(() => assertMultiBuyAllowsCodes([paid, gift], active, { [field]: "ANY-CODE" }), /MULTIBUY_CODES_NICHT_KOMBINIERBAR/);
});
test("wallet balances and authenticated self-order identity are not code combinations", () => {
  const walletInput = { discountCode: null, creditUsed: 25, kwkCreditUsed: 30, partnerNumber: "OWN-123", kwkCreditToken: "synthetic-session" };
  assert.doesNotThrow(() => assertMultiBuyAllowsCodes([paid, gift], active, walletInput));
  assert.equal(calculateAuthoritativeShopCheckoutPricing({ subtotal: 200, shipping: 8, automaticGlobalDiscount: 0, promotionDiscount: 0, partnerDiscount: 0, partnerCreditUsed: 25 }).total, 183);
  assert.equal(calculateAuthoritativeKwkOrder({ subtotal: 200, shipping: 8, globalDiscount: 0, promoDiscount: 0, kwkCreditUsed: 30, applyReferralDiscount: false }).total, 178);
});
test("without multi-buy benefit, with BAC-only gift, disabled or expired promotion codes remain unaffected", () => {
  for (const [items, config] of [
    [[paid], active],
    [[paid, { ...gift, shopProductId: "bac-wasser-3ml" }], active],
    [[paid, gift], { ...active, enabled: false }],
    [[paid, gift], { ...active, expiresAt: "2020-01-01T00:00:00Z" }],
  ] as const) assert.doesNotThrow(() => assertMultiBuyAllowsCodes(items, config, { discountCode: "NORMAL" }));
});
test("after expiry, only recognizable generated gifts are dropped without changing paid or BAC lines", () => {
  const bac = { ...gift, shopProductId: "bac-wasser-3ml", variant: "3ml" };
  const unrelated = { ...gift, variant: "Custom gift" };
  const items = [paid, gift, bac, unrelated];
  const before = JSON.stringify(items);
  assert.deepEqual(removeExpiredMultiBuyGifts(items, active), items);
  assert.deepEqual(removeExpiredMultiBuyGifts(items, { ...active, enabled: false, expiresAt: "2020-01-01T00:00:00Z" }), [paid, bac, unrelated]);
  assert.equal(JSON.stringify(items), before);
});
