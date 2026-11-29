import { sql } from 'drizzle-orm';
import { normalizeKwkPhone } from './kwkCheckoutPricing.js';
import { lockAndValidateRppQuote } from './rppQuoteGuard.js';
import type { RppLockedEligibility } from './rppCheckoutAdapter.js';
import type { RppOrderContext, RppOrderIntegration, RppPreflightQuote } from './rppOrderIntegration.js';

/**
 * Real implementation MUST verify the proof/session/consent against server-owned
 * records, bind the submitted contact to that verified identity, resolve ALL
 * aliases and lock every relevant record on the supplied tx until commit. It must
 * check scope, expiry, revocation, partner status and non-self-referral. No HTTP
 * calls and no client-supplied boolean, email or partner number is proof.
 * No implementation is wired to the exported router in this branch.
 */
export interface RppTrustedIdentityAdapter {
  verifyAndLock(tx: any, context: RppOrderContext): Promise<null | {
    eligibility: RppLockedEligibility;
    verifiedAliases: { emails: string[]; phones: string[]; customerIds: number[] };
    identityBindingVerified: true;
    allKnownAliasesLocked: true;
  }>;
  /** Recheck expiry, session and consent against locked records/clock, no network. */
  assertStillValid(tx: any, context: RppOrderContext, eligibility: RppLockedEligibility): Promise<void>;
}
const email = (v: string) => v.trim().toLowerCase();

/** Explicit server construction only. No identity adapter -> no provider. */
export function createConcreteRppOrderIntegration(identity: RppTrustedIdentityAdapter): RppOrderIntegration {
  if (!identity || typeof identity.verifyAndLock !== 'function' || typeof identity.assertStillValid !== 'function') throw Error('RPP_IDENTITY_ADAPTER_REQUIRED');
  const quotes = new WeakMap<object, {quote: RppPreflightQuote; evidence: unknown}>();
  const resolved = new WeakMap<object, {context: RppOrderContext; eligibility: RppLockedEligibility}>();
  return {
    async lockAndValidateQuote(tx, quote) {
      const result = await lockAndValidateRppQuote(tx, quote);
      quotes.set(tx, {quote, evidence: result.evidence});
      return result;
    },
    provider: {
      async lockAndResolve(tx, context) {
        if (!quotes.has(tx)) throw Error('RPP_QUOTE_REQUIRED');
        // Conflicts with every SQL INSERT/UPDATE/DELETE on these two tables,
        // including the separate WhatsApp insertion path, regardless of RPP.
        // Earlier writers commit before history is read; later writers wait.
        // This coarse approach is a testable safety net, NOT a complete alias,
        // deleted-history or external system solution and can deadlock.
        await tx.execute(sql`LOCK TABLE orders IN SHARE ROW EXCLUSIVE MODE`);
        await tx.execute(sql`LOCK TABLE customers IN SHARE ROW EXCLUSIVE MODE`);
        const trusted = await identity.verifyAndLock(tx, context);
        if (!trusted) return null;
        if (trusted.identityBindingVerified !== true || trusted.allKnownAliasesLocked !== true) throw Error('RPP_IDENTITY_COVERAGE_REQUIRED');
        const aliases = trusted.verifiedAliases;
        if (!aliases || !Array.isArray(aliases.emails) || !Array.isArray(aliases.phones) || !Array.isArray(aliases.customerIds)
            || aliases.emails.some(x => typeof x !== 'string' || !email(x))
            || aliases.phones.some(x => typeof x !== 'string' || !normalizeKwkPhone(x))
            || aliases.customerIds.some(x => !Number.isSafeInteger(x) || x <= 0)) throw Error('RPP_IDENTITY_COVERAGE_REQUIRED');
        const emails = new Set(aliases.emails.map(email));
        const phones = new Set(aliases.phones.map(normalizeKwkPhone));
        const ids = new Set(aliases.customerIds);
        const submittedEmail = email(context.customer.email || '');
        const submittedPhone = normalizeKwkPhone(context.customer.phone);
        if ((!submittedEmail || !emails.has(submittedEmail)) && (!submittedPhone || !phones.has(submittedPhone))) throw Error('RPP_IDENTITY_BINDING_REQUIRED');
        const eligibility = trusted.eligibility;
        if (!eligibility) throw Error('RPP_IDENTITY_COVERAGE_REQUIRED');
        if (eligibility.kind === 'referred_new_customer') {
          // Intentionally conservative: ANY recorded order in any store/status
          // blocks the first-purchase benefit. Cancellation/refunds need policy.
          // Include both the order snapshot and the linked customer's contacts.
          const result = await tx.execute(sql`SELECT o.email, o.phone, o.customer_id, c.email AS customer_email, c.phone AS customer_phone
            FROM orders o LEFT JOIN customers c ON c.id=o.customer_id`);
          const found = result.rows.some((r: any) => ids.has(Number(r.customer_id))
            || emails.has(email(r.email || '')) || emails.has(email(r.customer_email || ''))
            || phones.has(normalizeKwkPhone(r.phone || '')) || phones.has(normalizeKwkPhone(r.customer_phone || '')));
          if (found) throw Error('RPP_NOT_FIRST_PURCHASE');
        }
        resolved.set(tx, {context, eligibility});
        return eligibility;
      },
      async persistAndClaim(tx, orderId, snapshot) {
        const saved = quotes.get(tx);
        const auth = resolved.get(tx);
        if (!saved || !auth) throw Error('RPP_QUOTE_REQUIRED');
        // Recheck clock-dependent start/expiry at the end of the transaction.
        await identity.assertStillValid(tx, auth.context, auth.eligibility);
        if (auth.eligibility.kind === 'referred_new_customer' && Date.parse(auth.eligibility.attributionValidUntil) <= Date.now()) throw Error('RPP_ATTRIBUTION_OR_FIRST_PURCHASE_INVALID');
        const final = await lockAndValidateRppQuote(tx, saved.quote, true);
        if (JSON.stringify(final.evidence) !== JSON.stringify(saved.evidence)) throw Error('RPP_QUOTE_CHANGED');
        await tx.execute(sql`INSERT INTO rpp_checkout_snapshots_v1(order_id,kind,customer_identity_id,attribution_proof_id,snapshot,quote_evidence)
          VALUES (${orderId},${snapshot.kind},${snapshot.customerIdentityId},${snapshot.attributionProofId},${JSON.stringify(snapshot)}::jsonb,${JSON.stringify(saved.evidence)}::jsonb)`);
      },
    },
  };
}
