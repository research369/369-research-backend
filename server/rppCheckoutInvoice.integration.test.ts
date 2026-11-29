import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { calculateRppCheckoutSnapshot, type RppLockedEligibility, type RppServerCheckoutFacts } from "./rppCheckoutAdapter.js";

// Explicitly supplied path keeps this independent of a particular worktree name.
// No network or DB connection, invoice storage or actual customer/order writes.
const frontendRoot = process.env.RPP_FRONTEND_ROOT;
test("synthetic RPP snapshot reconciles with actual frontend invoice and split-invoice generator", { skip: !frontendRoot && "set RPP_FRONTEND_ROOT to the frontend worktree" }, async () => {
  const { generateInvoices } = await import(pathToFileURL(resolve(frontendRoot!, "client/src/lib/invoiceGenerator.ts")).href);
  const eligibility: RppLockedEligibility = {
    kind: "referred_new_customer", partnerId: "synthetic-partner", consentId: "synthetic-consent", consentActive: true, activePartner: true,
    customerIdentityId: "synthetic-identity", attributionProofId: "synthetic-proof", attributionValidUntil: "2030-01-01T00:00:00Z",
    attributionVerified: true, notSelfReferral: true, firstQualifyingPurchase: true, commissionPercent: 10,
  };
  const common: RppServerCheckoutFacts = {
    storeKey: "369research", orderSource: "shop", isSpecialOrder: false, hasPartnerOrCreatorBenefit: false,
    hasKwkBenefit: false, campaignAllowsRpp: true, subtotal: 100, shipping: 8,
    automaticGlobalDiscount: 10, promotionDiscount: 18, shopActionPercentage: 20, shopActionPolicyId: "synthetic-policy",
  };
  function invoices(facts: RppServerCheckoutFacts, quantity: number, itemPrice: number) {
    const p = calculateRppCheckoutSnapshot(facts, eligibility, new Date("2026-11-29T00:00:00Z"));
    const input = { orderId: "SYNTHETIC", orderDate: "2026-11-29", firstName: "Synthetic", lastName: "Customer",
      items: [{ name: "Synthetic", dosage: "10 mg", quantity, price: itemPrice }],
      shipping: p.shipping, discount: p.totalDiscount, total: p.total };
    const inv = generateInvoices(input);
    const total = Math.round(inv.reduce((sum: number, i: { totalGross: number }) => sum + i.totalGross, 0) * 100) / 100;
    assert.equal(total, p.total);
    assert.throws(() => generateInvoices({ ...input, total: p.total + 1 }), /RECHNUNG_INKONSISTENT/);
    return inv;
  }
  const single = invoices(common, 1, 100);
  assert.equal(single.length, 1); assert.equal(single[0].discountGross, 35.2); assert.equal(single[0].totalGross, 72.8);
  const split = invoices({ ...common, subtotal: 400, automaticGlobalDiscount: 100, promotionDiscount: 0, shopActionPercentage: 25 }, 2, 200);
  assert.equal(split.length, 2);
});
