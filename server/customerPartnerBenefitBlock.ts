import { getPool } from "./db.js";

export type PartnerBenefitCustomer = { email?: string | null; phone?: string | null };
export type PartnerBenefitInput = {
  customer: PartnerBenefitCustomer;
  rppReferralCode?: string | null;
  partnerCode?: string | null;
  partnerNumber?: string | null;
  creditUsed?: number;
  partnerDiscount?: number;
  kwkCode?: string | null;
  kwkCreditUsed?: number;
  kwkDiscount?: number;
};
export type PartnerBenefitBlockQuery = {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
};

export const PARTNER_BENEFITS_BLOCKED = "PARTNER_VORTEILE_GESPERRT: Für diesen Kunden sind nur reguläre Bestellungen und allgemeine Aktionscodes verfügbar.";

/** Operator restrictions use exact contact identifiers, never names or addresses.
 * The migration owns this table; no balances, ledgers or accounts are changed here.
 */
export async function isCustomerPartnerBenefitBlocked(
  customer: PartnerBenefitCustomer,
  executor?: PartnerBenefitBlockQuery,
): Promise<boolean> {
  const email = (customer.email || "").trim().toLowerCase();
  const phone = (customer.phone || "").replace(/\D/g, "");
  if (!email && !phone) return false;
  const pool = executor || await getPool();
  if (!pool) throw new Error("Database not available");
  const result = await pool.query(`
    SELECT partner_id FROM partner_benefit_blocks
    WHERE ($1::text <> '' AND LOWER(TRIM(customer_email)) = $1)
       OR ($2::text <> '' AND regexp_replace(COALESCE(customer_phone, ''), '[^0-9]', '', 'g') = $2)
    LIMIT 1`, [email, phone]);
  return result.rows.length > 0;
}

export function hasPartnerBenefitAttempt(input: PartnerBenefitInput): boolean {
  return Boolean(input.rppReferralCode?.trim() || input.partnerCode?.trim() || input.partnerNumber?.trim() || input.kwkCode?.trim()
    || (input.creditUsed || 0) > 0 || (input.partnerDiscount || 0) > 0
    || (input.kwkCreditUsed || 0) > 0 || (input.kwkDiscount || 0) > 0);
}

/** General promo codes and ordinary catalogue/global offers never trigger this rule.
 * Shared by real checkout and its read-only previews, before pricing or any writes.
 */
export async function assertCustomerPartnerBenefitsAllowed(
  input: PartnerBenefitInput,
  executor?: PartnerBenefitBlockQuery,
): Promise<void> {
  if (hasPartnerBenefitAttempt(input) && await isCustomerPartnerBenefitBlocked(input.customer, executor)) {
    throw new Error(PARTNER_BENEFITS_BLOCKED);
  }
}
