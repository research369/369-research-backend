import assert from "node:assert/strict";
import test from "node:test";
import { calculateAutomaticGlobalDiscount, calculateAuthoritativeShipping, calculatePromoDiscount } from "./kwkCheckoutPricing.js";
import { repricePublicCheckoutItems } from "./publicCheckoutPricing.js";
import { calculateAuthoritativeShopCheckoutPricing } from "./shopCheckoutPricing.js";
import { calculateAuthoritativeKwkOrder } from "./kwkCheckoutPricing.js";
import { calculateProgramDiscount } from "./partnerProgramService.js";
import { calculateRppCheckoutSnapshot, isRppCheckoutEnabled, runRppCheckoutInTransaction, type RppCheckoutProvider, type RppLockedEligibility, type RppServerCheckoutFacts } from "./rppCheckoutAdapter.js";

const now = new Date("2026-11-29T00:00:00Z");
const newCustomer: RppLockedEligibility = {
  kind: "referred_new_customer", partnerId: "rpp-partner-1", consentId: "consent-1", consentActive: true, activePartner: true,
  customerIdentityId: "identity-1", attributionProofId: "proof-1", attributionValidUntil: "2026-12-31T00:00:00Z",
  attributionVerified: true, notSelfReferral: true, firstQualifyingPurchase: true, commissionPercent: 10,
};
const selfOrder: RppLockedEligibility = {
  kind: "partner_self_order", partnerId: "rpp-partner-1", authenticatedPartnerId: "rpp-partner-1",
  consentId: "consent-1", consentActive: true, activePartner: true, sessionVerified: true, commissionPercent: 10,
};
function facts(extra: Partial<RppServerCheckoutFacts> = {}): RppServerCheckoutFacts {
  return { storeKey: "369research", orderSource: "shop", isSpecialOrder: false,
    hasPartnerOrCreatorBenefit: false, hasKwkBenefit: false, campaignAllowsRpp: true,
    subtotal: 100, shipping: 8, automaticGlobalDiscount: 0, promotionDiscount: 0,
    shopActionPercentage: 0, shopActionPolicyId: "server-policy-v1", ...extra };
}

test("default flag off, exact opt-in only; out-of-scope flows and disabled mode never call provider", async () => {
  for (const value of [undefined, "", "TRUE", "1", "false"]) assert.equal(isRppCheckoutEnabled({ RPP_CHECKOUT_ENABLED: value }), false);
  assert.equal(isRppCheckoutEnabled({ RPP_CHECKOUT_ENABLED: "true" }), true);
  let calls = 0;
  const provider: RppCheckoutProvider<{}, {}> = {
    async lockAndResolve() { calls++; throw Error("MUST_NOT_CALL"); },
    async persistAndClaim() { calls++; throw Error("MUST_NOT_CALL"); },
  };
  for (const [enabled, f] of [
    [false, facts()], [true, facts({ orderSource: "wawi_manual" })],
    [true, facts({ storeKey: "peps4pets" })], [true, facts({ isSpecialOrder: true })],
  ] as const) {
    assert.deepEqual(await runRppCheckoutInTransaction({ enabled, facts: f, tx: {}, serverContext: {}, provider,
      async commitOrder(snapshot) { assert.equal(snapshot, null); return { orderId: "legacy", newlyCreated: true }; } }),
      { orderId: "legacy", newlyCreated: true });
  }
  assert.equal(calls, 0);
  await assert.rejects(runRppCheckoutInTransaction({ enabled: true, facts: facts(), tx: {}, serverContext: {},
    async commitOrder() { throw Error("MUST_NOT_COMMIT"); } }), /RPP_INTEGRATION_NOT_CONFIGURED/);
});

test("strict threshold: exactly 25% is full; only strictly greater halves self-discount and commission", () => {
  for (const [campaign, percent, amount, commission] of [[24.99, 15, 15, 8.5], [25, 15, 15, 8.5], [25.0001, 7.5, 7.5, 4.63], [50, 7.5, 7.5, 4.63]]) {
    const p = calculateRppCheckoutSnapshot(facts({ shopActionPercentage: campaign }), selfOrder, now);
    assert.equal(p.discountPercentage, percent);
    assert.equal(p.discountAmount, amount);
    assert.equal(p.commissionAmount, commission);
    assert.equal(p.commissionHalved, campaign > 25);
  }
});

test("10% referred first purchase never halves, but its RPP commission does above 25%", () => {
  const p = calculateRppCheckoutSnapshot(facts({ shopActionPercentage: 30 }), newCustomer, now);
  assert.equal(p.discountPercentage, 10); assert.equal(p.discountAmount, 10);
  assert.equal(p.commissionBase, 90); assert.equal(p.commissionAmount, 4.5); assert.equal(p.total, 98);
});

test("actual catalogue repricing and valid sequential general discounts feed adapter, browser price is ignored", () => {
  const repriced = repricePublicCheckoutItems([{ shopProductId: "synthetic", price: 0.01, quantity: 1 }], [{
    sku: "synthetic", shopProductId: "synthetic", name: "Synthetic", sellingPrice: "100.00", salePrice: null,
    variants: [], isActive: 1, shopVisible: 1,
  }]);
  assert.equal(repriced.subtotal, 100);
  const automatic = calculateAutomaticGlobalDiscount(repriced.subtotal, 10);
  const promo = calculatePromoDiscount({ subtotal: repriced.subtotal, items: repriced.items,
    promo: { discountType: "percent", percentage: 20, fixedAmount: 0 }, precedingProductDiscount: automatic });
  assert.equal(automatic, 10); assert.equal(promo, 18);
  const shipping = calculateAuthoritativeShipping({ country: "DE", items: [] });
  const p = calculateRppCheckoutSnapshot(facts({ subtotal: repriced.subtotal, shipping,
    automaticGlobalDiscount: automatic, promotionDiscount: promo, shopActionPercentage: 20 }), selfOrder, now);
  assert.equal(p.discountAmount, 10.8); assert.equal(p.commissionBase, 61.2);
  assert.equal(p.totalDiscount, 38.8); assert.equal(p.total, 69.2);
});

test("fixed promotion, clamp, free goods, zero merchandise, cold shipping and cent rounding", () => {
  const promo = calculatePromoDiscount({ subtotal: 20, items: [{ price: 20, quantity: 1 }],
    promo: { discountType: "fixed", percentage: 0, fixedAmount: 7 }, precedingProductDiscount: 5 });
  assert.equal(promo, 7);
  const p = calculateRppCheckoutSnapshot(facts({ subtotal: 20, shipping: 15, automaticGlobalDiscount: 5, promotionDiscount: promo }), newCustomer, now);
  assert.equal(p.discountAmount, 0.8); assert.equal(p.total, 22.2);
  const capped = calculateRppCheckoutSnapshot(facts({ subtotal: 20, automaticGlobalDiscount: 19, promotionDiscount: 100 }), selfOrder, now);
  assert.equal(capped.discountAmount, 0); assert.equal(capped.total, 8);
  const zero = calculateRppCheckoutSnapshot(facts({ subtotal: 0, shipping: 15 }), newCustomer, now);
  assert.equal(zero.discountAmount, 0); assert.equal(zero.commissionAmount, 0); assert.equal(zero.total, 15);
  const cents = calculateRppCheckoutSnapshot(facts({ subtotal: 0.15, shipping: 0, shopActionPercentage: 26 }), selfOrder, now);
  assert.equal(cents.discountAmount, 0.01);
});

test("proof, consent, identity, partner session, expiry and price facts fail closed", () => {
  const bad: Array<Partial<RppLockedEligibility>> = [
    { consentActive: false as true }, { consentId: "" }, { attributionVerified: false as true },
    { activePartner: false as true },
    { notSelfReferral: false as true }, { firstQualifyingPurchase: false as true },
    { attributionProofId: "" }, { customerIdentityId: "" }, { attributionValidUntil: "2026-11-29T00:00:00Z" },
  ];
  for (const update of bad) assert.throws(() => calculateRppCheckoutSnapshot(facts(), { ...newCustomer, ...update } as RppLockedEligibility, now));
  assert.throws(() => calculateRppCheckoutSnapshot(facts(), { ...selfOrder, authenticatedPartnerId: "other" }, now), /RPP_PARTNER_SESSION_INVALID/);
  assert.throws(() => calculateRppCheckoutSnapshot(facts(), { ...selfOrder, sessionVerified: false } as unknown as RppLockedEligibility, now), /RPP_PARTNER_SESSION_INVALID/);
  for (const patch of [{ subtotal: NaN }, { subtotal: -1 }, { promotionDiscount: Infinity }, { shopActionPercentage: NaN }, { shopActionPolicyId: "" }]) {
    assert.throws(() => calculateRppCheckoutSnapshot(facts(patch), newCustomer, now));
  }
});

test("RPP excludes Creator/partner, KWK and exclusive campaigns without modifying their own calculations", () => {
  assert.throws(() => calculateRppCheckoutSnapshot(facts({ hasPartnerOrCreatorBenefit: true }), newCustomer, now), /RPP_PARTNER_CREATOR_EXCLUDED/);
  assert.throws(() => calculateRppCheckoutSnapshot(facts({ hasKwkBenefit: true }), newCustomer, now), /RPP_KWK_EXCLUDED/);
  assert.throws(() => calculateRppCheckoutSnapshot(facts({ campaignAllowsRpp: false }), newCustomer, now), /RPP_CAMPAIGN_EXCLUDED/);
  const kwk = calculateAuthoritativeKwkOrder({ subtotal: 100, shipping: 8, promoDiscount: 20, kwkCreditUsed: 0, applyReferralDiscount: true });
  assert.equal(kwk.kwkDiscount, 8); assert.equal(kwk.total, 80);
  const partner = calculateAuthoritativeShopCheckoutPricing({ subtotal: 100, shipping: 8, automaticGlobalDiscount: 0,
    promotionDiscount: 20, partnerDiscount: calculateProgramDiscount(100, 20, 15), partnerCreditUsed: 0 });
  assert.equal(partner.partnerDiscount, 12); assert.equal(partner.total, 76);
});

// Synthetic transactional harness: NO sockets, real DB, customers, stock, mail or orders.
// The separate existing priorityOrderIntegrity.test.ts exercises the real router and PostgreSQL stock path.
type State = { stock: number; orders: Record<string, { orderId: string; discount: number }>; claimed: string[]; history: string[]; snapshots: number };
function harness(initial: Partial<State> = {}) {
  let state: State = { stock: 1, orders: {}, claimed: [], history: [], snapshots: 0, ...initial };
  let queue = Promise.resolve();
  let calls = 0;
  const provider: RppCheckoutProvider<State, { identity: string }> = {
    async lockAndResolve(tx, context) {
      calls++;
      if (tx.history.includes(context.identity)) throw Error("RPP_NOT_FIRST_PURCHASE");
      if (tx.claimed.includes("proof-1")) throw Error("RPP_PROOF_REPLAY");
      return { ...newCustomer, customerIdentityId: context.identity };
    },
    async persistAndClaim(tx, _orderId, snapshot) {
      if (tx.claimed.includes(snapshot.attributionProofId!)) throw Error("RPP_PROOF_REPLAY");
      tx.claimed.push(snapshot.attributionProofId!); tx.snapshots++;
    },
  };
  function checkout(key: string, identity: string, opts: { failStock?: boolean; failAfterStock?: boolean; failClaim?: boolean; bodyPrice?: number } = {}) {
    const run = async () => {
      const tx: State = structuredClone(state);
      // Matches the real router's receipt-first branch, before adapter entry.
      if (tx.orders[key]) return tx.orders[key];
      const injected = opts.failClaim ? { ...provider, async persistAndClaim() { throw Error("SYNTHETIC_CLAIM_FAILURE"); } } : provider;
      const r = await runRppCheckoutInTransaction({ enabled: true, tx, serverContext: { identity }, provider: injected, now, facts: facts(),
        async commitOrder(snapshot) {
          assert.ok(snapshot);
          if (opts.failStock || tx.stock < 1) throw Error("SYNTHETIC_STOCK_UNAVAILABLE");
          tx.stock--;
          if (opts.failAfterStock) throw Error("SYNTHETIC_ORDER_FAILURE");
          tx.history.push(identity);
          tx.orders[key] = { orderId: `order-${key}`, discount: snapshot.discountAmount };
          return { ...tx.orders[key], newlyCreated: true };
        },
      });
      state = tx; return { orderId: r.orderId, discount: r.discount };
    };
    const result = queue.then(run); queue = result.then(() => undefined, () => undefined); return result;
  }
  return { checkout, state: () => state, calls: () => calls };
}

test("atomic stock failure, order failure and proof-claim failure roll back all synthetic state", async () => {
  for (const failure of [{ failStock: true }, { failAfterStock: true }, { failClaim: true }]) {
    const h = harness();
    await assert.rejects(h.checkout("a", "identity-1", failure), /SYNTHETIC_/);
    assert.deepEqual(h.state(), { stock: 1, orders: {}, claimed: [], history: [], snapshots: 0 });
    assert.equal((await h.checkout("a", "identity-1")).discount, 10);
    assert.equal(h.state().stock, 0); assert.equal(h.state().snapshots, 1);
  }
});

test("receipt replay cannot re-debit stock or re-claim proof; first purchase wins concurrency", async () => {
  const h = harness({ stock: 3 });
  const [a, replay] = await Promise.all([h.checkout("same", "identity-1"), h.checkout("same", "identity-1")]);
  assert.deepEqual(a, replay); assert.equal(h.calls(), 1); assert.equal(h.state().stock, 2); assert.equal(h.state().snapshots, 1);
  await assert.rejects(h.checkout("another", "identity-1"), /RPP_NOT_FIRST_PURCHASE/);
  await assert.rejects(h.checkout("different-identity", "identity-2"), /RPP_PROOF_REPLAY/);
  assert.equal(h.state().stock, 2);
  const race = harness({ stock: 3 });
  const results = await Promise.allSettled([race.checkout("one", "identity-1"), race.checkout("two", "identity-1")]);
  assert.deepEqual(results.map(r => r.status), ["fulfilled", "rejected"]);
  assert.equal(race.state().stock, 2); assert.equal(race.state().snapshots, 1);
});

test("non-RPP previous purchase blocks first-purchase benefit; no browser amount used", async () => {
  const h = harness({ history: ["identity-1"] });
  await assert.rejects(h.checkout("a", "identity-1", { bodyPrice: 0.01 }), /RPP_NOT_FIRST_PURCHASE/);
  assert.equal(h.state().stock, 1);
  const fresh = harness();
  assert.equal((await fresh.checkout("b", "identity-2", { bodyPrice: 0.01 })).discount, 10);
});
