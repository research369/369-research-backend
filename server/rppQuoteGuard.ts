import { eq, sql } from 'drizzle-orm';
import { articles, promoCodes, shopSettings } from '../drizzle/schema.js';
import { getActiveGlobalAutomaticDiscount, parseGlobalAutomaticDiscountConfig, resolveGlobalAutomaticDiscountBenefits } from './globalAutomaticDiscountConfig.js';
import { calculateAuthoritativeShipping, calculateAutomaticGlobalDiscount, calculatePromoDiscount, resolveAuthoritativeItemPrice, resolveShippingRegion, roundMoney } from './kwkCheckoutPricing.js';
import { normalizePublicCheckoutPricingOptions, resolveTrustedColdShippingItems } from './coldShippingCatalog.js';
import { authorizePublicGiftLines, type MultiBuyGiftConfig } from './publicGiftAuthorization.js';
import { reconcileFreeBacWaterForShopOrder } from './freeBacWaterService.js';
import { assertPromotionMinimumOrder, repricePublicCheckoutItems } from './publicCheckoutPricing.js';
import { isPromoCodeExpired } from './promoCodeRouter.js';
import { isStrictExclusiveCampaign } from './exclusiveCampaignPolicy.js';
import { assertNewNasalSale } from './nasalSalesPolicy.js';
import type { RppPreflightQuote, RppQuoteItem } from './rppOrderIntegration.js';

// Candidate policy, NOT a business-approved production interpretation. See docs.
export const RPP_ACTION_POLICY = 'cart-effective-explicit-multibuy-v1';
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const eqMoney = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 0.001;
const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();
const line = (i: RppQuoteItem) => [i.name, i.type, i.shopProductId ?? null, i.dosage ?? null, i.variant ?? null, i.price, i.quantity,
  !!i.isFreeGift, !!i.isPlugPlay, !!i.isNasalSpray, !!i.isNasalDiySet];

/**
 * Deliberately coarse candidate locks: prevent phantom inserts/updates while
 * re-running the real pricing/gift/shipping helpers and the host's stock writes.
 * This serializes RPP and can block other catalog/inventory writers. It is NOT
 * appropriate for production without throughput/deadlock and privilege review.
 */
export async function lockAndValidateRppQuote(tx: any, q: RppPreflightQuote, afterOwnConsumption = false) {
  await tx.execute(sql`LOCK TABLE articles IN SHARE ROW EXCLUSIVE MODE`);
  await tx.execute(sql`LOCK TABLE shop_settings IN SHARE MODE`);
  await tx.execute(sql`LOCK TABLE promo_codes IN SHARE ROW EXCLUSIVE MODE`);
  const now = new Date();
  const catalog = await tx.select().from(articles).orderBy(articles.id);
  const settings = await tx.select().from(shopSettings);
  const byKey = new Map<string,string>(settings.map((x: any) => [x.key, x.value]));
  const campaign = getActiveGlobalAutomaticDiscount(parseGlobalAutomaticDiscountConfig(byKey.get('global_automatic_discount')), now);
  if (!same(campaign, q.globalCampaign)) throw Error('RPP_QUOTE_CHANGED');
  const exclusive = isStrictExclusiveCampaign(campaign);
  if (exclusive) throw Error('RPP_CAMPAIGN_EXCLUDED');

  let promo: typeof promoCodes.$inferSelect | null = null;
  if (q.promotionCodeId !== null) {
    [promo] = await tx.select().from(promoCodes).where(eq(promoCodes.id, q.promotionCodeId)).limit(1);
    if (!promo || promo.code !== q.promotionCode || promo.isActive !== 1 || (promo.validFrom && now < promo.validFrom) || isPromoCodeExpired(promo, now)
        || ((promo.maxUses || 0) > 0 && (afterOwnConsumption ? promo.currentUses > (promo.maxUses || 0) : promo.currentUses >= (promo.maxUses || 0)))) throw Error('RPP_QUOTE_CHANGED');
  } else if (q.promotionCode !== null) {
    throw Error('RPP_QUOTE_CHANGED');
  }
  const promoDef = promo ? { discountType: promo.discountType, percentage: Number(promo.percentage || 0),
    fixedAmount: Number(promo.fixedAmount || 0), description: promo.description } : null;
  // Existing sale-price/variant semantics do not expose a reliable original
  // price for all products. Do not guess whether an article sale exceeds 25%.
  for (const item of q.requestItems.filter(i => !i.isFreeGift)) {
    const id = norm(item.shopProductId);
    if (catalog.some((a: any) => a.isActive === 1 && (norm(a.sku) === id || norm(a.shopProductId) === id) && Number(a.salePrice) > 0)) {
      throw Error('RPP_POLICY_CATALOG_SALE_REVIEW_REQUIRED');
    }
  }
  const requested = q.requestItems.map(i => ({...i}));
  assertNewNasalSale(requested, catalog);
  const normalized = normalizePublicCheckoutPricingOptions(requested, catalog);
  const shippingItems = resolveTrustedColdShippingItems(normalized, catalog);
  let products: string[] = [];
  try { const x = JSON.parse(byKey.get('promo_2for3_products') || '[]'); if (Array.isArray(x)) products = x.filter((v): v is string => typeof v === 'string'); } catch { /* same closed-filter behavior as checkout */ }
  const mode = byKey.get('promo_2for3_mode');
  const multiBuy: MultiBuyGiftConfig = { enabled: byKey.get('promo_2for3_enabled') === 'true', expiresAt: byKey.get('promo_2for3_expires_at') || null,
    mode: mode === 'include' || mode === 'exclude' ? mode : 'all', products };
  authorizePublicGiftLines(normalized, catalog, multiBuy, exclusive, now.getTime());
  const priced = repricePublicCheckoutItems(normalized, catalog);
  const physical = resolveTrustedColdShippingItems(priced.items, catalog);
  const qualified = priced.items.map((item, i) => ({...item, isPlugPlay: physical[i].isPlugPlay,
    isNasalSpray: physical[i].isNasalSpray, isNasalDiySet: physical[i].isNasalDiySet}));
  const withBac = normalizePublicCheckoutPricingOptions(reconcileFreeBacWaterForShopOrder(qualified, catalog, campaign), catalog);
  const finalForms = resolveTrustedColdShippingItems(withBac, catalog);
  const finalItems = withBac.map((item, i) => ({...item, isPlugPlay: finalForms[i].isPlugPlay,
    isNasalSpray: finalForms[i].isNasalSpray, isNasalDiySet: item.isNasalDiySet}));
  if (!same(finalItems.map(line), q.items.map(line)) || !eqMoney(priced.subtotal, q.subtotal)) throw Error('RPP_QUOTE_CHANGED');
  if (promo) assertPromotionMinimumOrder(Number(promo.minOrder || 0), priced.subtotal, 'RPP_QUOTE_CHANGED');
  const benefits = resolveGlobalAutomaticDiscountBenefits(campaign, { merchandiseSubtotal: priced.subtotal,
    shippingRegion: resolveShippingRegion(q.country), hasPromotionCode: !!promo });
  const automatic = benefits.globalDiscountApplies && campaign ? calculateAutomaticGlobalDiscount(priced.subtotal, campaign.percentage) : 0;
  const promoAmount = promoDef ? calculatePromoDiscount({subtotal: priced.subtotal, items: finalItems, promo: promoDef, precedingProductDiscount: automatic}) : 0;
  const shipping = calculateAuthoritativeShipping({country: q.country, items: shippingItems, promoDescription: promoDef?.description,
    coldChainRequested: q.coldShippingRequested, coldShippingSurcharge: campaign?.coldShippingSurcharge ?? undefined,
    freeBaseShipping: benefits.globalFreeShippingApplies});
  if (!eqMoney(automatic, q.automaticGlobalDiscount) || !eqMoney(promoAmount, q.promotionDiscount) || !eqMoney(shipping, q.shipping)) throw Error('RPP_QUOTE_CHANGED');
  // Only validated multi-buy merchandise counts as a monetary product action.
  // Auto-generated BAC accessory gifts are intentionally outside this candidate
  // policy; business must explicitly approve that interpretation before use.
  const multiBuyValue = roundMoney(normalized.filter(i => i.isFreeGift && !['bac-wasser-3ml', 'bac-water-3ml'].includes(norm(i.shopProductId)))
    .reduce((sum, item) => sum + resolveAuthoritativeItemPrice({...item, isFreeGift: false}, catalog) * item.quantity, 0));
  const actionBaseCents = Math.round(roundMoney(priced.subtotal + multiBuyValue) * 100);
  const actionCents = Math.round(roundMoney(automatic + promoAmount + multiBuyValue) * 100);
  const effective = actionBaseCents > 0 ? actionCents * 100 / actionBaseCents : 0;
  const evidence = { version: 1, policy: RPP_ACTION_POLICY, lines: finalItems.map(line), subtotal: priced.subtotal, shipping,
    automatic, promotion: promoAmount, multiBuyValue, promotionCodeId: promo?.id ?? null, campaign, shopActionPercentage: effective };
  return { shopActionPercentage: effective, shopActionPolicyId: RPP_ACTION_POLICY, campaignAllowsRpp: true, evidence };
}
