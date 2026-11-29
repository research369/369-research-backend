import { roundMoney } from "./kwkCheckoutPricing.js";
import { calculateProgramDiscount } from "./partnerProgramService.js";
import { calculateCommissionAmount } from "./partnerCreditService.js";
import { calculateAuthoritativeShopCheckoutPricing } from "./shopCheckoutPricing.js";

/** No router imports this adapter yet. Enabling the flag without the real binding is an error. */
export function isRppCheckoutEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.RPP_CHECKOUT_ENABLED === "true";
}

/**
 * Returned only by a trusted server provider, AFTER locking/revalidating its
 * identity, consent, attribution/session and eligibility records in the SAME
 * order transaction. IDs are opaque server identifiers, never browser claims.
 */
export type RppLockedEligibility = {
  partnerId: string;
  consentId: string;
  consentActive: true;
  activePartner: true;
  commissionPercent: number;
} & (
  | {
      kind: "referred_new_customer";
      customerIdentityId: string;
      attributionProofId: string;
      attributionValidUntil: string;
      attributionVerified: true;
      notSelfReferral: true;
      firstQualifyingPurchase: true;
    }
  | {
      kind: "partner_self_order";
      authenticatedPartnerId: string;
      sessionVerified: true;
    }
);

/** Values are generated from the existing server checkout, never the HTTP body. */
export type RppServerCheckoutFacts = {
  storeKey: "369research" | "peps4pets";
  orderSource: "shop" | "wawi_manual";
  isSpecialOrder: boolean;
  hasPartnerOrCreatorBenefit: boolean;
  hasKwkBenefit: boolean;
  /** Honor existing exclusive/non-stackable campaign rules. */
  campaignAllowsRpp: boolean;
  subtotal: number;
  shipping: number;
  automaticGlobalDiscount: number;
  promotionDiscount: number;
  /**
   * Server-determined percentage of the applicable shop action. The eventual
   * binding MUST define how fixed/multiple promotions map to this value; there
   * is intentionally no inference from browser amounts or a default of zero.
   */
  shopActionPercentage: number;
  shopActionPolicyId: string;
};

export type RppCheckoutSnapshot = {
  version: 1;
  kind: RppLockedEligibility["kind"];
  partnerId: string;
  consentId: string;
  customerIdentityId: string | null;
  attributionProofId: string | null;
  subtotal: number;
  shipping: number;
  automaticGlobalDiscount: number;
  promotionDiscount: number;
  discountPercentage: number;
  discountAmount: number;
  totalDiscount: number;
  total: number;
  shopActionPercentage: number;
  shopActionPolicyId: string;
  commissionPercent: number;
  commissionBase: number;
  commissionAmount: number;
  commissionHalved: boolean;
};

/**
 * Both methods MUST use tx, not a separate pool/HTTP write. The provider locks
 * all relevant identities and histories (including NON-RPP qualifying orders),
 * detects conflicting proofs, checks consent/revocation/expiry and session
 * ownership, and serializes competing eligible purchases. Snapshot persistence
 * must claim the proof/first-purchase atomically and enforce order-id uniqueness.
 * Throwing from either method aborts the host transaction, including stock/order.
 */
export interface RppCheckoutProvider<Tx, ServerContext> {
  lockAndResolve(tx: Tx, context: ServerContext): Promise<RppLockedEligibility | null>;
  persistAndClaim(tx: Tx, orderId: string, snapshot: RppCheckoutSnapshot): Promise<void>;
}

function assertIdentifier(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 256) {
    throw new Error("RPP_TRUSTED_IDENTIFIER_INVALID");
  }
}
function assertMoney(value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 100_000_000) throw new Error("RPP_MONEY_INVALID");
}
function assertPercentage(value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 100) throw new Error("RPP_PERCENTAGE_INVALID");
}

function validateEligibility(eligibility: RppLockedEligibility, now: Date): void {
  assertIdentifier(eligibility.partnerId);
  assertIdentifier(eligibility.consentId);
  assertPercentage(eligibility.commissionPercent);
  if (eligibility.consentActive !== true) throw new Error("RPP_CONSENT_REQUIRED");
  if (eligibility.activePartner !== true) throw new Error("RPP_PARTNER_INACTIVE");
  if (eligibility.kind === "referred_new_customer") {
    assertIdentifier(eligibility.customerIdentityId);
    assertIdentifier(eligibility.attributionProofId);
    const expiry = Date.parse(eligibility.attributionValidUntil);
    if (eligibility.attributionVerified !== true || eligibility.notSelfReferral !== true
        || eligibility.firstQualifyingPurchase !== true || !Number.isFinite(expiry)
        || !Number.isFinite(now.getTime()) || expiry <= now.getTime()) {
      throw new Error("RPP_ATTRIBUTION_OR_FIRST_PURCHASE_INVALID");
    }
  } else if (eligibility.kind === "partner_self_order") {
    assertIdentifier(eligibility.authenticatedPartnerId);
    if (eligibility.sessionVerified !== true
        || eligibility.authenticatedPartnerId !== eligibility.partnerId) {
      throw new Error("RPP_PARTNER_SESSION_INVALID");
    }
  } else {
    throw new Error("RPP_ELIGIBILITY_INVALID");
  }
}

/** Shared legacy money helpers are deliberately reused; no shipping discount. */
export function calculateRppCheckoutSnapshot(
  facts: RppServerCheckoutFacts,
  eligibility: RppLockedEligibility,
  now: Date,
): RppCheckoutSnapshot {
  validateEligibility(eligibility, now);
  for (const value of [facts.subtotal, facts.shipping, facts.automaticGlobalDiscount, facts.promotionDiscount]) assertMoney(value);
  assertPercentage(facts.shopActionPercentage);
  assertIdentifier(facts.shopActionPolicyId);
  if (facts.storeKey !== "369research" || facts.orderSource !== "shop" || facts.isSpecialOrder) throw new Error("RPP_CHECKOUT_SCOPE");
  if (facts.hasPartnerOrCreatorBenefit) throw new Error("RPP_PARTNER_CREATOR_EXCLUDED");
  // KWK has its own incompatible attribution and ledger. No silent double benefit.
  if (facts.hasKwkBenefit) throw new Error("RPP_KWK_EXCLUDED");
  if (!facts.campaignAllowsRpp) throw new Error("RPP_CAMPAIGN_EXCLUDED");

  const base = calculateAuthoritativeShopCheckoutPricing({
    subtotal: facts.subtotal, shipping: facts.shipping,
    automaticGlobalDiscount: facts.automaticGlobalDiscount,
    promotionDiscount: facts.promotionDiscount,
    partnerDiscount: 0, partnerCreditUsed: 0,
  });
  const subtotal = roundMoney(facts.subtotal);
  const shipping = roundMoney(facts.shipping);
  const remaining = roundMoney(subtotal - base.totalDiscount);
  const halved = facts.shopActionPercentage > 25;
  const discountPercentage = eligibility.kind === "referred_new_customer" ? 10 : (halved ? 7.5 : 15);
  const discountAmount = eligibility.kind === "referred_new_customer"
    ? roundMoney(remaining * discountPercentage / 100)
    : calculateProgramDiscount(subtotal, base.totalDiscount, discountPercentage);
  const priced = calculateAuthoritativeShopCheckoutPricing({
    subtotal, shipping, automaticGlobalDiscount: base.automaticGlobalDiscount,
    promotionDiscount: base.promotionDiscount, partnerDiscount: discountAmount, partnerCreditUsed: 0,
  });
  const commissionBase = roundMoney(subtotal - priced.totalDiscount);
  // Existing partner service rounds the full commission first. Halving that
  // amount and rounding again is intentional and recorded in the snapshot.
  const fullCommission = calculateCommissionAmount({
    subtotal, totalProductDiscount: priced.totalDiscount, creditUsed: 0,
    commissionPercent: eligibility.commissionPercent,
  });
  return {
    version: 1, kind: eligibility.kind, partnerId: eligibility.partnerId,
    consentId: eligibility.consentId,
    customerIdentityId: eligibility.kind === "referred_new_customer" ? eligibility.customerIdentityId : null,
    attributionProofId: eligibility.kind === "referred_new_customer" ? eligibility.attributionProofId : null,
    subtotal, shipping, automaticGlobalDiscount: priced.automaticGlobalDiscount,
    promotionDiscount: priced.promotionDiscount, discountPercentage, discountAmount: priced.partnerDiscount,
    totalDiscount: priced.totalDiscount, total: priced.total,
    shopActionPercentage: facts.shopActionPercentage, shopActionPolicyId: facts.shopActionPolicyId,
    commissionPercent: roundMoney(eligibility.commissionPercent), commissionBase,
    commissionAmount: halved ? roundMoney(fullCommission / 2) : fullCommission,
    commissionHalved: halved,
  };
}

/**
 * Integration seam for the EXISTING order transaction, after the checkout receipt
 * lock/replay check. commitOrder must run the existing stock/order/receipt logic
 * on the same tx and return a newly inserted order, not an idempotent replay.
 * The transaction owner MUST roll back on any exception; do not catch one here.
 */
export async function runRppCheckoutInTransaction<Tx, ServerContext, Result extends { orderId: string; newlyCreated: boolean }>(args: {
  enabled: boolean;
  tx: Tx;
  serverContext: ServerContext;
  facts: RppServerCheckoutFacts;
  provider?: RppCheckoutProvider<Tx, ServerContext>;
  now?: Date;
  commitOrder(snapshot: RppCheckoutSnapshot | null): Promise<Result>;
}): Promise<Result> {
  const { facts } = args;
  // Disabled, manual, P4P, Jarvy/screenshot and other special flows are untouched.
  if (!args.enabled || facts.storeKey !== "369research" || facts.orderSource !== "shop" || facts.isSpecialOrder) {
    return args.commitOrder(null);
  }
  if (!args.provider) throw new Error("RPP_INTEGRATION_NOT_CONFIGURED");
  const eligibility = await args.provider.lockAndResolve(args.tx, args.serverContext);
  if (!eligibility) return args.commitOrder(null);
  const snapshot = calculateRppCheckoutSnapshot(facts, eligibility, args.now ?? new Date());
  const result = await args.commitOrder(snapshot);
  assertIdentifier(result.orderId);
  if (result.newlyCreated !== true) throw new Error("RPP_REPLAY_MUST_USE_CHECKOUT_RECEIPT");
  await args.provider.persistAndClaim(args.tx, result.orderId, snapshot);
  return result;
}
