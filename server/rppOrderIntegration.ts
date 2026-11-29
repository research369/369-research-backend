import type { RppCheckoutProvider, RppServerCheckoutFacts } from './rppCheckoutAdapter.js';
import type { ActiveGlobalAutomaticDiscount } from './globalAutomaticDiscountConfig.js';

/**
 * Server-only integration seam. Neither this object nor any of its decisions can
 * be supplied by an HTTP client. The production router deliberately has none.
 *
 * A future implementation MUST validate the proof / authenticated session,
 * consent, identity, non-self-referral and complete qualifying purchase history
 * under locks shared by *all* checkout paths. The token is sensitive and must
 * never be logged, echoed, or stored in plaintext in a receipt.
 */
export type RppOrderContext = {
  proof: string;
  request: unknown;
  customer: { email: string | null; phone: string };
};
export type RppQuoteItem = Readonly<{
  name: string; type: string; shopProductId?: string; dosage?: string; variant?: string;
  price: number; quantity: number; isFreeGift?: boolean; isPlugPlay?: boolean;
  isNasalSpray?: boolean; isNasalDiySet?: boolean;
}>;
export type RppPreflightQuote = {
  requestItems: ReadonlyArray<RppQuoteItem>;
  items: ReadonlyArray<RppQuoteItem>;
  country: string;
  coldShippingRequested: boolean;
  subtotal: number;
  shipping: number;
  automaticGlobalDiscount: number;
  promotionDiscount: number;
  globalCampaign: ActiveGlobalAutomaticDiscount | null;
  promotionCodeId: number | null;
  promotionCode: string | null;
};
export type RppOrderIntegration = {
  provider: RppCheckoutProvider<any, RppOrderContext>;
  /**
   * Lock and re-read every relevant catalog/campaign/promo/shipping/gift source
   * on tx and reject any changed/expired quote. Return a versioned server policy,
   * not client amounts or guessed percentages. Locks must last through commit.
   * Implementations must not make HTTP calls or mutate external systems here.
   */
  lockAndValidateQuote(tx: any, quote: RppPreflightQuote): Promise<Pick<RppServerCheckoutFacts,
    'shopActionPercentage' | 'shopActionPolicyId' | 'campaignAllowsRpp'>>;
};
