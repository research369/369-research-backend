import {pricePublicBundles,bundlePricingSnapshot} from './publicBundlePricing.js';
import {bundles as checkoutBundles,bundleItems as checkoutBundleItems} from '../drizzle/schema.js';
import {assertPickupAllowsCold} from './orderPickupAddressContract.js';
import {rppCheckoutProcedure,rppEligibilityProcedure,hasRppCheckoutContact} from './rppCheckoutEligibility.js';
import {campaignDispatchNotice} from './leadCampaignDispatch.js';
import {campaignHash} from './leadCampaignPolicy.js';
import {COLD_CHAIN_SHIPPING_SURCHARGE,resolveLeadShippingSettings} from './shippingDefaults.js';
import {activeLeadCampaignPricing} from './leadCampaignRuntime.js';
import {leadCampaignRules,assertLeadCampaignCombination,campaignShipping,campaignSchema,campaignActive} from './leadCampaignPolicy.js';
import { splitRppCheckoutCodes, calculateRppWelcomeDiscount } from './rppCheckout.js';
import { transitionOrderStatusInTransaction, runOrderStatusFinancialTask } from './orderStatusService.js';
import { manualPaidReopenPreview } from './manualPaidReopenService.js';
import { markPaidManually, markPaidManuallyPreview } from './manualPaidMarkService.js';
import { readOrderListRows, readOrderDetailRows } from './orderReadService.js';
import { readPersistedOrderMessageData, snapshotFromPersistedOrder } from "./orderDiscountMessageService.js";
import { checkoutFingerprint, readCheckoutReceipt, lockCheckoutIntent, persistCheckoutReceipt, queueOrderTask, runOrderTask, resultRows, getOrderIntegrityIssues } from './priorityOrderIntegrity.js';
import { packSourceFingerprint } from "./packLineIdentity.js";
import { lockOrder, returnOrderStock, recordOrderAction, deleteOrderAtomically } from './orderStockReturnService.js';
import { assertNoPartialShipment, partialShipmentProgress } from './orderPartialShipmentState.js';
import { releaseBookedOrderBatches } from './orderBatchReturns.js';
import { orderEditError } from './orderEditValidation.js';
import { updateOrderAtomically } from './orderEditService.js';
import { orderCleanupPreview, orderCleanupError } from './orderCleanupPreview.js';
import { reverseOrderFinancesInTransaction } from './priorityOrderFinancialAdapter.js';
import { canonicalizeOrderPickupCustomer } from './orderPickupAddressContract.js';
import { assertCustomerPartnerBenefitsAllowed } from './customerPartnerBenefitBlock.js';
import { previewCustomerOrderRecipient, applyCustomerOrderRecipientCorrection } from './orderRecipientCorrectionService.js';
import {nextCustomerNumber} from './customerNumberService.js';
import {checkCustomerCreationMaintenance} from './customerCreationMaintenance.js';
import { publicCodeCommissionPreview } from "./partnerCommissionPreview.js";
import { hasOtherPaidCodeOrder, partnerPaidCodeContactKey } from "./partnerCodeHistory.js";
import {
  readRppCheckoutEligibility,
  bindRppReferralInTransaction,
  resolveRppReferralCode,
  type ResolvedRppReferralCode,
} from "./rppReferralService.js";
/**
 * Order Router – tRPC routes for order management (WaWi)
 * Public: createOrder (from checkout)
 * Protected (admin): list, updateStatus, matchPayments, etc.
 */

import {assertKwkNewCustomer,assertKwkCreditAvailable} from './kwkCheckoutEligibility.js';
import { z } from "zod";
import {peptidpenPreviewSchema,preparePeptidpenNativePreview,publicPeptidpenPreview} from "./peptidpenPreview.js";
import {is369PlugPlayCartridge,preparePeptidpenCommercialProfile} from "./peptidpenCommercialProfile.js";
import {withReadOnlyDatabase} from "./db.js";
import { assertManualSaleRole } from "./manualSaleAuthorization.js";
import { reassignOrderCustomer } from "./orderCustomerAssignmentService.js";
import {applyStockMovement} from "./stockMovementService.js";
import {orderHash} from "./jarvyOrderContract.js";
import { screenshotHash } from "./screenshotOrderContract.js";
import { eq, desc, inArray, and, or, getTableColumns } from "drizzle-orm";
import { router, publicProcedure, adminProcedure, scopedOperationsReadProcedure, scopedOrderCleanupProcedure, scopedOrderEditProcedure } from "./trpc.js";
import { getDb, getPool } from "./db.js";
import { orders, orderItems, articles, stockHistory, customers, customerCommunications, promoCodes, shopSettings } from "../drizzle/schema.js";
import { getIncomingPayments, matchPaymentToOrder, intelligentMatch, type MatchResult } from "./bunqService.js";
import { sendOrderConfirmationEmail, sendShippingNotificationEmail, sendAdminOrderNotification, sendPackingNotificationEmail } from "./emailService.js";
import { getReleasedBankTransferInstructions } from "./paymentInstructionsConfig.js";
import { buildCheckoutFailureAlert } from "./checkoutFailurePresentation.js";
import { isSubstitutionEnabled, resolveSubstitution, extractDosageMg, isSubstitutionEligible } from "./substitutionService.js";
// KWK-Modul: statischer Import (sicherer als dynamischer Import)
import { isKwkEnabled, hashAddress, calculateKwkCommission, calculateKwkCommissionBase, redeemCreditInTransaction } from "./kwkService.js";
import { partners } from "../drizzle/schema.js";
import { sql } from "drizzle-orm";
import { queueCustomerDuplicateReview } from "./customerIntegrityService.js";
import { NASAL_DIY_SET_COMPONENTS } from "./nasalDiySetConfig.js";
import { assertNewNasalSale, resolveNasalBacComponent } from "./nasalSalesPolicy.js";
import { persistAddressValidation, validateGermanAddress } from "./addressValidationService.js";
import {
  bookPaidPartnerCommission,
  redeemPartnerCreditForOrder,
  redeemPartnerCreditInTransaction,
  reversePartnerFinancialEntriesForCancelledOrder,
} from "./partnerCreditService.js";
import { createPartnerCreditTransactionQueryClient } from "./partnerCreditTransactionQuery.js";
import { resolveQrAttribution } from "./qrCampaignService.js";
import { withStoreSourceMarker } from "./storeSource.js";
import {
  calculateAuthoritativeKwkOrder,
  calculateAuthoritativeShipping,
  calculateAutomaticGlobalDiscount,
  calculatePromoDiscount,
  requiresColdChainShipping,
  normalizeKwkPhone,
  roundMoney,
  resolveShippingRegion,
  type PromoDefinition,
} from "./kwkCheckoutPricing.js";
import { getAuthenticatedKwkFromToken } from "./kwkAuth.js";
import {
  getActiveGlobalAutomaticDiscountFromDb,
  resolveGlobalAutomaticDiscountBenefits,
} from "./globalAutomaticDiscountConfig.js";
import { calculateAuthoritativeWawiManualOrder, normalizeDiscountCodeForOrderSource } from "./manualWawiPricing.js";
import { calculateAuthoritativeShopCheckoutPricing } from "./shopCheckoutPricing.js";
import { shouldSendOrderConfirmation } from "./orderConfirmationPolicy.js";
import { findOrderVariantArticles, resolveSubstitutionProductFamily } from "./orderItemIdentity.js";
import { serializeKwkFraudFlags } from "./kwkReferralPayload.js";
import { getAuthenticatedPartnerFromRequest } from "./partnerAuth.js";
import { isPromoCodeExpired } from "./promoCodeRouter.js";
import {
  calculatePublicPartnerCustomerDiscount,
  calculateProgramDiscount,
  assertNoMixedPartnerOrderInput,
  assertPartnerShopCreditAvailable,
  resolveSelfOrderTerms,
  getPartnerProgram,
  isDiscountAllowedForProgram,
  isRepeatCodeUseAllowed,
  resolveActivePartnerCode,
  type PartnerProgram,
  type ResolvedPartnerCode,
} from "./partnerProgramService.js";
import { isFinanciallyPaidStatus } from "./paidFinancialStatus.js";
import { assertExclusiveCampaignAllowsBenefits, isStrictExclusiveCampaign } from "./exclusiveCampaignPolicy.js";
import { resolveTrustedColdShippingItems, normalizePublicCheckoutPricingOptions } from "./coldShippingCatalog.js";
import { getColdShippingAvailability } from "./coldShippingAvailability.js";
import { assertMultiBuyAllowsCodes, authorizePublicGiftLines, removeExpiredMultiBuyGifts, type MultiBuyGiftConfig } from "./publicGiftAuthorization.js";
import { cleanBundleWater, paidWaterBinding, reconcileFreeBacWaterForShopOrder } from "./freeBacWaterService.js";
import { refreshCustomerOrderMetrics } from "./customerMetricsService.js";
import { isCommercialOrder, isCompletedCommercialOrder } from "./commercialOrderMetrics.js";
import { shouldKeepClientDiscountBreakdownSource } from "./discountBreakdownRules.js";
import {
  assertPromotionMinimumOrder,
  repricePublicCheckoutItems,
} from "./publicCheckoutPricing.js";
import { assertNoActiveCheckoutBlock, CUSTOMER_ORDER_BLOCKED_CODE, findActiveCheckoutBlock } from "./customerOrderBlockService.js";
import {
  getPersonalPromoAssignmentsForOrderIds,
} from "./customerPromoAssignmentService.js";
import {
  CUSTOMER_DATA_CHANGE_RECONFIRMATION_CODE,
  consumeCustomerDataChangeConfirmation,
  getChangedCustomerDataFields,
  persistConfirmedCustomerDataChange,
  resolveCheckoutCustomerDataChange,
  resolveAddressBoundOptionalFields,
  toCustomerDataSnapshot,
  type CheckoutCustomerDataChangeResolution,
} from "./customerDataChangeService.js";
import { normalizeCommunicationLanguage } from "./communicationLanguageService.js";
import { buildPackingWhatsAppMessage } from "./packingWhatsAppMessage.js";
import { getDhlLabelLifecycleForOrders } from "./dhlLabelLifecycleSummary.js";
import {
  clearOrderCommunicationPhoneOverride,
  getEffectiveCommunicationPhone,
  getEffectiveCommunicationPhonesForOrders,
  setOrderCommunicationPhoneOverride,
} from "./orderCommunicationPhoneService.js";

/**
 * Releases a pending KWK referral only after an order is known to be paid.
 * The ledger service is idempotent, so this deliberately runs on every later
 * paid-status transition as a recovery path for an interrupted earlier event.
 */
async function releaseKwkCreditForPaidOrder(orderId: string): Promise<void> {
  const { releaseCredit } = await import("./kwkService.js");
  await releaseCredit(orderId);
  console.log(`[KWK] Zahlungsgebundene Freigabe geprüft: ${orderId}`);
}

// Zod schemas
const discountBreakdownEntrySchema = z.object({
  source: z.enum([
    "promotion_code",
    "rpp_referral",
    "partner_self_discount",
    "partner_credit",
    "kwk_referral",
    "kwk_credit",
    "automatic_global_percent",
    "manual_global_percent",
    "manual_global_amount",
    "manual_line_percent",
    "manual_line_amount",
    "credit_note",
    "unattributed",
  ]),
  label: z.string().trim().min(1).max(180),
  amount: z.number().nonnegative(),
  percentage: z.number().min(0).max(100).optional(),
  code: z.string().trim().min(1).max(80).optional(),
});

const createOrderSchema = z.object({
  orderId: z.string().optional(), // now generated server-side via DB sequence
  // Der öffentliche Shop bleibt der Standard. Der WaWi-Herkunftsmarker wird
  // ausschließlich für eine bereits authentifizierte interne Sitzung akzeptiert.
  orderSource: z.enum(["shop", "wawi_manual"]).optional().default("shop"),
  // The checkout explicitly chooses the language for all automatic customer messages.
  communicationLanguage: z.enum(["de", "en"]).optional().default("de"),
  // Nur für manuelle WaWi-Aufträge: eine Kunden-Bestellbestätigung wird
  // ausschließlich nach sichtbarer, expliziter Freigabe versendet. Shop-Checkout
  // bleibt davon bewusst unberührt und weiterhin vollständig automatisch.
  sendOrderConfirmation: z.boolean().optional(),
  // Zusätzliche Shopquelle. Ohne Angabe bleibt die bestehende 369-Research-Logik unverändert.
  storeKey: z.enum(["369research", "peps4pets"]).optional().default("369research"),
  // Additive stable intent key; legacy callers may omit it. The canonical
  // WaWi-Nummer bleibt unabhängig davon weiterhin der interne Primärvertrag.
  checkoutIdempotencyKey: z.string().trim().min(12).max(128).optional(),
  items: z.array(z.object({
    name: z.string(),
    dosage: z.string().optional(),
    variant: z.string().optional(),
    price: z.number(),
    quantity: z.number().int().positive(),
    type: z.string(),
    shopProductId: z.string().optional(), // product id from shop (e.g. '3g-triple-g')
    isNasalSpray: z.boolean().optional(), // Legacy flag; new sales require validated unprepared DIY
    // DIY-Set: Vial plus BAC Wasser, Flasche, Aufziehspritze und Kanüle (+7 €).
    isNasalDiySet: z.boolean().optional(),
    isPlugPlay: z.boolean().optional(),   // Plug&Play Patrone (+15€ Aufpreis)
    isFreeGift: z.boolean().optional(),   // Gratis-Position (kein Bestandsabzug)
  })),
  customer: z.object({
    firstName: z.string(),
    lastName: z.string(),
    email: z.string().email().optional().nullable().or(z.literal("")).or(z.null()),
    phone: z.string(),
    street: z.string(),
    houseNumber: z.string(),
    zip: z.string(),
    city: z.string(),
    country: z.string(),
    company: z.string().optional(),
    // Packstation support
    deliveryType: z.enum(["home", "packstation", "postfiliale"]).optional().default("home"),
    dhlPostNumber: z.string().optional(),
  }),
  subtotal: z.number(),
  discount: z.number(),
  discountCode: z.string().nullable(),
  // Dedicated RPP recommendation; discountCode remains the independent promo.
  rppReferralCode: z.string().trim().min(1).max(64).nullable().optional(),
  // Additiv: erklärt den bereits errechneten Rabatt, verändert ihn nicht.
  discountBreakdown: z.array(discountBreakdownEntrySchema).max(30).optional(),
  shipping: z.number(),
  shippingCountry: z.string(),
  // Nur für authentifizierte WaWi-Aufträge: optionaler Kühlversand für
  // temperaturempfindliche Sendungen ohne Plug&Play- oder Nasenspray-Pflicht.
  coldShippingRequested: z.boolean().optional(),
  // Effective only for authenticated manual WaWi sales. Public requests cannot grant free shipping.
  freeBaseShippingRequested: z.boolean().optional(),
  // Separate, explicit admin waiver of ALL shipping fees. Omission means false.
  freeShippingRequested: z.boolean().optional(),
  total: z.number(),
  paymentMethod: z.enum(["bunq", "creditCard", "wise", "SEPA", "Bar", "Kreditkarte", "PayPal", "Crypto", "Guthaben", "Sonstige"]),
  date: z.string(),
  // Existing customer override (from KI-Erfassung manual match)
  existingCustomerId: z.number().optional(),
  internalNote: z.string().optional(),
  // Partner fields
  partnerCode: z.string().nullable().optional(),
  partnerNumber: z.string().nullable().optional(),
  partnerDiscount: z.number().optional(),
  creditUsed: z.number().optional(),
  // KWK-Felder (additiv, optional – bestehende Logik unberührt)
  kwkCode: z.string().nullable().optional(),       // KWK-Nummer des Empfehlungsgebers
  kwkDiscount: z.number().optional(),              // 10% Rabatt auf Produkte
  kwkCreditUsed: z.number().optional(),            // Eingelöstes KWK-Guthaben
  kwkCreditKwkId: z.number().optional(),           // KWK-Account-ID für Guthaben-Einlösung
  kwkCreditToken: z.string().min(20).optional(),   // Authentifiziert die Guthaben-Einlösung
  // Opaque first-party QR attribution token (30 days). No campaign IDs are trusted from the browser.
  qrAttributionToken: z.string().length(48).regex(/^[a-f0-9]+$/).optional(),
  // Ausschließlich für einen angemeldeten Master-Admin im manuellen WaWi-Verkauf.
  // Der Shop erhält hierfür nie einen gültigen Admin-Token.
  stockOverride: z.object({
    enabled: z.literal(true),
    reason: z.string().trim().min(5).max(500),
  }).optional(),
  // Eine Warnung wird nicht versteckt: Kunden und WaWi müssen sie bewusst bestätigen.
  addressValidationOverride: z.object({
    confirmed: z.literal(true),
  }).optional(),
  // Kurzlebiger, serverseitig gespeicherter Nachweis aus der Checkout-Vorschau.
  // Er ist nur bei einem eindeutigen Kontaktmatch mit abweichenden Daten nötig.
  customerDataChangeConfirmationToken: z.string().min(32).max(128).optional(),
});

const updateStatusSchema = z.object({
  orderId: z.string(),
  status: z.enum(["offen", "bezahlt", "gepackt", "versendet", "zugestellt", "abgeholt", "storniert"]),
  trackingNumber: z.string().optional(),
  trackingCarrier: z.string().optional(),
  sendShippingEmail: z.boolean().optional(),
  internalNote: z.string().optional(),
});

export const orderRouter = router({
  // POST avoids placing personal address/contact data in URLs. Database-enforced
  // READ ONLY reuses the native price engine; no order, payment or stock writes.
  peptidpenPreview: publicProcedure.input(peptidpenPreviewSchema).mutation(async ({input,ctx}):Promise<ReturnType<typeof publicPeptidpenPreview>&{freeTravelTubeCount?:number;discountPercent?:number}> => {
    if(ctx.user||ctx.req.headers.authorization||ctx.req.headers.cookie)throw Error("PEPTIDPEN_ANONYMOUS_PREVIEW_ONLY");
    return withReadOnlyDatabase(async()=>{
      const db=await getDb();if(!db)throw Error("Database not available");
      const catalog=await db.select().from(articles);
      const hasCartridge=input.items.some(line=>catalog.some(article=>(article.sku===line.reference||article.shopProductId===line.reference)&&is369PlugPlayCartridge(article)));
      if(hasCartridge){
        // The new explicit WaWi form has its own policy; never feed it through
        // legacy prepared-product cooling, +15 options or unrelated campaigns.
        // This is a read-only display calculation, NOT an order authorization.
        const profile=preparePeptidpenCommercialProfile(input.items,catalog,input.customer.country);
        const preview=publicPeptidpenPreview({operationsPreview:{...profile,
          items:profile.items.map(line=>({shopProductId:line.reference,name:line.name,quantity:line.quantity,price:line.price})),
          addressValidation:await validateGermanAddress(input.customer)}});
        return {...preview,freeTravelTubeCount:profile.freeTravelTubeCount,discountPercent:profile.discountPercent};
      }
      const native=preparePeptidpenNativePreview(input,catalog);
      const result:unknown=await orderRouter.createCaller({req:ctx.req,res:ctx.res,user:null,operationsPreview:{}}).create(native);
      return publicPeptidpenPreview(result,input.items.map((line,index)=>({reference:line.reference,nativeReference:native.items[index].shopProductId,quantity:line.quantity})));
    });
  }),
  // Public POST preview for the new shop. It reuses the actual checkout under
  // database-enforced READ ONLY and exposes monetary/catalog data only.
  rppEligibilityPreview: rppEligibilityProcedure,
  rppCheckoutPreview: rppCheckoutProcedure.input(createOrderSchema.omit({checkoutIdempotencyKey:true,orderId:true})).mutation(async({input,ctx})=>{
    if(input.orderSource!=='shop'||input.storeKey!=='369research')throw Error('RPP_SHOP_PREVIEW_ONLY');
    ctx.res.setHeader?.('Cache-Control','no-store');
    return withReadOnlyDatabase(async()=>{
      const result:any=await orderRouter.createCaller({req:ctx.req,res:ctx.res,user:null,operationsPreview:{}}).create(input);
      const p=result?.operationsPreview;
      if(!p)throw Error('RPP_PREVIEW_UNAVAILABLE');
      const cents=(value:number)=>{const n=Math.round(value*100);if(!Number.isFinite(value)||value<0||!Number.isSafeInteger(n))throw Error('RPP_PREVIEW_UNAVAILABLE');return n;};
      return {v:1 as const,currency:'EUR' as const,...(p.dispatchNotice?{dispatchNotice:p.dispatchNotice}:{}),subtotalCents:cents(p.subtotal),discountCents:cents(p.discount),shippingCents:cents(p.shipping),totalCents:cents(p.total),
        rppWelcomeApplied:p.discountBreakdown.some((line:any)=>line.source==='rpp_referral'&&line.amount>0),
        discountBreakdown:p.discountBreakdown.map((line:any)=>({source:line.source,label:line.label,amountCents:cents(line.amount),...(line.percentage!==undefined?{percentage:line.percentage}:{}),...(line.code?{code:line.code}:{})})),
        items:p.items.map((line:any)=>({reference:line.shopProductId,name:line.name,quantity:line.quantity,unitPriceCents:cents(line.price)}))};
    });
  }),
  // PUBLIC: Create order from checkout (no auth required)
  create: rppCheckoutProcedure
    .input(createOrderSchema)
        .mutation(async ({ input, ctx }) => {
      // Reject foreign public-code terms before lookup, pricing or any writes.
      assertNoMixedPartnerOrderInput(input);
      assertManualSaleRole(input.orderSource, ctx.user);
      input.customer = canonicalizeOrderPickupCustomer(input.customer);
      const requestedRppCodes=splitRppCheckoutCodes(input);
      await assertCustomerPartnerBenefitsAllowed({...input,rppReferralCode:requestedRppCodes.referralCode});
      if (ctx.screenshotOrder && (ctx.user?.role !== 'admin' || input.orderSource !== 'wawi_manual' || input.storeKey !== '369research' || input.stockOverride || input.partnerCode || input.partnerNumber || input.kwkCode || input.creditUsed || input.kwkCreditUsed || input.qrAttributionToken || input.rppReferralCode || input.sendOrderConfirmation)) throw Error('SCREENSHOT_ORDER_SCOPE');
      const db = await getDb();
      if (!db) throw new Error("Database not available");
      const normalCheckoutKey = input.storeKey === '369research' && !ctx.jarvyOrder ? input.checkoutIdempotencyKey : undefined;
      if (normalCheckoutKey && !/^[a-f0-9]{64}$/.test(normalCheckoutKey)) throw Error('CHECKOUT_INTENT_KEY_INVALID');
      const normalFingerprint = normalCheckoutKey ? checkoutFingerprint(input) : undefined;
      if (normalCheckoutKey) {
        const receipt = await readCheckoutReceipt(db,normalCheckoutKey,normalFingerprint!);
        if (receipt) return receipt;
      }
      await checkCustomerCreationMaintenance('order.create','mutation',await getPool());
      const communicationLanguage = normalizeCommunicationLanguage(input.communicationLanguage);

      const isRequestedWawiManualSale = input.orderSource === "wawi_manual";
      const isAuthenticatedWawiManualSale = isRequestedWawiManualSale && Boolean(ctx.user);
      const freeShippingApplied = isAuthenticatedWawiManualSale
        && ctx.user?.role === "admin" && input.freeShippingRequested === true;
      // Existing manual pickup is shipment-free; a public label cannot opt out of shipping.
      const isAuthenticatedWawiPickup = isAuthenticatedWawiManualSale
        && input.shippingCountry.trim().toLowerCase() === "abholung";
      // The manual workflow records discounts in discountBreakdown; labels such
      // as "25%" or "Kostenloser Versand" must never enter promo-code lookup.
      input.discountCode = ctx.screenshotOrder ? input.discountCode?.trim().toUpperCase() || null : normalizeDiscountCodeForOrderSource(input.orderSource, input.discountCode);

      // Public checkout may only attach to a customer through one unique, real
      // contact identifier. No name or address is ever used as an identity key.
      // The resolution is repeated and locked inside the order transaction
      // before an existing customer profile can be updated.
      const checkoutCustomerDataChangeResolution: CheckoutCustomerDataChangeResolution | null = !isAuthenticatedWawiManualSale
        && input.orderSource === "shop"
        ? resolveCheckoutCustomerDataChange(
          await db.select().from(customers),
          {
            ...input.customer,
            dhlPostNumber: input.customer.dhlPostNumber || null,
          },
        )
        : null;

      const qrAttribution = await resolveQrAttribution(input.qrAttributionToken);

      const requestedKwkCredit = roundMoney(input.kwkCreditUsed || 0);
      const hasKwkRequest = Boolean(input.kwkCode?.trim())
        || requestedKwkCredit > 0
        || (input.kwkDiscount || 0) > 0;
      const configuredGlobalDiscount = await getActiveGlobalAutomaticDiscountFromDb();
      const leadCampaignPricing = input.storeKey==='369research' ? await activeLeadCampaignPricing() : null;
      const strictExclusiveCampaign = isStrictExclusiveCampaign(configuredGlobalDiscount);
      // Guard before any code validation, wallet redemption, customer/order/stock write.
      // The active campaign wins: a stale code cannot disable it to obtain another benefit.
      assertExclusiveCampaignAllowsBenefits(configuredGlobalDiscount, {
        discountCode: input.discountCode || requestedRppCodes.referralCode,
        partnerCode: input.partnerCode,
        kwkCode: input.kwkCode,
        creditUsed: input.creditUsed,
        kwkCreditUsed: input.kwkCreditUsed,
        partnerDiscount: input.partnerDiscount,
        kwkDiscount: input.kwkDiscount,
      });

      // This is deliberately NOT the exclusive-percent campaign policy: wallets remain allowed.
      let multiBuy: MultiBuyGiftConfig = { enabled: false, expiresAt: null, mode: "all", products: [] };
      const nonBacGifts = input.items.some(item => item.isFreeGift && !["bac-wasser-3ml", "bac-water-3ml"].includes((item.shopProductId || "").trim().toLowerCase()));
      if (!isAuthenticatedWawiManualSale && nonBacGifts && !strictExclusiveCampaign) {
        const rows = await db.select({ key: shopSettings.key, value: shopSettings.value }).from(shopSettings)
          .where(inArray(shopSettings.key, ["promo_2for3_enabled", "promo_2for3_expires_at", "promo_2for3_mode", "promo_2for3_products"]));
        const settings = new Map(rows.map(row => [row.key, row.value]));
        let products: string[] = [];
        try { const parsed = JSON.parse(settings.get("promo_2for3_products") || "[]"); if (Array.isArray(parsed)) products = parsed.filter(value => typeof value === "string"); } catch { /* existing gift validation rejects malformed filters */ }
        const mode = settings.get("promo_2for3_mode");
        multiBuy = { enabled: settings.get("promo_2for3_enabled") === "true", expiresAt: settings.get("promo_2for3_expires_at") || null, mode: mode === "include" || mode === "exclude" ? mode : "all", products };
        input.items = removeExpiredMultiBuyGifts(input.items, multiBuy);
        assertMultiBuyAllowsCodes(input.items, multiBuy, { ...input, rppReferralCode: requestedRppCodes.referralCode });
      }

      // A public Creator/Partner code is a server-authoritative commercial term.
      // Its customer discount is never accepted from the browser. Creator codes
      // are reusable by policy; exact terms are snapshotted with the new order.
      let resolvedPublicPartnerCode: ResolvedPartnerCode | null = null;
      let publicPartnerDiscountEligible = false;
      if (input.partnerCode?.trim() && !input.partnerNumber?.trim()) {
        resolvedPublicPartnerCode = await resolveActivePartnerCode(input.partnerCode);
        if (!resolvedPublicPartnerCode) throw new Error("PARTNER_CODE_UNGUELTIG");
        input.partnerCode = resolvedPublicPartnerCode.partnerCode;
        publicPartnerDiscountEligible = isDiscountAllowedForProgram(
          resolvedPublicPartnerCode.program,
          input.customer.email,
          resolvedPublicPartnerCode.partnerEmail,
        );
        const normalizedCustomerEmail = input.customer.email?.trim().toLowerCase() || "";
        // CRM attribution also accompanies manual/OTC sales without an email.
        // It must not turn the partner's first-use policy into a sale-entry requirement.
        // Public checkout and every identifiable contact retain the existing guard.
        if ((resolvedPublicPartnerCode.program.customerDiscountPolicy === 'first_paid_code_use'
          || resolvedPublicPartnerCode.program.commissionPolicy === 'first_paid_code_order')
          && (!isAuthenticatedWawiManualSale || normalizedCustomerEmail)) {
          partnerPaidCodeContactKey(resolvedPublicPartnerCode.partnerCode, normalizedCustomerEmail);
        }
        if (publicPartnerDiscountEligible && normalizedCustomerEmail && !isRepeatCodeUseAllowed(resolvedPublicPartnerCode.program)) {
          const pool = await getPool();
          if (!pool) throw new Error("Database not available");
          publicPartnerDiscountEligible = !(await hasOtherPaidCodeOrder(
            (text, values) => pool.query(text, values), resolvedPublicPartnerCode.partnerCode, normalizedCustomerEmail,
          ));
        }
      }

      // Referral identity and a general promo are separate server-owned facts.
      // Legacy callers may still put the RPP code in discountCode.
      const rppCodes=splitRppCheckoutCodes(input);
      let resolvedRppReferralCode: ResolvedRppReferralCode | null = null;
      let rppWelcomeEligible=false;
      if(rppCodes.referralCode) {
        if(input.storeKey!=='369research')throw Error('RPP_STORE_UNGUELTIG');
        if(!hasRppCheckoutContact(input.customer))throw Error('RPP_KUNDENIDENTITAET_UNGEKLAERT');
        if(input.partnerCode?.trim()||input.partnerNumber?.trim()||hasKwkRequest||(input.creditUsed||0)>0)throw Error('RPP_CODE_NICHT_KOMBINIERBAR');
        resolvedRppReferralCode=await resolveRppReferralCode(db,rppCodes.referralCode);
        if(!resolvedRppReferralCode)throw Error('RPP_CODE_UNGUELTIG');
        if(checkoutCustomerDataChangeResolution?.kind==='conflict'||(checkoutCustomerDataChangeResolution?.kind==='no_unique_match'&&checkoutCustomerDataChangeResolution.reason==='ambiguous'))throw Error('RPP_KUNDENIDENTITAET_UNGEKLAERT');
        const existingId=checkoutCustomerDataChangeResolution?.kind==='matched'?checkoutCustomerDataChangeResolution.customer.id:null;
        rppWelcomeEligible=(await readRppCheckoutEligibility(db,existingId))==='new';
        input.discountCode=rppCodes.promotionCode;
      }

      // A general promo code, including an individual Follow-up code, is also
      // resolved server-side. It stacks sequentially with an independently
      // supplied public Creator/Partner code: catalogue/sale price -> automatic
      // shop discount -> promo code -> public partner code. Shipping is never
      // discounted by the partner code. The browser cannot choose a rate.
      let resolvedPromoCode: PromoDefinition | null = null;
      let resolvedPromoCodeRecord: { id: number; code: string; minimumOrder: number } | null = null;
      const normalizedPromotionCode = input.discountCode?.trim().toUpperCase() || "";
      if (normalizedPromotionCode) {
        if (resolvedPublicPartnerCode && normalizedPromotionCode === resolvedPublicPartnerCode.partnerCode.replace(/\s+/g, "").toUpperCase()) {
          throw new Error("AKTIONSCODE_ENTSPRICHT_PARTNERCODE");
        }
        const [promo] = await db.select().from(promoCodes)
          .where(and(eq(promoCodes.code, normalizedPromotionCode), eq(promoCodes.isActive, 1)))
          .limit(1);
        if (!promo) throw new Error("AKTIONSCODE_UNGUELTIG");

        const now = new Date();
        if ((promo.validFrom && now < promo.validFrom)
          || isPromoCodeExpired(promo, now)
          || ((promo.maxUses || 0) > 0 && promo.currentUses >= (promo.maxUses || 0))) {
          throw new Error("AKTIONSCODE_UNGUELTIG");
        }
        resolvedPromoCode = {
          discountType: promo.discountType,
          percentage: Number(promo.percentage || 0),
          fixedAmount: Number(promo.fixedAmount || 0),
          description: promo.description,
        };
        resolvedPromoCodeRecord = {
          id: promo.id,
          code: promo.code,
          minimumOrder: Number(promo.minOrder || 0),
        };
        input.discountCode = promo.code;
      }

      // A partner number identifies an authenticated self-order. Its monetary
      // terms are resolved below from the session-owned partner row; a public
      // code or any browser-provided percentage can never authorize this route.
      const requiresPartnerSession = !strictExclusiveCampaign && (Boolean(input.partnerNumber?.trim()) || (input.creditUsed || 0) > 0);
      const authenticatedPartner = requiresPartnerSession
        ? ctx.operationsPreview?.partnerId
          ? (await db.select().from(partners).where(and(eq(partners.id,ctx.operationsPreview.partnerId),eq(partners.isActive,1))).limit(1))[0]??null
          : await getAuthenticatedPartnerFromRequest(ctx.req)
        : null;
      if (requiresPartnerSession && !authenticatedPartner) {
        throw new Error("PARTNER_GUTHABEN_AUTHENTIFIZIERUNG_ERFORDERLICH");
      }
      if (authenticatedPartner && input.partnerNumber && input.partnerNumber !== authenticatedPartner.partnerNumber) {
        throw new Error("PARTNER_GUTHABEN_PARTNER_MISMATCH");
      }

      const leadRules=leadCampaignRules(resolvedPromoCode?.description);
      if(leadRules&&(!leadCampaignPricing||leadCampaignPricing.config.id!==leadRules.id||leadCampaignPricing.config.code!==normalizedPromotionCode))throw Error('KAMPAGNENCODE_NICHT_VERFUEGBAR');
      assertLeadCampaignCombination(leadRules,{partner:Boolean(resolvedPublicPartnerCode||authenticatedPartner||resolvedRppReferralCode),kwk:hasKwkRequest,promotion:nonBacGifts});
      if(leadRules?.usesPerCustomer===1){
        const email=input.customer.email?.trim().toLowerCase();if(!email)throw Error('KAMPAGNENCODE_KONTAKT_ERFORDERLICH');
        const used=await db.execute(sql`SELECT 1 FROM orders WHERE discount_code=${normalizedPromotionCode} AND lower(trim(email))=${email} AND status::text<>'storniert' LIMIT 1`);
        if(used.rows.length)throw Error('KAMPAGNENCODE_BEREITS_VERWENDET');
      }

      let selfOrderDiscountPercent: number | null = null;
      let authenticatedSelfOrderProgram: PartnerProgram | null = null;
      let authenticatedSelfOrderTerms: ReturnType<typeof resolveSelfOrderTerms> | null = null;
      if (authenticatedPartner) {
        const normalizedPartnerEmail = (authenticatedPartner.email || "").trim().toLowerCase();
        const normalizedOrderEmail = (input.customer.email || "").trim().toLowerCase();
        if (normalizedPartnerEmail && normalizedOrderEmail !== normalizedPartnerEmail) {
          throw new Error("PARTNER_SELBSTBESTELLUNG_EMAIL_MISMATCH");
        }
        const normalizeAddressPart = (value: string | null | undefined) => String(value || "")
          .trim().toLocaleLowerCase("de-DE").replace(/\s+/g, " ");
        const partnerHasDeliveryAddress = Boolean(
          authenticatedPartner.street && authenticatedPartner.zip && authenticatedPartner.city,
        );
        if (partnerHasDeliveryAddress && (
          normalizeAddressPart(input.customer.street) !== normalizeAddressPart(authenticatedPartner.street)
          || normalizeAddressPart(input.customer.houseNumber) !== normalizeAddressPart(authenticatedPartner.houseNumber)
          || normalizeAddressPart(input.customer.zip) !== normalizeAddressPart(authenticatedPartner.zip)
          || normalizeAddressPart(input.customer.city) !== normalizeAddressPart(authenticatedPartner.city)
          || normalizeAddressPart(input.customer.country) !== normalizeAddressPart(authenticatedPartner.country)
        )) {
          throw new Error("PARTNER_SELBSTBESTELLUNG_ADRESS_MISMATCH");
        }
        authenticatedSelfOrderProgram = await getPartnerProgram(authenticatedPartner.id);
        if (!authenticatedSelfOrderProgram?.active) throw new Error("PARTNER_PROGRAMM_NICHT_VERFUEGBAR");
        authenticatedSelfOrderTerms = resolveSelfOrderTerms(
          authenticatedSelfOrderProgram,
          Number(authenticatedPartner.customerDiscountPercent || 0),
          Number(authenticatedPartner.commissionPercent || 0),
        );
        selfOrderDiscountPercent = strictExclusiveCampaign ? 0 : authenticatedSelfOrderTerms.discountPercent;
      }

      // Shared real/preview preflight, before pricing can clamp a requested
      // amount and before order numbers, stock or customer writes. A balance
      // alone never authorizes redemption; final locked ledger checks remain.
      assertPartnerShopCreditAvailable(
        authenticatedSelfOrderProgram,
        input.creditUsed || 0,
        Number(authenticatedPartner?.creditBalance || 0),
      );

      // Im öffentlichen Shop werden Preise für KWK und den aktiven Dauerrabatt
      // zwingend aus dem aktuellen Katalog rekonstruiert. Eine WaWi-Anlage ist
      // dagegen ein bewusst manuell bepreister Geschäftsprozess: Preis und Menge
      // dieser Positionen dürfen dort niemals durch den Katalogpreis überschrieben
      // werden. Der Marker allein genügt aus Sicherheitsgründen nicht; er benötigt
      // zwingend eine gültige WaWi-Sitzung. So kann ein öffentlicher Request nie
      // manuelle Preise erzwingen und eine fehlende Sitzung nie still zu einer
      // Preisüberschreibung führen.
      if (authenticatedPartner && resolvedPromoCode) {
        throw new Error("PARTNER_AKTIONSCODE_AUSGESCHLOSSEN: Partnerbestellungen können nur den zentralen Shop-Dauerrabatt kombinieren.");
      }
      // A requested cold service is valid in public checkout too, but only after
      // a server-owned destination check. A client cannot disable mandatory cooling.
      const coldShippingRequested = !isAuthenticatedWawiPickup && input.coldShippingRequested === true;
      const coldShippingCatalog = await db.select({
        sku: articles.sku, shopProductId: articles.shopProductId, name: articles.name,
        category: articles.category, categories: articles.categories, shopVisible: articles.shopVisible, isActive: articles.isActive,
        id: articles.id, stock: articles.stock,
      }).from(articles);
      if (!isAuthenticatedWawiManualSale) {
        const cleaned = cleanBundleWater(input.items, coldShippingCatalog);
        if (cleaned.length !== input.items.length && !cleaned.some(item => !item.isFreeGift)) {
          throw new Error("SHOP_WARENKORB_LEER: Bitte den Warenkorb aktualisieren.");
        }
        input.items = cleaned;
      }
      // Raw ready selections must never be silently normalized into ordinary vials.
      // This new-sale guard also applies to authenticated/manual callers.
      assertNewNasalSale(input.items, coldShippingCatalog);
      const requestedNasalOptions = normalizePublicCheckoutPricingOptions(input.items, coldShippingCatalog).filter(i => i.isNasalDiySet);
      if (requestedNasalOptions.length && !ctx.screenshotOrder) {
        const bac = resolveNasalBacComponent(coldShippingCatalog);
        const paidBac = input.items.filter(i => !i.isFreeGift && [bac.sku, bac.shopProductId].some(ref => ref?.toLowerCase() === i.shopProductId?.toLowerCase()));
        const demand = [...requestedNasalOptions, ...paidBac].reduce((sum, item) => sum + item.quantity, 0);
        if (bac.stock < demand && !input.stockOverride) throw Error('ORDER_STOCK_DEMAND_NOT_COVERED');
      }
      if (!isAuthenticatedWawiManualSale) {
        input.items = normalizePublicCheckoutPricingOptions(input.items, coldShippingCatalog);
      }
      const trustedColdShippingItems = resolveTrustedColdShippingItems(input.items, coldShippingCatalog);
      const mandatoryColdShipping = trustedColdShippingItems.some(requiresColdChainShipping);
      assertPickupAllowsCold(input.customer,!isAuthenticatedWawiPickup&&(coldShippingRequested||mandatoryColdShipping));
      if (!isAuthenticatedWawiPickup && (coldShippingRequested || mandatoryColdShipping)) {
        const eligibility = await getColdShippingAvailability({
          country: input.customer.country, zip: input.customer.zip, city: input.customer.city,
        });
        if (!eligibility.eligible) {
          throw new Error(eligibility.status === "island"
            ? "KUEHLVERSAND_INSEL_AUSGESCHLOSSEN: Gekühlter Versand und kühlpflichtige Artikel sind an Inseladressen nicht möglich. Bitte entferne die betroffenen Positionen oder ändere die Lieferadresse."
            : "KUEHLVERSAND_ZIEL_UNGEKLAERT: Für diese Lieferadresse konnte gekühlter Versand nicht sicher freigegeben werden. Nicht kühlpflichtige Artikel bleiben mit Standardversand bestellbar.");
        }
      }
      // Der Shop-Checkout versendet wie bisher automatisch. Im manuellen
      // WaWi-Workflow ist Versand an den Kunden eine bewusste Einzelfreigabe;
      // der Browserwert ist erst nach erfolgreicher WaWi-Authentifizierung
      // wirksam und kann deshalb nicht den öffentlichen Checkout beeinflussen.
      const shouldSendConfirmation = shouldSendOrderConfirmation({
        isAuthenticatedWawiManualSale,
        sendOrderConfirmation: input.sendOrderConfirmation,
      });
      // Every public checkout is rebuilt from the current catalog before any
      // commercial term is evaluated. The authenticated manual WaWi workflow is
      // intentionally excluded because its manually entered prices have a
      // separate, server-authorized business process.
      let publicBundleEvidence:{ids:number[];snapshot:string}|null=null;
      if (!isAuthenticatedWawiManualSale) {
        const catalog = await db.select({
          sku: articles.sku,
          shopProductId: articles.shopProductId,
          name: articles.name,
          sellingPrice: articles.sellingPrice,
          salePrice: articles.salePrice,
          variants: articles.variants,
          isActive: articles.isActive,
          shopVisible: articles.shopVisible,
        }).from(articles);
        authorizePublicGiftLines(input.items, catalog, multiBuy, strictExclusiveCampaign);
        const repriced = repricePublicCheckoutItems(input.items, catalog);
        input.items = repriced.items;
        input.subtotal = repriced.subtotal;
        if(input.items.some(i=>!i.isFreeGift&&i.variant?.startsWith('Bundle:'))){
          const definitions=await db.select().from(checkoutBundles);
          const members=await db.select().from(checkoutBundleItems);
          const bundlePricing=pricePublicBundles(input.items,catalog,definitions,members,strictExclusiveCampaign);
          input.items=bundlePricing.items;input.subtotal=bundlePricing.subtotal;
          const selectedDefinitions=definitions.filter(b=>bundlePricing.bundleIds.includes(b.id));
          const selectedMembers=members.filter(m=>bundlePricing.bundleIds.includes(m.bundleId));
          publicBundleEvidence={ids:bundlePricing.bundleIds,snapshot:bundlePricingSnapshot(selectedDefinitions,selectedMembers)};
        }
      }
      // The browser may show a free 3 ml BAC line for qualifying peptide vials,
      // but it must never create one for cosmetics or other non-vial products.
      // Rebuild that one generated gift from the catalogue before every public
      // checkout is priced, stocked or persisted. Manual WaWi lines remain a
      // separate, explicitly controlled workflow.
      if (!isAuthenticatedWawiManualSale) {
        const bacEligibilityCatalog = await db.select({
          sku: articles.sku,
          shopProductId: articles.shopProductId,
          category: articles.category,
          categories: articles.categories,
        }).from(articles);
        const physicalBacForms = resolveTrustedColdShippingItems(input.items, coldShippingCatalog);
        const qualifiedBacItems = input.items.map((item, index) => ({ ...item,
          isPlugPlay: physicalBacForms[index].isPlugPlay,
          isNasalSpray: physicalBacForms[index].isNasalSpray,
          isNasalDiySet: physicalBacForms[index].isNasalDiySet,
        }));
        // Physical forms forbid BAC with fixed ready cartridges; restore billable
        // options before any later canonical KWK repricing to avoid another +15.
        input.items = normalizePublicCheckoutPricingOptions(
          reconcileFreeBacWaterForShopOrder(qualifiedBacItems, bacEligibilityCatalog, configuredGlobalDiscount),
          coldShippingCatalog,
        );
      }
      // A standalone public code's minimum order is evaluated only after the
      // server owns every item price and the pre-discount merchandise subtotal.
      // KWK retains its dedicated validation and customer-facing error below.
      if (!isAuthenticatedWawiManualSale && resolvedPromoCodeRecord && !hasKwkRequest) {
        assertPromotionMinimumOrder(
          resolvedPromoCodeRecord.minimumOrder,
          input.subtotal,
        );
      }

      // Kombinationen werden erst entschieden, nachdem gültige Codes und deren
      // serverseitige Gegenstücke aufgelöst sind. Ein nicht stackbarer Code bleibt
      // gültig; ausschließlich beide globalen Vorteile entfallen.
      const globalBenefitResolution = resolveGlobalAutomaticDiscountBenefits(
        configuredGlobalDiscount,
        {
          merchandiseSubtotal: input.subtotal,
          shippingRegion: resolveShippingRegion(input.customer.country),
          hasPromotionCode: Boolean(resolvedPromoCode || rppWelcomeEligible),
          hasPartnerCreatorCode: Boolean(resolvedPublicPartnerCode || authenticatedPartner),
          hasKwk: hasKwkRequest,
        },
      );
      const activeGlobalDiscount = configuredGlobalDiscount;
      const automaticGlobalDiscountAmount = globalBenefitResolution.globalDiscountApplies && activeGlobalDiscount && leadRules?.stack.automatic!==false
        ? calculateAutomaticGlobalDiscount(input.subtotal, activeGlobalDiscount.percentage)
        : 0;
      // Browserwerte für Versand sind niemals maßgeblich. Jeder öffentliche
      // Checkout startet mit der kanonischen Länder-/Positionsberechnung;
      // erst ein serverseitig freigegebener Promo- oder Dauervorteil darf sie
      // auf null setzen. Das verhindert kostenlose Versandwege durch eine
      // manipulierte Checkout-Payload.
      if (!isAuthenticatedWawiManualSale) {
        input.shipping = calculateAuthoritativeShipping({
          country: input.customer.country,
          items: trustedColdShippingItems,
          promoDescription: resolvedPromoCode?.description,
          coldChainRequested: coldShippingRequested,
          coldShippingSurcharge: configuredGlobalDiscount?.coldShippingSurcharge ?? undefined,
          freeBaseShipping: globalBenefitResolution.globalFreeShippingApplies && leadRules?.stack.automatic!==false,
        });
        input.shippingCountry = resolveShippingRegion(input.customer.country);
      } else if (resolvedPromoCode) {
        const [promo] = await db.select({ minOrder: promoCodes.minOrder })
          .from(promoCodes)
          .where(eq(promoCodes.id, resolvedPromoCodeRecord!.id))
          .limit(1);
        if (!promo) {
          throw new Error("AKTIONSCODE_UNGUELTIG");
        }
        assertPromotionMinimumOrder(Number(promo.minOrder || 0), input.subtotal);
        input.shipping = calculateAuthoritativeShipping({
          country: input.customer.country,
          items: trustedColdShippingItems,
          promoDescription: resolvedPromoCode.description,
          coldChainRequested: coldShippingRequested,
          coldShippingSurcharge: configuredGlobalDiscount?.coldShippingSurcharge ?? undefined,
          freeBaseShipping: globalBenefitResolution.globalFreeShippingApplies && leadRules?.stack.automatic!==false,
        });
        input.shippingCountry = resolveShippingRegion(input.customer.country);
      }
      if (globalBenefitResolution.globalFreeShippingApplies && leadRules?.stack.automatic!==false && !isAuthenticatedWawiPickup) {
        input.shipping = calculateAuthoritativeShipping({
          country: input.customer.country, items: trustedColdShippingItems,
          coldChainRequested: coldShippingRequested, freeBaseShipping: true,
          coldShippingSurcharge: configuredGlobalDiscount?.coldShippingSurcharge ?? undefined,
        });
        input.shippingCountry = resolveShippingRegion(input.customer.country);
      }
      // The catalog-backed subtotal is available now. Every public shop term is
      // rebuilt here from its server-owned source; an old browser preview must
      // never change the payable amount. An authenticated partner's own discount
      // and separately entered shop credit are intentionally both retained.
      const authoritativePromoDiscount = resolvedPromoCode
        ? calculatePromoDiscount({
            subtotal: input.subtotal,
            items: input.items,
            promo: resolvedPromoCode,
            precedingProductDiscount: automaticGlobalDiscountAmount,
          })
        : 0;
      const authoritativeRppDiscount=calculateRppWelcomeDiscount({subtotal:input.subtotal,automaticDiscount:automaticGlobalDiscountAmount,promotionDiscount:authoritativePromoDiscount,eligible:rppWelcomeEligible});
      const authoritativePartnerDiscount = resolvedPublicPartnerCode
        ? calculatePublicPartnerCustomerDiscount({
            subtotal: input.subtotal,
            priorProductDiscount: automaticGlobalDiscountAmount + authoritativePromoDiscount,
            percentage: publicPartnerDiscountEligible ? resolvedPublicPartnerCode.customerDiscountPercent : 0,
            isAuthenticatedWawiManualSale,
          })
        : authenticatedPartner
          ? calculateProgramDiscount(
              input.subtotal,
              automaticGlobalDiscountAmount,
              selfOrderDiscountPercent || 0,
            )
          : 0;
      input.partnerDiscount = resolvedPublicPartnerCode || authenticatedPartner
        ? authoritativePartnerDiscount
        : 0;
      if (!isAuthenticatedWawiManualSale && !hasKwkRequest) {
        const authoritativeShopPricing = calculateAuthoritativeShopCheckoutPricing({
          subtotal: input.subtotal,
          shipping: input.shipping,
          automaticGlobalDiscount: automaticGlobalDiscountAmount,
          promotionDiscount: roundMoney(authoritativePromoDiscount + authoritativeRppDiscount),
          partnerDiscount: authoritativePartnerDiscount,
          partnerCreditUsed: authenticatedPartner ? roundMoney(input.creditUsed || 0) : 0,
        });
        input.creditUsed = authoritativeShopPricing.partnerCreditUsed;
        input.discount = authoritativeShopPricing.totalDiscount;
        input.total = authoritativeShopPricing.total;
      }
      const submittedAutomaticGlobalDiscount = roundMoney((input.discountBreakdown || [])
        .filter((entry) => entry.source === "automatic_global_percent")
        .reduce((sum, entry) => sum + entry.amount, 0));
      // Der automatische Dauerrabatt ist immer serverautoritativ. Eine alte
      // Browser- oder WaWi-Preisvorschau darf keinen Verkauf blockieren; der
      // mitgesendete Betrag wird ausschließlich dazu genutzt, die übrigen
      // bewusst gewährten Rabattanteile unverändert zu isolieren.

      // Public prices were already rebuilt above; manual quotes keep their
      // deliberate base price, but may never omit or duplicate a cold surcharge.
      const hasColdShippingService = !isAuthenticatedWawiPickup && (coldShippingRequested || mandatoryColdShipping);
      if (hasColdShippingService) {
        (input as any)._coldShippingNote = mandatoryColdShipping
          ? "Kühlversand aktiv (pflichtig durch Plug&Play/Nasenspray)"
          : "Kühlversand aktiv (gewählt)";
        if (isAuthenticatedWawiManualSale) {
          input.shipping = calculateAuthoritativeShipping({
            country: input.customer.country, items: trustedColdShippingItems,
            promoDescription: resolvedPromoCode?.description,
            coldChainRequested: coldShippingRequested,
            freeBaseShipping: globalBenefitResolution.globalFreeShippingApplies || input.freeBaseShippingRequested === true || input.shipping === 0,
            coldShippingSurcharge: configuredGlobalDiscount?.coldShippingSurcharge ?? undefined,
          });
          input.shippingCountry = resolveShippingRegion(input.customer.country);
        }
      }

      // Screenshot requests are signed, server-reconstructed catalog orders.
      // Rebuild base shipping for all combinations, including explicit free base
      // plus promo; preserve the existing manual/public logic everywhere else.
      if (ctx.screenshotOrder) {
        input.shipping = calculateAuthoritativeShipping({
          country: input.customer.country, items: trustedColdShippingItems,
          promoDescription: resolvedPromoCode?.description, coldChainRequested: coldShippingRequested,
          freeBaseShipping: globalBenefitResolution.globalFreeShippingApplies || input.freeBaseShippingRequested === true,
          coldShippingSurcharge: configuredGlobalDiscount?.coldShippingSurcharge ?? undefined,
        });
        input.shippingCountry = resolveShippingRegion(input.customer.country);
      }

      // Waive fees only, never the physical cold service or its destination guard
      // above. Public/shop and non-admin manual requests cannot activate this.
      if (freeShippingApplied) {
        input.shipping = 0;
        input.shippingCountry = resolveShippingRegion(input.customer.country);
      }

      if (isAuthenticatedWawiPickup) {
        input.shipping = 0;
        input.shippingCountry = "Abholung";
      }
        const lineSubtotal = roundMoney(input.items.reduce((sum, item) => sum + item.price * item.quantity, 0));
      if (!hasKwkRequest && Math.abs(lineSubtotal - roundMoney(input.subtotal)) > 0.02) {
        throw new Error("Bestellsumme stimmt nicht mit den Artikelpositionen überein");
      }

      // ── KWK: verbindliche serverseitige Geschäfts- und Summenregeln ──
      // Allgemeine Aktionscodes dürfen mit KWK kombiniert werden. Jede Form einer
      // Partnerzuordnung (Code, Nummer, Rabatt oder Guthaben) schließt KWK dagegen aus.
      let kwkReferralAccount: { id: number; email: string; phone: string } | null = null;
      let kwkCreditAccountId: number | null = null;
      let kwkSessionVersion: number | null = null;
      if (hasKwkRequest) {
        const normalizedDiscountCode = input.discountCode?.trim().toUpperCase() || "";
        let discountCodeIsPartnerCode = false;
        if (normalizedDiscountCode) {
          discountCodeIsPartnerCode = Boolean(await resolveActivePartnerCode(normalizedDiscountCode));
        }

        const hasPartnerCombination = Boolean(
          input.partnerCode?.trim()
          || input.partnerNumber?.trim()
          || (input.partnerDiscount || 0) > 0
          || (input.creditUsed || 0) > 0
          || discountCodeIsPartnerCode
        );
        if (hasPartnerCombination) {
          throw new Error("KWK_PARTNER_AUSGESCHLOSSEN: Partnercodes, Partnerbestellungen und Partnerguthaben können nicht mit KWK kombiniert werden.");
        }
        if (input.kwkCode?.trim() && requestedKwkCredit > 0) {
          throw new Error("KWK_NEUKUNDENRABATT_UND_GUTHABEN_NICHT_KOMBINIERBAR");
        }
        if (requestedKwkCredit > 0) {
          // Trusted synthetic preview returns before every real write below.
          const authenticatedKwk = ctx.operationsPreview?.kwkCreditAccountId
            ? { kwkId: ctx.operationsPreview.kwkCreditAccountId, sessionVersion: null }
            : input.kwkCreditToken ? await getAuthenticatedKwkFromToken(input.kwkCreditToken) : null;
          if (!authenticatedKwk) {
            throw new Error("KWK_GUTHABEN_AUTHENTIFIZIERUNG_ERFORDERLICH");
          }
          kwkCreditAccountId = authenticatedKwk.kwkId;
          kwkSessionVersion = authenticatedKwk.sessionVersion;
        }

        let promoDefinition: PromoDefinition | null = null;
        if (normalizedDiscountCode) {
          const [promo] = await db.select().from(promoCodes)
            .where(and(eq(promoCodes.code, normalizedDiscountCode), eq(promoCodes.isActive, 1)))
            .limit(1);
          if (!promo) {
            throw new Error("KWK_AKTIONSCODE_UNGUELTIG: Mit KWK können ausschließlich gültige allgemeine Aktionscodes kombiniert werden.");
          }

          const now = new Date();
          const validUntil = promo.validUntil ? new Date(promo.validUntil) : null;
          if (validUntil) validUntil.setHours(23, 59, 59, 999);
          if ((promo.validFrom && now < promo.validFrom)
            || (validUntil && now > validUntil)
            || ((promo.maxUses || 0) > 0 && promo.currentUses >= (promo.maxUses || 0))) {
            throw new Error("KWK_AKTIONSCODE_UNGUELTIG: Der allgemeine Aktionscode ist für diese Bestellung nicht gültig.");
          }
          assertPromotionMinimumOrder(
            Number(promo.minOrder || 0),
            input.subtotal,
            "KWK_AKTIONSCODE_UNGUELTIG: Der allgemeine Aktionscode ist für diese Bestellung nicht gültig.",
          );

          promoDefinition = {
            discountType: promo.discountType,
            percentage: Number(promo.percentage || 0),
            fixedAmount: Number(promo.fixedAmount || 0),
            description: promo.description,
          };
        }

        if (input.kwkCode?.trim()) {
          if (!await isKwkEnabled()) {
            throw new Error("KWK_PROGRAMM_INAKTIV");
          }
          const pool = await getPool();
          if (!pool) throw new Error("Database not available");
          const referralAccountResult = await pool.query(
            `SELECT id, email, phone FROM kwk_accounts
             WHERE referral_code=$1 AND status='aktiv' AND deleted_at IS NULL LIMIT 1`,
            [input.kwkCode.trim().toUpperCase()],
          );
          if (referralAccountResult.rows.length !== 1) {
            throw new Error("KWK_CODE_UNGUELTIG");
          }
          const resolvedKwkAccount = referralAccountResult.rows[0] as { id: number; email: string; phone: string };
          kwkReferralAccount = resolvedKwkAccount;

          const customerEmail = (input.customer.email || "").trim().toLowerCase();
          const customerPhone = normalizeKwkPhone(input.customer.phone);
          const selfReferral = Boolean(
            (customerEmail && customerEmail === String(resolvedKwkAccount.email || "").trim().toLowerCase())
            || (customerPhone && customerPhone === normalizeKwkPhone(String(resolvedKwkAccount.phone || "")))
          );
          if (selfReferral) {
            throw new Error("KWK_SELBSTWERBUNG_NICHT_ERLAUBT");
          }
        }

        const promoDiscount = calculatePromoDiscount({
          subtotal: input.subtotal,
          items: input.items,
          promo: promoDefinition,
          precedingProductDiscount: automaticGlobalDiscountAmount,
        });
        input.shipping = calculateAuthoritativeShipping({
          country: input.customer.country,
          items: trustedColdShippingItems,
          promoDescription: promoDefinition?.description,
          coldChainRequested: coldShippingRequested,
          freeBaseShipping: globalBenefitResolution.globalFreeShippingApplies && leadRules?.stack.automatic!==false,
          coldShippingSurcharge: configuredGlobalDiscount?.coldShippingSurcharge ?? undefined,
        });
        input.shippingCountry = resolveShippingRegion(input.customer.country);
        if (freeShippingApplied) input.shipping = 0;
        const authoritative = calculateAuthoritativeKwkOrder({
          subtotal: input.subtotal,
          shipping: input.shipping,
          globalDiscount: automaticGlobalDiscountAmount,
          promoDiscount,
          kwkCreditUsed: requestedKwkCredit,
          applyReferralDiscount: Boolean(kwkReferralAccount),
        });

        // Ab hier werden ausschließlich die vom Server ermittelten Geldwerte gespeichert,
        // per E-Mail versendet und für Guthaben/Provisionen verwendet.
        input.kwkDiscount = authoritative.kwkDiscount;
        input.kwkCreditUsed = authoritative.kwkCreditUsed;
        input.discount = authoritative.totalDiscount;
        input.total = authoritative.total;
      }

      // Diese Korrektur gehört ausschließlich in den authentifizierten WaWi-
      // Verkaufsprozess. Shop-Checkouts wurden oben bereits vollständig aus
      // serverautoritativen Rabattquellen aufgebaut und dürfen hier nicht noch
      // einmal aus einer alten Browseraufschlüsselung überschrieben werden.
      if (isAuthenticatedWawiManualSale && !hasKwkRequest) {
        const authoritativeWawiPricing = calculateAuthoritativeWawiManualOrder({
          subtotal: input.subtotal,
          shipping: input.shipping,
          submittedDiscount: strictExclusiveCampaign ? submittedAutomaticGlobalDiscount : ctx.screenshotOrder && resolvedPromoCode ? authoritativePromoDiscount : input.discount,
          submittedAutomaticGlobalDiscount,
          authoritativeAutomaticGlobalDiscount: automaticGlobalDiscountAmount,
        });
        input.discount = authoritativeWawiPricing.totalDiscount;
        input.total = authoritativeWawiPricing.total;
      }

      if(!isAuthenticatedWawiManualSale&&leadCampaignPricing){
        const c=leadCampaignPricing.config,region=resolveShippingRegion(input.customer.country);
        const cold=coldShippingRequested||trustedColdShippingItems.some(requiresColdChainShipping);
        const oldCold=activeGlobalDiscount?.coldShippingSurcharge??COLD_CHAIN_SHIPPING_SURCHARGE;
        const existingBase=Math.max(0,Math.round(input.shipping*100)-(cold?Math.round(oldCold*100):0));
        const afterProducts=Math.max(0,Math.round((input.subtotal-input.discount+(input.creditUsed||0)+(input.kwkCreditUsed||0))*100));
        const next=campaignShipping({id:c.id,stack:c.stack,usesPerCustomer:c.usesPerCustomer,threshold:c.threshold,basis:c.basis,regions:c.regions},Math.round(input.subtotal*100),afterProducts,region,cold,leadCampaignPricing.shipping.cold,existingBase)/100;
        input.total=roundMoney(input.total-input.shipping+next);input.shipping=next;
      }
      const expectedTotal = roundMoney(input.subtotal - input.discount + input.shipping);
      if ([input.subtotal, input.discount, input.shipping, input.total].some((value) => !Number.isFinite(value) || value < 0)
          || input.discount > input.subtotal + 0.02
          || (input.kwkCreditUsed || 0) < 0
          || (input.kwkCreditUsed || 0) > input.discount + 0.02
          || Math.abs(expectedTotal - roundMoney(input.total)) > 0.02) {
        throw new Error("Ungültige Rabatt-, Versand- oder Gesamtberechnung");
      }
      const authoritativeKwkCredit = roundMoney(input.kwkCreditUsed || 0);
      // Die globale Aktion wird nie aus dem Browser übernommen. Ihre Zeile wird
      // aus der aktiven DB-Konfiguration neu aufgebaut und ist damit in jeder
      // Bestellung sauber von Aktionscodes, Partnern und Guthaben getrennt.
      const submittedDiscountBreakdown = (input.discountBreakdown || [])
        .filter((entry) => entry.amount > 0
          && shouldKeepClientDiscountBreakdownSource(entry.source, {
            hasResolvedPromotionCode: Boolean(resolvedPromoCode || resolvedRppReferralCode),
            hasResolvedPublicPartnerCode: Boolean(resolvedPublicPartnerCode),
            hasAuthenticatedPartnerSelfOrder: Boolean(authenticatedPartner),
          }))
        .map((entry) => ({
          ...entry,
          amount: roundMoney(entry.amount),
          percentage: entry.percentage === undefined ? undefined : roundMoney(entry.percentage),
        }));
      if (automaticGlobalDiscountAmount > 0 && activeGlobalDiscount) {
        submittedDiscountBreakdown.unshift({
          source: "automatic_global_percent" as const,
          label: activeGlobalDiscount.labelDe,
          amount: automaticGlobalDiscountAmount,
          percentage: activeGlobalDiscount.percentage,
        });
      }
      if (resolvedPromoCode) {
        const authoritativePromoDiscount = calculatePromoDiscount({
          subtotal: input.subtotal,
          items: input.items,
          promo: resolvedPromoCode,
          precedingProductDiscount: automaticGlobalDiscountAmount,
        });
        if (authoritativePromoDiscount > 0) {
          submittedDiscountBreakdown.push({
            source: "promotion_code" as const,
            label: `Aktionscode: ${resolvedPromoCodeRecord?.code || normalizedPromotionCode}`,
            amount: authoritativePromoDiscount,
            percentage: resolvedPromoCode.discountType === "percent" ? resolvedPromoCode.percentage : undefined,
            code: resolvedPromoCodeRecord?.code || normalizedPromotionCode,
          });
        }
      }
      if(resolvedRppReferralCode && authoritativeRppDiscount>0) submittedDiscountBreakdown.push({source:'rpp_referral' as const,label:`RPP Neukundenrabatt: ${resolvedRppReferralCode.code}`,amount:authoritativeRppDiscount,percentage:10,code:resolvedRppReferralCode.code});
      const authoritativePartnerDiscountForBreakdown = roundMoney(input.partnerDiscount || 0);
      if ((resolvedPublicPartnerCode || authenticatedPartner) && authoritativePartnerDiscountForBreakdown > 0) {
        const isCreatorSelfOrder = Boolean(authenticatedPartner && authenticatedSelfOrderProgram?.key === "creator");
        const partnerDiscountPercent = selfOrderDiscountPercent
          ?? resolvedPublicPartnerCode?.customerDiscountPercent
          ?? 0;
        submittedDiscountBreakdown.push({
          source: "partner_self_discount" as const,
          label: authenticatedPartner
            ? (isCreatorSelfOrder
                ? `Creator-Eigenbestellung (${partnerDiscountPercent}%)`
                : `Partnereigenbestellung (${partnerDiscountPercent}%)`)
            : (resolvedPublicPartnerCode?.program.key === "creator"
                ? `Creator-Code ${resolvedPublicPartnerCode.partnerCode} (${partnerDiscountPercent}%)`
                : `Partner-Code ${resolvedPublicPartnerCode?.partnerCode} (${partnerDiscountPercent}%)`),
          amount: authoritativePartnerDiscountForBreakdown,
          percentage: partnerDiscountPercent,
          ...(resolvedPublicPartnerCode ? { code: resolvedPublicPartnerCode.partnerCode } : {}),
        });
      }
      const authoritativePartnerCredit = roundMoney(authenticatedPartner ? input.creditUsed || 0 : 0);
      if (authenticatedPartner && authoritativePartnerCredit > 0) {
        submittedDiscountBreakdown.push({
          source: "partner_credit" as const,
          label: "Partnerguthaben eingelöst",
          amount: authoritativePartnerCredit,
          percentage: undefined,
        });
      }
      if (!isAuthenticatedWawiManualSale) {
        // All canonical repricing is complete. Persist trusted ready-form flags,
        // but never feed fixed cartridge flags back into option pricing.
        const physicalForms = resolveTrustedColdShippingItems(input.items, coldShippingCatalog);
        input.items = input.items.map((item, index) => ({ ...item,
          isPlugPlay: physicalForms[index].isPlugPlay,
          isNasalSpray: physicalForms[index].isNasalSpray,
          // The billable DIY option also owns kit-component insertion. A fixed
          // catalogue DIY item must not generate a second component kit.
          isNasalDiySet: item.isNasalDiySet,
        }));
      }
      const submittedDiscountBreakdownTotal = roundMoney(
        submittedDiscountBreakdown.reduce((sum, entry) => sum + entry.amount, 0),
      );
      if (submittedDiscountBreakdownTotal > roundMoney(input.discount) + 0.02) {
        throw new Error("Rabattaufschlüsselung übersteigt den Gesamtbetrag");
      }
      const remainingUnattributedDiscount = roundMoney(input.discount - submittedDiscountBreakdownTotal);
      const discountBreakdown = [
        ...submittedDiscountBreakdown,
        ...(remainingUnattributedDiscount > 0
          ? [{
              source: "unattributed" as const,
              label: input.discountCode?.trim()
                ? `Nicht aufgeschlüsselter Rest zu Rabattcode: ${input.discountCode.trim()}`
                : "Rabattursprung nicht strukturiert übermittelt",
              amount: remainingUnattributedDiscount,
              ...(input.discountCode?.trim() ? { code: input.discountCode.trim() } : {}),
            }]
          : []),
      ];

      // Bestandsoverride ist strikt an einen authentifizierten Admin gebunden.
      // Eine Shop-Bestellung besitzt keinen WaWi-Admin-Token und kann diese Prüfung nie umgehen.
      const stockOverrideRequested = input.stockOverride?.enabled === true;
      const stockOverrideAuthorized = stockOverrideRequested && ctx.user?.role === "admin";
      if (stockOverrideRequested && !stockOverrideAuthorized) {
        throw new Error("Bestandsoverride ist ausschließlich für den Master-Admin erlaubt");
      }
      if (stockOverrideRequested && !input.stockOverride?.reason?.trim()) {
        throw new Error("Für eine Bestellung trotz fehlendem Bestand ist eine Begründung erforderlich");
      }

      // Deutsche Adressplausibilität wird serverseitig erneut geprüft. Das Frontend
      // zeigt denselben Befund vorher an; diese Prüfung verhindert ein Umgehen per Request.
      if(ctx.operationsPreview){
        if(await findActiveCheckoutBlock(input.customer))throw Error(CUSTOMER_ORDER_BLOCKED_CODE);
        if(kwkReferralAccount)await assertKwkNewCustomer(db,input.customer);
        if((input.kwkCreditUsed||0)>0&&kwkCreditAccountId)await assertKwkCreditAvailable(db,kwkCreditAccountId,input.kwkCreditUsed||0);
        let partnerCustomerCheck;
        if (resolvedPublicPartnerCode) {
          const pool = await getPool();
          if (!pool) throw new Error("Database not available");
          const previousPaid = resolvedPublicPartnerCode.program.commissionPolicy === 'first_paid_code_order' && input.customer.email
            ? await hasOtherPaidCodeOrder((text, values) => pool.query(text, values), resolvedPublicPartnerCode.partnerCode, input.customer.email) : false;
          partnerCustomerCheck = {
            ...publicCodeCommissionPreview(resolvedPublicPartnerCode, {
              subtotal: input.subtotal, discount: input.discount,
              creditUsed: (input.creditUsed || 0) + (input.kwkCreditUsed || 0), email: input.customer.email || null,
            }, previousPaid),
            customerDiscountEligible: publicPartnerDiscountEligible,
            appliedCustomerDiscount: authoritativePartnerDiscount,
          };
        }
        return {operationsPreview:{...(leadCampaignPricing?{dispatchNotice:campaignDispatchNotice(leadCampaignPricing.config.dispatch)}:{}),partnerCustomerCheck,subtotal:input.subtotal,shipping:input.shipping,discount:input.discount,total:input.total,discountBreakdown,items:input.items.map(i=>({shopProductId:i.shopProductId,name:i.name,dosage:i.dosage,quantity:i.quantity,price:i.price})),addressChecked:true,addressValidation:await validateGermanAddress(input.customer)}};
      }
      const addressValidation = await validateGermanAddress(input.customer);
      const addressWarningNeedsConfirmation = addressValidation.applicable
        && (addressValidation.status === "warning" || addressValidation.status === "unavailable");
      if (addressWarningNeedsConfirmation && input.addressValidationOverride?.confirmed !== true) {
        throw new Error(`ADRESSPRUEFUNG_BESTAETIGUNG_ERFORDERLICH: ${addressValidation.warnings.map((warning) => warning.message).join(" ")}`);
      }

      // ── Hilfsfunktion: Checkout-Fehler als Backup speichern + E-Mail an Admin ──
      const saveFailedOrder = async (errorMsg: string, attemptedOrderId?: string) => {
        if(ctx.jarvyOrder || ctx.screenshotOrder)return;
        try {
          const pool = await getPool();
          if (pool) {
            await pool.query(`
              CREATE TABLE IF NOT EXISTS failed_orders (
                id SERIAL PRIMARY KEY,
                attempted_order_id VARCHAR(50),
                customer_name VARCHAR(200),
                customer_email VARCHAR(320),
                customer_phone VARCHAR(50),
                total DECIMAL(10,2),
                items_json TEXT,
                input_json TEXT,
                error_message TEXT,
                created_at TIMESTAMP DEFAULT NOW()
              )
            `);
            await pool.query(
              `INSERT INTO failed_orders (attempted_order_id, customer_name, customer_email, customer_phone, total, items_json, input_json, error_message)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [
                attemptedOrderId || `FEHLER-${Date.now()}`,
                `${input.customer.firstName} ${input.customer.lastName}`,
                input.customer.email || '',
                input.customer.phone || '',
                input.total,
                JSON.stringify(input.items),
                JSON.stringify({ customer: input.customer, subtotal: input.subtotal, discount: input.discount, shipping: input.shipping, total: input.total, paymentMethod: input.paymentMethod }),
                errorMsg,
              ]
            );
            console.log(`[Orders] Failed order saved to failed_orders table`);
          }
        } catch (backupErr) {
          console.error('[Orders] CRITICAL: Failed to save failed order backup:', backupErr);
        }
        // Admin-E-Mail bei Checkout-Fehler
        try {
          const { ENV } = await import('./env.js');
          if (ENV.resendApiKey) {
            const alert = buildCheckoutFailureAlert({ orderId: attemptedOrderId || 'Unbekannte Referenz', customer: input.customer, items: input.items, total: input.total, errorMessage: errorMsg });
            const response = await fetch('https://api.resend.com/emails', {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${ENV.resendApiKey}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                from: 'noreply@mail.369research.eu',
                to: ['369rebackup@gmail.com'],
                subject: alert.subject,
                html: alert.html,
                text: alert.text,
              }),
            });
            if (!response.ok) throw new Error(`Operator checkout alert was not accepted (HTTP ${response.status})`);
          }
        } catch (emailErr) {
          console.error('[Orders] Failed to send failed-order alert email:', emailErr);
        }
      };

      const isPeps4petsOrder = input.storeKey === "peps4pets";
      const checkoutIdempotencyKey = isPeps4petsOrder ? input.checkoutIdempotencyKey : undefined;
      if (isPeps4petsOrder && !checkoutIdempotencyKey) {
        throw new Error("Peps4pets-Bestellungen benötigen einen stabilen Checkout-Schlüssel");
      }

      // Fast failure before any order number, stock movement or payment process.
      // The transaction below repeats this check under the same advisory locks so
      // an operator activating a block cannot race an in-flight checkout.
      if (await findActiveCheckoutBlock(input.customer)) {
        throw new Error(CUSTOMER_ORDER_BLOCKED_CODE);
      }

      if (ctx.screenshotOrder) {
        const preview = {input,discountBreakdown};
        const hash = screenshotHash({input:{...input,checkoutIdempotencyKey:undefined},discountBreakdown});
        if (ctx.screenshotOrder.mode === 'preview') return {screenshotPreview:preview,hash};
        if (hash !== ctx.screenshotOrder.expectedHash) throw Error('QUOTE_CHANGED');
      }

      // The dedicated Jarvy endpoint uses this same validation/pricing path.
      // Preview stops before sequence allocation, stock/order writes and messages.
      if (ctx.jarvyOrder) {
        if (!isAuthenticatedWawiManualSale || !ctx.user || input.stockOverride || input.partnerCode || input.partnerNumber || input.kwkCode || input.qrAttributionToken || input.storeKey !== '369research') throw new Error('JARVY_ORDER_SCOPE');
        const preview={input,discountBreakdown};
        if(ctx.jarvyOrder.mode==='preview') return {jarvyPreview:preview,hash:orderHash(preview)};
        if(ctx.jarvyOrder.expectedHash!==orderHash(preview))throw new Error('JARVY_ORDER_CHANGED');
      }

      const existingP4pResponse = (existingOrder: typeof orders.$inferSelect) => ({
        success: true,
        orderId: existingOrder.orderId,
        externalOrderReference: existingOrder.externalOrderReference || undefined,
      });

      let p4pLockClient: any = null;
      if (isPeps4petsOrder && checkoutIdempotencyKey) {
        const [existingBeforeLock] = await db.select().from(orders)
          .where(eq(orders.checkoutIdempotencyKey, checkoutIdempotencyKey)).limit(1);
        if (existingBeforeLock) return existingP4pResponse(existingBeforeLock);

        const pool = await getPool();
        if (!pool) throw new Error("Datenbank nicht verfügbar");
        const lockClient = await pool.connect();
        const lockResult = await lockClient.query(
          "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
          [`peps4pets-checkout:${checkoutIdempotencyKey}`],
        );
        if (!lockResult.rows[0]?.locked) {
          lockClient.release();
          const [existingWhileLocked] = await db.select().from(orders)
            .where(eq(orders.checkoutIdempotencyKey, checkoutIdempotencyKey)).limit(1);
          if (existingWhileLocked) return existingP4pResponse(existingWhileLocked);
          throw new Error("Deine Bestellung wird bereits verarbeitet. Bitte warte einen Moment und versuche es erneut.");
        }
        p4pLockClient = lockClient;
      }

      try {
      if (isPeps4petsOrder && checkoutIdempotencyKey) {
        const [existingAfterLock] = await db.select().from(orders)
          .where(eq(orders.checkoutIdempotencyKey, checkoutIdempotencyKey)).limit(1);
        if (existingAfterLock) return existingP4pResponse(existingAfterLock);
      }

      // ── Generate sequential canonical WaWi order ID from DB sequence ──
      let orderId = input.orderId || `369-${Date.now()}`;
      try {
        const { sql } = await import('drizzle-orm');
        const seqResult = await db.execute(sql`SELECT next_order_id() as order_id`);
        const rows = seqResult as any;
        if (rows && rows.length > 0 && rows[0].order_id) {
          orderId = rows[0].order_id;
        } else if (rows?.rows && rows.rows.length > 0) {
          orderId = rows.rows[0].order_id;
        }
      } catch (err) {
        if (ctx.screenshotOrder) throw Error('SCREENSHOT_ORDER_REFERENCE_UNAVAILABLE');
        console.warn('[Orders] Failed to generate sequential order ID, using fallback:', err);
      }

      let externalOrderReference: string | null = null;

      // Ein bewusst übergangener Hinweis wird sofort mit der finalen Bestellnummer
      // festgeschrieben. Der Nachweis enthält keine änderbare UI-Aktion.
      if (addressWarningNeedsConfirmation && !ctx.screenshotOrder) {
        await persistAddressValidation({
          input: input.customer,
          result: addressValidation,
          context: ctx.user?.role === "admin" ? "manual_order" : "checkout",
          orderId,
          overrideConfirmed: true,
          confirmedBy: ctx.user?.name || ctx.user?.username || (ctx.user?.role === "admin" ? "Master-Admin" : "Kunde"),
        });
      }

      // ── Partner logic: validate attribution and financial authorization ──
      let partnerCode = strictExclusiveCampaign ? null : input.partnerCode || null;
      let partnerNumber = strictExclusiveCampaign ? null : input.partnerNumber || null;
      let partnerDiscountAmount = roundMoney(input.partnerDiscount || 0);
      let partnerCommissionAmount = 0;
      let creditUsed = input.creditUsed || 0;
      let partnerSourceId: number | null = resolvedPublicPartnerCode?.partnerId || null;
      let partnerCodeIdSnapshot: number | null = resolvedPublicPartnerCode?.codeId || null;
      let partnerProgram: PartnerProgram | null = resolvedPublicPartnerCode?.program || null;
      let partnerCommissionPercentSnapshot: number | null = resolvedPublicPartnerCode?.commissionPercent || null;
      let partnerCommissionBaseSnapshot: number | null = null;

      if (authenticatedPartner && !strictExclusiveCampaign) {
        if (partnerNumber && partnerNumber !== authenticatedPartner.partnerNumber) {
          throw new Error("PARTNER_GUTHABEN_PARTNER_MISMATCH");
        }
        partnerNumber = authenticatedPartner.partnerNumber;
        // A self-order is attributed through the authenticated partner number,
        // never by copying the legacy CSV code mirror onto the order.
        partnerCode = null;
      }

      // Partner wird beim Checkout ausschließlich zugeordnet. Eine Gutschrift entsteht
      // erst nach bestätigtem Zahlungseingang im zentralen Partnerguthaben-Service.
      const resolvePartnerForOrder = async (partner: { id: number; code?: string | null }, reason: string) => {
        if (!partnerCode && partner.code) partnerCode = partner.code;
        partnerSourceId = partner.id;
        console.log(`[Orders] Partner zugeordnet: ${partner.code || authenticatedPartner?.partnerNumber || partner.id} (${reason}); Guthaben wird erst nach Zahlung gebucht.`);
      };

      // Case 1: Partner CODE was provided (customer or partner entered the code)
      if (partnerCode && resolvedPublicPartnerCode) {
        partnerCode = resolvedPublicPartnerCode.partnerCode;
        partnerSourceId = resolvedPublicPartnerCode.partnerId;
        partnerCodeIdSnapshot = resolvedPublicPartnerCode.codeId;
        partnerProgram = resolvedPublicPartnerCode.program;
        partnerCommissionPercentSnapshot = resolvedPublicPartnerCode.commissionPercent;
        await resolvePartnerForOrder({ id: resolvedPublicPartnerCode.partnerId, code: resolvedPublicPartnerCode.partnerCode }, "Code");
      }

      // Case 2: authenticated partner self-order. The session-owned partner is
      // the only authority for both direct discount and commission snapshots.
      if (partnerNumber && authenticatedPartner && !strictExclusiveCampaign) {
        await resolvePartnerForOrder({ id: authenticatedPartner.id, code: null }, "Eigenbestellung");
        partnerProgram = authenticatedSelfOrderProgram;
        // Actual payout Creator conversion earns zero; explicit shop-credit
        // programs retain their separate commission, even with a Creator key.
        partnerCommissionPercentSnapshot = authenticatedSelfOrderTerms?.commissionPercent ?? 0;
      }

      if (partnerProgram) {
        // Both Partner- and KWK-credit are payment methods, not discounts. The
        // commission base therefore restores them after the client total has
        // combined all discount and payment reductions into `input.discount`.
        partnerCommissionBaseSnapshot = roundMoney(Math.max(
          0,
          input.subtotal - input.discount + creditUsed + (input.kwkCreditUsed || 0),
        ));
        partnerCommissionAmount = roundMoney(partnerCommissionBaseSnapshot * (partnerCommissionPercentSnapshot || 0) / 100);
      }

      // Ein Guthabeneinsatz muss als eigener Wert vorliegen. Er wird erst nach
      // erfolgreichem Bestellabschluss im zentralen, idempotenten Ledger gebucht.
      if (creditUsed > 0 && !partnerNumber) {
        throw new Error("Guthabeneinlösung erfordert eine gültige Partnernummer");
      }
      if (creditUsed < 0 || creditUsed > input.discount || creditUsed > input.subtotal) {
        throw new Error("Ungültiger Guthabeneinsatz");
      }

      // ── Idempotency check: if order already exists, skip re-processing ──
      const existingOrder = isPeps4petsOrder && checkoutIdempotencyKey
        ? await db.select().from(orders).where(eq(orders.checkoutIdempotencyKey, checkoutIdempotencyKey)).limit(1)
        : await db.select().from(orders).where(eq(orders.orderId, orderId)).limit(1);
      if (existingOrder.length > 0) {
        if (normalCheckoutKey) throw Error('ORDER_REFERENCE_CONFLICT');
        console.warn(`[Orders] Duplicate request for order ${orderId} – completing only idempotent ledger steps`);
        if (parseFloat(existingOrder[0].creditUsed || "0") > 0) {
          await redeemPartnerCreditForOrder(orderId);
        }
        return isPeps4petsOrder ? existingP4pResponse(existingOrder[0]) : { success: true, orderId: orderId };
      }

      // Stock check, stock movement, order persistence, order items and customer link
      // form one transaction. A failure in this section cannot leave a partial P4P order.
      let customerId: number | null = null;
      let customerIntegrityTrigger: "order_customer_created" | "order_customer_changed" | null = null;
      let persistedConfirmationData: Awaited<ReturnType<typeof readPersistedOrderMessageData>>["emailData"] | undefined;
      const transactionResponse = await db.transaction(async (tx) => {
      const db = tx;
      if (normalCheckoutKey) {
        await lockCheckoutIntent(tx,normalCheckoutKey);
        const receipt = await readCheckoutReceipt(tx,normalCheckoutKey,normalFingerprint!);
        if (receipt) return receipt;
      }
      if(publicBundleEvidence){
        const definitions=await db.select().from(checkoutBundles).where(inArray(checkoutBundles.id,publicBundleEvidence.ids)).for('update');
        const members=await db.select().from(checkoutBundleItems).where(inArray(checkoutBundleItems.bundleId,publicBundleEvidence.ids)).for('share');
        if(bundlePricingSnapshot(definitions,members)!==publicBundleEvidence.snapshot)throw Error('SHOP_BUNDLE_GEAENDERT: Bitte das Bundle im Warenkorb erneut prüfen.');
      }
      if(leadCampaignPricing){
        await db.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtext('lead-shipping-policy'))`);
        const row=(await db.execute(sql`SELECT published,paused FROM lead_campaigns WHERE id=${leadCampaignPricing.config.id} FOR SHARE`)).rows[0];
        const settings=(await db.execute(sql`SELECT key,value FROM shop_settings WHERE key IN ('lead_shipping_policy','global_automatic_discount')`)).rows;
        const map=new Map(settings.map((r:any)=>[r.key,r.value]));const currentShipping=resolveLeadShippingSettings(map.get('lead_shipping_policy'),map.get('global_automatic_discount'));
        const currentConfig=row?.published?campaignSchema.parse(row.published):null;
        if(!currentConfig||row.paused||!campaignActive(currentConfig)||campaignHash(currentShipping.value)!==leadCampaignPricing.shipping.revision||campaignHash(currentConfig)!==campaignHash(leadCampaignPricing.config))throw Error('KAMPAGNENPREIS_GEAENDERT');
      }
      if(leadRules?.usesPerCustomer===1){
        const email=input.customer.email!.trim().toLowerCase();
        await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`lead-coupon:${normalizedPromotionCode}:${email}`}))`);
        const fresh=await db.execute(sql`SELECT id FROM promo_codes WHERE id=${resolvedPromoCodeRecord!.id} AND is_active=1 AND description=${resolvedPromoCode!.description!} AND percentage=${leadCampaignPricing!.config.percent.toFixed(2)} AND valid_until=${new Date(leadCampaignPricing!.config.end)} FOR SHARE`);
        if(!fresh.rows.length)throw Error('KAMPAGNENCODE_GEAENDERT');
        const used=await db.execute(sql`SELECT 1 FROM orders WHERE discount_code=${normalizedPromotionCode} AND lower(trim(email))=${email} AND status::text<>'storniert' LIMIT 1`);
        if(used.rows.length)throw Error('KAMPAGNENCODE_BEREITS_VERWENDET');
      }
      if (ctx.screenshotOrder?.mode === 'execute') await ctx.screenshotOrder.validateInTransaction(tx);
      if(ctx.jarvyOrder?.mode==='execute') {
        const actor=await db.execute(sql`SELECT id FROM users WHERE id=${ctx.user!.id} AND role='admin' FOR SHARE`);
        if(!actor.rows.length)throw new Error('JARVY_ACTOR_REVOKED');
        const receipt=await db.execute(sql`UPDATE jarvy_order_receipts SET order_id=${orderId},state='succeeded' WHERE id=${ctx.jarvyOrder.receiptId} AND state='executing' AND payload_hash=${ctx.jarvyOrder.expectedHash} AND order_id IS NULL RETURNING id`);
        if(!(receipt as any).rows?.length && !(Array.isArray(receipt)&&receipt.length))throw new Error('JARVY_ORDER_ALREADY_CLAIMED');
        await db.execute(sql`SELECT id FROM customers WHERE id=${input.existingCustomerId!} FOR UPDATE`);
        const fresh=await db.select().from(customers).where(eq(customers.id,input.existingCustomerId!)).limit(1);
        const c=fresh[0];
        if(!c||['firstName','lastName','email','phone','street','houseNumber','zip','city','country','company'].some(k=>String((c as any)[k]??'')!==String((input.customer as any)[k]??'')))throw new Error('JARVY_CUSTOMER_CHANGED');
      }

      let transactionCustomerDataChangeResolution = checkoutCustomerDataChangeResolution;

      // Contact-based only: neither name nor address can ever trigger this.
      // The error is intentionally neutral and mapped to customer-facing copy
      // in the shop; no reason or internal record is disclosed.
      await assertNoActiveCheckoutBlock(db, input.customer);

      // Repeat the public-checkout match while holding the affected customer
      // row. A token cannot be replayed for a changed record or used to update
      // a different customer after a concurrent profile edit.
      if (transactionCustomerDataChangeResolution?.kind === "matched") {
        await db.execute(sql`LOCK TABLE customers IN SHARE MODE`);
        await db.execute(sql`
          SELECT id FROM customers
          WHERE id = ${transactionCustomerDataChangeResolution.customer.id}
          FOR UPDATE
        `);
        const [currentCustomer] = await db.select().from(customers)
          .where(eq(customers.id, transactionCustomerDataChangeResolution.customer.id))
          .limit(1);
        const freshResolution = currentCustomer
          ? resolveCheckoutCustomerDataChange(await db.select().from(customers), {
            ...input.customer,
            dhlPostNumber: input.customer.dhlPostNumber || null,
          })
          : null;
        if (freshResolution?.kind !== "matched" || freshResolution.customer.id !== transactionCustomerDataChangeResolution.customer.id) {
          throw new Error(CUSTOMER_DATA_CHANGE_RECONFIRMATION_CODE);
        }
        transactionCustomerDataChangeResolution = freshResolution;
        await consumeCustomerDataChangeConfirmation(
          db,
          input.customerDataChangeConfirmationToken,
          freshResolution,
        );
      }

      // Das KWK-Guthaben wird innerhalb derselben Transaktion wie die Bestellung
      // geprüft und reserviert. So kann kein rabattierter Auftrag ohne Gegenbuchung
      // entstehen und die vom Browser gesendete Account-ID wird nicht vertraut.
      if (authoritativeKwkCredit > 0 && kwkCreditAccountId) {
        await assertKwkCreditAvailable(db,kwkCreditAccountId,authoritativeKwkCredit,true);
        // Re-run the exact shared auth query AFTER the owner lock: reset/logout
        // may have revoked the session since preflight. Never trust client IDs.
        const lockedAuth = input.kwkCreditToken
          ? await getAuthenticatedKwkFromToken(input.kwkCreditToken, createPartnerCreditTransactionQueryClient(query => tx.execute(query)))
          : null;
        if (!lockedAuth || lockedAuth.kwkId !== kwkCreditAccountId || lockedAuth.sessionVersion !== kwkSessionVersion) {
          throw new Error("KWK_GUTHABEN_SESSION_WIDERRUFEN");
        }
      }

      // KWK gilt ausschließlich für die erste Bestellung eines echten Neukunden.
      // Der Identitätsschlüssel serialisiert parallele Checkout-Versuche, damit nicht
      // zwei gleichzeitige Erstbestellungen denselben 10%-Rabatt erhalten können.
      if (kwkReferralAccount) {
        const normalizedEmail = (input.customer.email || "").trim().toLowerCase();
        const normalizedPhone = normalizeKwkPhone(input.customer.phone);
        // E-Mail und Telefon werden getrennt gesperrt. Ein Kunde kann sonst zwei
        // parallele Requests mit gleicher E-Mail, aber unterschiedlichen Telefonnummern
        // senden und beide könnten denselben Erstbestellungsrabatt erhalten.
        if (normalizedEmail) {
          await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`kwk-new-customer-email:${normalizedEmail}`}))`);
        }
        if (normalizedPhone) {
          await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`kwk-new-customer-phone:${normalizedPhone}`}))`);
        }

        await assertKwkNewCustomer(db,input.customer);
      }

            // ── Stock check: verify all peptide items are in stock before creating order ──
      if(ctx.jarvyOrder)await db.select({id:articles.id}).from(articles).where(inArray(articles.sku,input.items.map(i=>i.shopProductId!))).orderBy(articles.id).for('update');
      const allArticlesForCheck = await db.select().from(articles).where(eq(articles.isActive, 1));
      assertNewNasalSale(input.items, allArticlesForCheck);
      if (ctx.screenshotOrder) {
        // validateInTransaction locked every price/eligibility/component dependency
        // before this point. Validate the COMPLETE sum before any stock write.
        const plan = ctx.screenshotOrder.stockPlan;
        if (!plan?.length || new Set(plan.map(d => d.articleId)).size !== plan.length) throw Error('QUOTE_CHANGED');
        for (const d of plan) {
          const a = allArticlesForCheck.find(a => a.id === d.articleId);
          if (!a || a.sku !== d.sku || a.stock !== d.expectedStock) throw Error('QUOTE_CHANGED');
          if (!Number.isSafeInteger(d.quantity) || d.quantity <= 0 || a.stock < d.quantity) throw Error('STOCK_UNAVAILABLE');
        }
      }
      if (!isAuthenticatedWawiManualSale) {
        for (const item of input.items) {
          const family = allArticlesForCheck.filter(a => a.sku.toLowerCase() === item.shopProductId?.toLowerCase() || a.shopProductId?.toLowerCase() === item.shopProductId?.toLowerCase());
          const categories = family.flatMap(a => [a.category || '',...(Array.isArray(a.categories) ? a.categories : [])]);
          // Existing vial families are stock-led, regardless of the client type.
          if (categories.some(c => /^(peptide|peptide.*|vials)$/i.test(c.trim()))) item.type = 'peptide';
        }
      }
      const outOfStockItems: string[] = [];
      const ambiguousVariantItems: string[] = [];

      // Smart Substitution: prüfen ob Feature aktiv ist
      const substitutionActive = !ctx.jarvyOrder && !ctx.screenshotOrder && await isSubstitutionEnabled();

      // Helper: find articles matching a shop item by direct variant SKU or canonical
      // shop product ID plus dosage. Bundle items carry the selected variant SKU; it must
      // take precedence so stock and display metadata remain exact.
      const findMatchingArticles = (item: { name: string; dosage?: string; shopProductId?: string }, allArts: typeof allArticlesForCheck) => {
        if(ctx.jarvyOrder || ctx.screenshotOrder) {
          const exact=allArts.filter(a=>a.sku===item.shopProductId);
          if(exact.length!==1||exact[0].name!==item.name)throw new Error('JARVY_ARTICLE_CHANGED');
          return exact;
        }
        return findOrderVariantArticles(item, allArts);
      };
      // Reserve against a private snapshot so cart lines cannot reuse substitute stock.
      const availableForPlan = allArticlesForCheck.map(a => ({ ...a }));
      // Map: item-Index → SubstitutionResult (für späteren Bestandsabzug)
      const substitutionMap = new Map<number, import('./substitutionService.js').SubstitutionResult>();

      for (let itemIdx = 0; itemIdx < input.items.length; itemIdx++) {
        const item = input.items[itemIdx];
        if (ctx.screenshotOrder || item.type !== 'peptide') continue;
        const matchingArticles = findMatchingArticles(item, availableForPlan);
        if (!matchingArticles.length) {
          outOfStockItems.push(`${item.name} (${item.dosage || "unbekannte Stärke"})`);
          continue;
        }
        // Ein leerer Stärkenwert ist bei einer Variantenfamilie fachlich nicht
        // bestimmbar. Die Bestellung wird abgebrochen, statt Bestand über alle
        // Varianten zu aggregieren und eine unbrauchbare WaWi-Position zu speichern.
        if (!item.dosage?.trim() && matchingArticles.length > 1) {
          ambiguousVariantItems.push(item.name);
          continue;
        }
        if (matchingArticles.length > 0) {
          const totalStock = matchingArticles.reduce((sum, a) => sum + (a.stock ?? 0), 0);
          if (totalStock < item.quantity) {
            // Variante nicht auf Lager – Smart Substitution versuchen?
            // Smart Sub greift auch ohne shopProductId (manuelle Bestellungen).
            // Alte Bundle-Warenkörbe können noch die konkrete Varianten-SKU in
            // shopProductId führen; für die Substitution wird daraus gezielt
            // die kanonische Produktfamilie gewonnen.
            const effectiveShopProductId = resolveSubstitutionProductFamily(item.shopProductId, matchingArticles);
            if (substitutionActive && effectiveShopProductId && isSubstitutionEligible(matchingArticles[0]?.category)) {
              const dosageMg = extractDosageMg(item.dosage || item.name);
              if (dosageMg !== null) {
                const sub = resolveSubstitution(
                  effectiveShopProductId,
                  dosageMg,
                  item.quantity,
                  availableForPlan.map(a => ({
                    id: a.id,
                    name: a.name,
                    sku: a.sku,
                    stock: a.stock,
                    shopProductId: a.shopProductId,
                    category: a.category,
                    variants: a.variants,
                    isActive: a.isActive,
                  })),
                  matchingArticles[0],
                );
                if (sub.possible) {
                  substitutionMap.set(itemIdx, sub);
                  sub.components.forEach(c => { availableForPlan.find(a => a.id === c.articleId)!.stock -= c.quantity; });
                  console.log(`[Orders] Smart Substitution: ${sub.internalNote} (order ${orderId})`);
                } else {
                  outOfStockItems.push(`${item.name}${item.dosage ? ` (${item.dosage})` : ''} (Bestand: ${totalStock}, keine Substitution möglich)`);
                }
              } else {
                outOfStockItems.push(`${item.name}${item.dosage ? ` (${item.dosage})` : ''} (Bestand: ${totalStock})`);
              }
            } else {
              outOfStockItems.push(`${item.name}${item.dosage ? ` (${item.dosage})` : ''} (Bestand: ${totalStock})`);
            }
          } else {
            let remaining = item.quantity;
            for (const article of matchingArticles) {
              const quantity = Math.min(remaining, Math.max(0, article.stock ?? 0));
              article.stock -= quantity;
              remaining -= quantity;
            }
          }
        }
      }
      if (ambiguousVariantItems.length > 0) {
        throw new Error(`Bitte wähle für folgende Variantenprodukte eine Stärke: ${ambiguousVariantItems.join(', ')}`);
      }
      if (outOfStockItems.length > 0) {
        if (stockOverrideAuthorized) {
          const overrideReason = input.stockOverride!.reason.trim();
          (input as any)._stockOverrideNote = `MASTER-ADMIN BESTANDSOVERRIDE – Fehlbestand bei: ${outOfStockItems.join(", ")}. Begründung: ${overrideReason}. Bestellung bleibt offen bis zur Warenverfügbarkeit.`;
          console.warn(`[Orders] Master-Admin stock override for order ${orderId}:`, { outOfStockItems, admin: ctx.user?.username, reason: overrideReason });
        } else {
          const errMsg = `Folgende Artikel sind nicht mehr verfügbar: ${outOfStockItems.join(', ')}. Bitte entferne sie aus dem Warenkorb.`;
          if (!ctx.screenshotOrder) console.warn(`[Orders] Stock check failed for order ${orderId}:`, outOfStockItems);
          await saveFailedOrder(errMsg, orderId);
          throw new Error(errMsg);
        }
      }

      // DIY-Nasenspray-Set darf nur für die zentral freigegebenen Produkte bestellt werden.
      // Der Checkout kann die Bestands- oder Produktfreigabe nicht über Namen manipulieren.
      // Exact variant SKUs resolve through the eligible family; fixed complete
      // DIY inventory must not acquire a second component kit.
      const diyNasalItems = ctx.screenshotOrder ? [] : normalizePublicCheckoutPricingOptions(input.items, allArticlesForCheck).filter(item => item.isNasalDiySet === true);
      const diyBacArticle = diyNasalItems.length ? resolveNasalBacComponent(await db.select().from(articles)) : undefined;
      const paidDiyBacItems = diyBacArticle ? input.items.filter(i => !i.isFreeGift && [diyBacArticle.sku, diyBacArticle.shopProductId].some(ref => ref?.toLowerCase() === i.shopProductId?.toLowerCase())) : [];
      const diyBacDemand = [...diyNasalItems, ...paidDiyBacItems].reduce((sum, item) => sum + item.quantity, 0);

      // P4P receives an additional customer-facing reference only once the stock
      // check succeeded. It never replaces the canonical WaWi order ID.
      if (isPeps4petsOrder) {
        const p4pSequence = await db.execute(sql`SELECT nextval('peps4pets_order_reference_seq') AS reference_number`);
        const p4pRows = p4pSequence as any;
        const referenceNumber = p4pRows?.[0]?.reference_number ?? p4pRows?.rows?.[0]?.reference_number;
        if (referenceNumber === undefined || referenceNumber === null) {
          throw new Error("Die Peps4pets-Bestellreferenz konnte nicht erzeugt werden");
        }
        externalOrderReference = `P4P-${String(referenceNumber)}`;
      }

      // Lock only the actual inventory plan, consistently by article id, including
      // substitution and already catalogued BAC/DIY components. No whole-shop lock.
      const plannedIds=new Set<number>();
      input.items.forEach((item,index) => {
        if (ctx.screenshotOrder) return;
        if (item.type === 'peptide') {
          const sub=substitutionMap.get(index);
          if(sub?.possible)sub.components.forEach(c => plannedIds.add(c.articleId));
          else findMatchingArticles(item,allArticlesForCheck).forEach(a => plannedIds.add(a.id));
        }
        if(diyBacArticle) plannedIds.add(diyBacArticle.id);
      });
      const lockedInventory=plannedIds.size ? await db.select().from(articles).where(inArray(articles.id,[...plannedIds].sort((a,b)=>a-b))).orderBy(articles.id).for('update') : [];
      lockedInventory.forEach(fresh => {const a=allArticlesForCheck.find(a=>a.id===fresh.id);if(a)a.stock=fresh.stock;});
      // A concurrent catalogue edit cannot relabel the now-locked selected vial
      // as ready/prepared between the initial guard and the stock write.
      if (!ctx.screenshotOrder) assertNewNasalSale(input.items, await db.select().from(articles));
      if (diyBacArticle) {
        const fresh = resolveNasalBacComponent(await db.select().from(articles));
        if (fresh.id !== diyBacArticle.id) throw Error('COMPONENT_INVENTORY_UNAVAILABLE');
        if (fresh.stock < diyBacDemand && !stockOverrideAuthorized) throw Error('ORDER_STOCK_DEMAND_NOT_COVERED');
      }
      if (!ctx.screenshotOrder && !stockOverrideAuthorized) {
        const demand = new Map<number, number>();
        const addDemand = (id: number, quantity: number) => demand.set(id, (demand.get(id) ?? 0) + quantity);
        if (diyBacArticle) addDemand(diyBacArticle.id, diyBacDemand);
        for (let index = 0; index < input.items.length; index++) {
          const item = input.items[index];
          if (item.type !== 'peptide' || paidDiyBacItems.includes(item)) continue;
          const sub = substitutionMap.get(index);
          if (sub?.possible) {
            for (const component of sub.components) addDemand(component.articleId, component.quantity);
          } else {
            let remaining = item.quantity;
            for (const a of findMatchingArticles(item, allArticlesForCheck)) {
              const quantity = Math.min(remaining, Math.max(0, (a.stock ?? 0) - (demand.get(a.id) ?? 0)));
              if (quantity > 0) addDemand(a.id, quantity);
              remaining -= quantity;
            }
            if (remaining > 0) throw Error('ORDER_STOCK_DEMAND_NOT_COVERED');
          }
        }
        for (const [id, quantity] of demand) {
          const a = lockedInventory.find(a => a.id === id);
          if (!a || a.stock < quantity) throw Error('ORDER_STOCK_DEMAND_NOT_COVERED');
        }
      }
      // Dedicated screenshot aggregate: every physical row exactly once, all
      // billable forms/types and tracked native components, same stock journal.
      if (ctx.screenshotOrder) {
        for (const d of ctx.screenshotOrder.stockPlan) {
          await applyStockMovement(db, { articleId:d.articleId, sku:d.sku, expectedStock:d.expectedStock,
            change:-d.quantity, type:'verkauf', reason:`Screenshot-Bestandsabzug für Bestellung ${orderId}`, orderId, actor:'system' });
        }
      }
      const packedComponents = new Map<typeof input.items[number], Array<{articleId:number; units:number}>>();
      const packRows: Array<{item_id:number; article_id:number; units:number}> = [];
      // ── Stock deduction: reduce stock for all ordered peptide items ──
      // Bei Substitution: Bestand der Ersatz-Varianten abziehen, nicht der bestellten Variante
      for (let itemIdx = 0; itemIdx < input.items.length; itemIdx++) {
        const item = input.items[itemIdx];
        if (ctx.screenshotOrder || item.type !== 'peptide' || paidDiyBacItems.includes(item)) continue;

        const sub = substitutionMap.get(itemIdx);
        if (sub && sub.possible) {
          packedComponents.set(item, sub.components.map(c=>({articleId:c.articleId,units:c.quantity})));
          // Substitution: Bestand der Ersatz-Varianten abziehen
          for (const comp of sub.components) {
            const article = allArticlesForCheck.find(a => a.id === comp.articleId);
            if (!article) throw Error('ORDER_STOCK_COMPONENT_MISSING');
            const newStock = (article.stock ?? 0) - comp.quantity;
            await applyStockMovement(db,{articleId:article.id,sku:article.sku,expectedStock:article.stock??0,change:-comp.quantity,type:'verkauf',reason:`Smart Substitution für Bestellung ${orderId}: ${sub.internalNote}`,orderId,actor:'system'});

            article.stock=newStock;
          }
        } else {
          // Normal: Bestand der bestellten Variante abziehen
          const matchingArticles = findMatchingArticles(item, allArticlesForCheck);
          const components: Array<{articleId:number;units:number}> = [];
          let remainingToDeduct = item.quantity;
          for (const article of matchingArticles) {
            if (remainingToDeduct <= 0) break;
            const deduct = Math.min(remainingToDeduct, article.stock ?? 0);
            if (deduct > 0) {
              const newStock = (article.stock ?? 0) - deduct;
              await applyStockMovement(db,{articleId:article.id,sku:article.sku,expectedStock:article.stock??0,change:-deduct,type:'verkauf',reason:`Bestandsabzug für Bestellung ${orderId}`,orderId,actor:'system',...(ctx.jarvyOrder?{expectedPrice:item.price}:{})});
              article.stock=newStock;
              components.push({articleId:article.id,units:deduct});
              remainingToDeduct -= deduct;
              if (!ctx.screenshotOrder) console.log(`[Orders] Stock deducted: ${article.name} ${newStock+deduct} → ${newStock} (order ${orderId})`);
            }
          }
          if (remainingToDeduct === 0) packedComponents.set(item,components);
          if (remainingToDeduct > 0 && !stockOverrideAuthorized) throw Error('ORDER_STOCK_DEMAND_NOT_COVERED');
        }
      }
      // One summed BAC movement, including separately purchased BAC on DIY orders.
      // All other legacy accessory/free-gift stock policies remain untouched.
      if (diyBacArticle) {
        const fresh = resolveNasalBacComponent(await db.select().from(articles));
        const deduct = Math.min(diyBacDemand, fresh.stock);
        if (deduct > 0) await applyStockMovement(db, { articleId: fresh.id, sku: fresh.sku, expectedStock: fresh.stock,
          change: -deduct, type: 'verkauf', reason: `DIY-Nasenspray-Set/BAC für Bestellung ${orderId}`, orderId, actor: 'system' });
      }

      // ── Substitutions-Notiz in Bestellnotiz speichern (intern, für WaWi) ──
      const substitutionNotes = Array.from(substitutionMap.values())
        .filter(s => s.possible)
        .map(s => s.internalNote);
      if (substitutionNotes.length > 0) {
        // Wird später in internalNote der Bestellung gespeichert
        (input as any)._substitutionNotes = substitutionNotes.join(' | ');
      }

      // Insert order
      await db.insert(orders).values({
        orderId: orderId,
        storeKey: input.storeKey,
        externalOrderReference,
        checkoutIdempotencyKey: checkoutIdempotencyKey || null,
        firstName: input.customer.firstName,
        lastName: input.customer.lastName,
        // Leerer Wert statt einer künstlichen Platzhalteradresse, wenn keine E-Mail erfasst wurde.
        email: input.customer.email || "",
        phone: input.customer.phone,
        street: input.customer.street,
        houseNumber: input.customer.houseNumber,
        zip: (input.customer.zip ?? "").trim(), // trim() verhindert DHL-Fehler
        city: input.customer.city,
        country: input.customer.country,
        communicationLanguage,
        // Bei DHL-Abholorten: company NICHT mit Postnummer befüllen
        company: input.customer.deliveryType === "packstation" || input.customer.deliveryType === "postfiliale" ? null : (input.customer.company || null),
        deliveryType: input.customer.deliveryType || "home",
        dhlPostNumber: input.customer.dhlPostNumber || null,
        subtotal: input.subtotal.toFixed(2),
        discount: input.discount.toFixed(2),
        discountCode: input.discountCode,
        discountBreakdown,
        shipping: input.shipping.toFixed(2),
        shippingCountry: input.shippingCountry,
        total: input.total.toFixed(2),
        paymentMethod: input.paymentMethod,
        status: "offen",
        orderDate: new Date(input.date),
        partnerCode: partnerCode ? partnerCode.toUpperCase() : null,
        partnerSourceId,
        partnerCodeIdSnapshot,
        partnerNumber: partnerNumber || null,
        partnerDiscount: partnerDiscountAmount.toFixed(2),
        partnerCommission: partnerCommissionAmount.toFixed(2),
        partnerProgramSnapshot: partnerProgram?.key || null,
        partnerSettlementMethodSnapshot: partnerProgram?.settlementMethod || null,
        partnerCommissionPolicySnapshot: partnerProgram?.commissionPolicy || null,
        partnerCustomerDiscountPolicySnapshot: partnerProgram?.customerDiscountPolicy || null,
        partnerCommissionPercentSnapshot: partnerCommissionPercentSnapshot?.toFixed(2) || null,
        partnerCustomerDiscountPercentSnapshot: (selfOrderDiscountPercent ?? resolvedPublicPartnerCode?.customerDiscountPercent)?.toFixed(2) || null,
        partnerCommissionBaseSnapshot: partnerCommissionBaseSnapshot?.toFixed(2) || null,
        creditUsed: creditUsed.toFixed(2),
        kwkCreditUsed: (input.kwkCreditUsed || 0).toFixed(2),
        kwkCreditRequested: (input.kwkCreditUsed || 0).toFixed(2),
        kwkCreditOwnerId: authoritativeKwkCredit > 0 ? kwkCreditAccountId : null,
        qrCampaignId: qrAttribution?.campaignId ?? null,
        qrAttributionToken: qrAttribution?.attributionToken ?? null,
        qrCode: qrAttribution?.shortCode ?? null,
        qrCampaignName: qrAttribution?.campaignName ?? null,
        qrCampaignMedium: qrAttribution?.medium ?? null,
        qrCampaignLocation: qrAttribution?.locationPartner ?? null,
        // Substitutions-Notiz intern speichern (nur für WaWi sichtbar)
        internalNote: withStoreSourceMarker(input.storeKey, [
          input.internalNote,
          (input as any)._stockOverrideNote,
          (input as any)._substitutionNotes,
          (input as any)._coldShippingNote,
        ]),
      });

      // Consume the code in the same transaction as the order. The guarded
      // update makes a single-use Follow-up code race-safe and prevents the
      // previous browser-side post-order increment from double counting.
      if (resolvedPromoCodeRecord) {
        const consumed = await db.update(promoCodes)
          .set({
            currentUses: sql`${promoCodes.currentUses} + 1`,
            updatedAt: new Date(),
          })
          .where(and(
            eq(promoCodes.id, resolvedPromoCodeRecord.id),
            eq(promoCodes.isActive, 1),
            or(
              eq(promoCodes.maxUses, 0),
              sql`${promoCodes.currentUses} < ${promoCodes.maxUses}`,
            ),
          ))
          .returning({ id: promoCodes.id });
        if (consumed.length !== 1) {
          throw new Error("AKTIONSCODE_UNGUELTIG");
        }
      }

      if (authoritativeKwkCredit > 0 && kwkCreditAccountId) {
        await redeemCreditInTransaction(
          kwkCreditAccountId, orderId, authoritativeKwkCredit,
          createPartnerCreditTransactionQueryClient(query => tx.execute(query)),
        );
      }

      // Insert order items. If a client omitted the selected dosage, recover it first
      // from the submitted variant SKU, then (only as a legacy fallback) from canonical
      // product variants and an exact price. Bundle discounts make price-only recovery
      // ambiguous, whereas an inventory SKU remains deterministic.
      const resolveDisplayDosage = async (item: typeof input.items[number]): Promise<string | null> => {
        const supplied = item.dosage?.trim();
        if (supplied) return supplied;
        if (item.type !== 'peptide' || !item.shopProductId) return null;

        const [selectedArticle] = await db.select().from(articles)
          .where(and(eq(articles.isActive, 1), eq(articles.sku, item.shopProductId)))
          .limit(1);
        const selectedSkuDosage = selectedArticle ? extractDosageMg(selectedArticle.sku) : null;
        if (selectedSkuDosage !== null) return `${selectedSkuDosage} mg`;

        const [product] = await db.select().from(articles)
          .where(and(eq(articles.isActive, 1), eq(articles.shopProductId, item.shopProductId)))
          .limit(1);
        const variants = Array.isArray(product?.variants)
          ? product.variants as Array<{ dosage?: unknown; price?: unknown }>
          : [];
        const selected = variants.find((variant) => Number(variant.price) === Number(item.price));
        return typeof selected?.dosage === 'string' && selected.dosage.trim() ? selected.dosage.trim() : null;
      };

      for (const item of input.items) {
        const displayDosage = await resolveDisplayDosage(item);
        const water = !ctx.screenshotOrder && !packedComponents.has(item)
          ? paidWaterBinding(item, allArticlesForCheck) : undefined;
        const [packItem] = await db.insert(orderItems).values({
          orderId: orderId,
          name: item.name,
          dosage: displayDosage,
          variant: water && !isAuthenticatedWawiManualSale && item.variant === "Gratis im Bundle"
            ? water.volume : item.variant || null,
          type: item.type,
          price: item.price.toFixed(2),
          quantity: item.quantity,
          ...(ctx.screenshotOrder ? {articleId: item.isFreeGift ? null : allArticlesForCheck.find(a=>a.sku===item.shopProductId)?.id ?? null} : {}),
          // New-sale form flags never infer a ready spray from an accessory name.
          isNasalSpray: item.isNasalSpray === true,
          isNasalDiySet: item.isNasalDiySet === true,
          isPlugPlay: ctx.screenshotOrder ? item.isPlugPlay === true : item.isPlugPlay === true ||
            item.name.toLowerCase().includes('[plug&play') ||
            item.name.toLowerCase().includes('plug&play patrone'),
        }).returning({id:orderItems.id});
        if (water) packRows.push({item_id:packItem.id,article_id:water.articleId,units:water.units});
        for (const component of packedComponents.get(item) ?? []) {
          packRows.push({item_id:packItem.id,article_id:component.articleId,units:component.units});
        }
      }
      if (packRows.length) {
        // The pack manifest is additive. A failed sidecar write must not reject an otherwise valid checkout.
        try {
          await tx.transaction(async nested => {
            await nested.execute(sql`
              INSERT INTO pack_line_articles(item_id,article_id,units,source_hash)
              SELECT i.id,c.article_id,sum(c.units),${sql.raw(packSourceFingerprint)}
              FROM jsonb_to_recordset(${JSON.stringify(packRows)}::jsonb) AS c(item_id int,article_id int,units int)
              JOIN order_items i ON i.id=c.item_id GROUP BY i.id,c.article_id
            `);
          });
        } catch {
          console.warn("[Packing] Packpositionen müssen für Auftrag %s intern zugeordnet werden.",orderId);
        }
      }

      if (ctx.screenshotOrder) {
        // The plan already deducted tracked components. Persist transparent kit
        // lines only; legacy nasal loops are suppressed for this route.
        for (const line of ctx.screenshotOrder.componentLines) {
          await db.insert(orderItems).values({ orderId, name:line.name, dosage:null, variant:line.variant,
            type:'accessory', price:'0.00', quantity:line.quantity, articleId:line.articleId,
            isNasalDiySet:line.isNasalDiySet });
        }
      }

      // New nasal sales are unprepared DIY only. No legacy name/flag can insert
      // a ready spray's automatic 10 ml BAC line. Historical rows stay untouched.
      // ── DIY-Nasenspray-Set: enthaltene Komponenten als transparente Bestellpositionen ──
      // BAC Wasser 10 ml ist bestandsgeführt; die weiteren Komponenten sind sichtbar,
      // bis sie als eigene WaWi-Artikel mit SKU und Bestand angelegt werden.
      for (const item of diyNasalItems) {
        for (const component of NASAL_DIY_SET_COMPONENTS) {
          let componentArticle: typeof articles.$inferSelect | undefined;
          if (component.inventoryTracked) {
            componentArticle = resolveNasalBacComponent(await db.select().from(articles), component.articleShopProductId);
          }
          await db.insert(orderItems).values({
            orderId,
            name: component.name,
            dosage: null,
            variant: component.variant,
            type: "accessory",
            price: "0.00",
            quantity: item.quantity,
            articleId: componentArticle?.id ?? null,
            isNasalDiySet: true,
          });

          // Tracked BAC demand was already summed, validated and booked once above.
        }
      }

      // KWK-Zuordnung und Pending-Guthaben werden in derselben DB-Transaktion wie
      // Bestellung und Bestand geschrieben. Ein KWK-Fehler darf keinen rabattierten
      // Auftrag ohne Werberzuordnung hinterlassen.
      if (kwkReferralAccount) {
        const kwkId = kwkReferralAccount.id;
        const addressHash = hashAddress(input.customer.street, input.customer.zip, input.customer.city);
        const fraudFlags = { sameEmail: false, samePhone: false, sameAddress: false };
        const commissionBase = calculateKwkCommissionBase({
          subtotal: input.subtotal,
          totalDiscount: input.discount,
          partnerCreditUsed: 0,
          kwkCreditUsed: 0,
        });
        const commissionAmount = calculateKwkCommission(commissionBase);

        await db.execute(sql`
          INSERT INTO kwk_referrals
            (kwk_id, order_id, customer_email, customer_phone, customer_address_hash,
             discount_applied, commission_base, commission_amount, fraud_flags, status)
          VALUES
            (${kwkId}, ${orderId}, ${(input.customer.email || "").trim().toLowerCase()},
             ${input.customer.phone}, ${addressHash}, ${(input.kwkDiscount || 0).toFixed(2)},
             ${commissionBase.toFixed(2)}, ${commissionAmount.toFixed(2)},
             ${serializeKwkFraudFlags(fraudFlags)}, 'pending')
        `);

        if (commissionAmount > 0) {
          await db.execute(sql`
            INSERT INTO kwk_ledger (kwk_id, order_id, amount, type, status, note, created_by)
            VALUES (${kwkId}, ${orderId}, ${commissionAmount.toFixed(2)}, 'pending_credit', 'pending',
                    ${`Pending-Gutschrift für Bestellung ${orderId}`}, 'system')
          `);
          await db.execute(sql`
            UPDATE kwk_accounts
            SET credit_pending = (
                  SELECT COALESCE(SUM(amount), 0) FROM kwk_ledger
                  WHERE kwk_id=${kwkId} AND type='pending_credit' AND status='pending'
                ),
                updated_at=NOW()
            WHERE id=${kwkId}
          `);
        }
        console.log(`[KWK] Atomare Neukundenempfehlung ${orderId} → KWK-${kwkId}, pending ${commissionAmount.toFixed(2)}€`);
      }

      // ── Auto-create or link customer ──
      // Shop orders use the preflighted public resolution only. This forbids
      // a name/address match, conflicts and ambiguous contacts from silently
      // changing or attaching an unrelated existing customer.
      const customerEmail = (input.customer.email || "").toLowerCase().trim();
      const customerPhone = input.customer.phone.trim();
      const fullName = `${input.customer.firstName} ${input.customer.lastName}`.trim();
      let existingCustomer: any = null;

      if (isAuthenticatedWawiManualSale && input.existingCustomerId) {
        const [found] = await db.select().from(customers).where(eq(customers.id, input.existingCustomerId));
        if (!found) throw new Error("Kunde nicht gefunden");
        if (found) {
          existingCustomer = found;
          if (!ctx.screenshotOrder) console.log(`[Customers] Using manually matched customer ID=${input.existingCustomerId} (${found.name})`);
        }
      } else if (transactionCustomerDataChangeResolution?.kind === "matched") {
        existingCustomer = transactionCustomerDataChangeResolution.customer;
      }

      if (!existingCustomer && isAuthenticatedWawiManualSale) {
        // Manual WaWi orders retain their established unique-contact fallback.
        // It uses the same strict resolver, but never turns a name or address
        // into a customer identity.
        const manualResolution = resolveCheckoutCustomerDataChange(
          await db.select().from(customers),
          { ...input.customer, dhlPostNumber: input.customer.dhlPostNumber || null },
        );
        if (manualResolution.kind === "matched") existingCustomer = manualResolution.customer;
      }

      if (existingCustomer) {
        customerId = existingCustomer.id;
        const confirmedPublicChange = transactionCustomerDataChangeResolution?.kind === "matched"
          && transactionCustomerDataChangeResolution.customer.id === existingCustomer.id
          && transactionCustomerDataChangeResolution.requiresConfirmation
          ? transactionCustomerDataChangeResolution
          : null;
        if (confirmedPublicChange) {
          // A guest confirmation proves only consent to this order snapshot.
          // Knowledge of an email/phone is never profile-write authorization.
          await persistConfirmedCustomerDataChange(db, {
            customerId: existingCustomer.id,
            orderId,
            matchedBy: confirmedPublicChange.matchedBy,
            previousSnapshot: confirmedPublicChange.previousSnapshot,
            submittedSnapshot: confirmedPublicChange.submittedSnapshot,
            changedFields: confirmedPublicChange.changedFields,
          });
          console.log(`[CustomerDataChange] Confirmed order snapshot recorded in order ${orderId}; profile unchanged`);
        } else if (isAuthenticatedWawiManualSale && !ctx.jarvyOrder && !ctx.screenshotOrder) {
          // The established authenticated WaWi workflow remains unchanged. The
          // public shop path above is deliberately the only changed behavior.
          const addressBoundOptionalFields = resolveAddressBoundOptionalFields(existingCustomer, input.customer);
          const manuallyChanged = getChangedCustomerDataFields(
            toCustomerDataSnapshot(existingCustomer),
            toCustomerDataSnapshot({ ...input.customer, ...addressBoundOptionalFields }),
          ).length > 0;
          await db.update(customers).set({
            name: fullName,
            firstName: input.customer.firstName,
            lastName: input.customer.lastName,
            phone: customerPhone || existingCustomer.phone,
            email: customerEmail || existingCustomer.email,
            company: input.customer.deliveryType === "packstation" || input.customer.deliveryType === "postfiliale"
              ? null : (addressBoundOptionalFields.company || null),
            street: input.customer.street,
            houseNumber: input.customer.houseNumber,
            zip: (input.customer.zip ?? "").trim(),
            city: input.customer.city,
            country: input.customer.country,
            dhlPostNumber: addressBoundOptionalFields.dhlPostNumber || null,
            communicationLanguage,
            updatedAt: new Date(),
          }).where(eq(customers.id, existingCustomer.id));
          customerIntegrityTrigger = manuallyChanged ? "order_customer_changed" : null;
        } else {
          // Guest language/address preferences belong to the new order only.
          // Even a no-change checkout cannot alter an existing profile.
        }
        if (!ctx.screenshotOrder) console.log(`[Customers] Linked order ${orderId} to existing customer #${existingCustomer.customerNumber} (${fullName})`);
      } else {
          // Generate next customer number (starting at 1210)
          const nextNum = await nextCustomerNumber(db);

          // Determine acquisition source
          const acquiredBy = partnerSourceId ? "partner" as const : "shop" as const;
          // Attribution was already resolved server-side from the exact public
          // code or authenticated partner number. Never re-resolve against the
          // legacy comma-separated mirror here.
          const acquiredByPartnerId = partnerSourceId;

          const [newCustomer] = await db.insert(customers).values({
            customerNumber: String(nextNum),
            name: fullName,
            firstName: input.customer.firstName,
            lastName: input.customer.lastName,
            phone: customerPhone || null,
            email: customerEmail || null,
            // Bei Packstation: company NICHT mit Postnummer befüllen
            company: input.customer.deliveryType === "packstation" ? null : (input.customer.company || null),
            street: input.customer.street,
            houseNumber: input.customer.houseNumber,
            zip: (input.customer.zip ?? "").trim(),
            city: input.customer.city,
            country: input.customer.country,
            dhlPostNumber: input.customer.dhlPostNumber || null,
            communicationLanguage,
            source: "shop",
            acquiredBy,
            acquiredByPartnerId,
            totalOrders: 1,
            totalSpent: input.total.toFixed(2),
            firstOrderDate: new Date(),
            lastOrderDate: new Date(),
          }).returning();

          customerId = newCustomer.id;
          customerIntegrityTrigger = "order_customer_created";
          if (!ctx.screenshotOrder) console.log(`[Customers] Created new customer #${nextNum} (${fullName}) for order ${orderId}`);
      }

      // Link order to customer
      if (customerId) {
        await db.update(orders).set({ customerId }).where(eq(orders.orderId, orderId));
      }
      if (resolvedRppReferralCode) {
        if (!customerId) throw new Error("RPP_KUNDENZUORDNUNG_FEHLT");
        await bindRppReferralInTransaction(db, {
          customerId,
          orderId,
          referral: resolvedRppReferralCode,
          welcomeDiscountApplied: authoritativeRppDiscount > 0,
        });
      }

      // NOTE: Communication log is written AFTER successful email send (see below)
      // Do NOT log here to avoid false-positive idempotency check

      // Final locked entitlement/balance check and redemption share the order,
      // stock and customer transaction. Any rejection rolls all of them back.
      if (creditUsed > 0) {
        await redeemPartnerCreditInTransaction(
          orderId,
          createPartnerCreditTransactionQueryClient(query => tx.execute(query)),
        );
      }

      if(leadCampaignPricing&&!isAuthenticatedWawiManualSale){
        await tx.execute(sql`INSERT INTO lead_campaign_order_notices(order_id,campaign_id,notice) VALUES(${orderId},${leadCampaignPricing.config.id},${campaignDispatchNotice(leadCampaignPricing.config.dispatch)}) ON CONFLICT(order_id) DO NOTHING`);
      }
      // Materialize final written rows inside the original transaction, after all writes.
      const persistedMessage = await readPersistedOrderMessageData(tx, orderId);
      persistedConfirmationData = persistedMessage.emailData;
      const response = {
        ...(ctx.screenshotOrder ? {screenshotOrder: true, screenshotActorId:ctx.user!.id, screenshotDraftId:ctx.screenshotOrder.mode==='execute'?ctx.screenshotOrder.draftId:null, orderSnapshot: {...persistedMessage.orderSnapshot, customer: persistedMessage.emailData.customer, customerId, paymentMethod:input.paymentMethod}} : {}),
        ...(!ctx.screenshotOrder ? {orderSnapshot: persistedMessage.orderSnapshot} : {}),
        success:true,orderId,paymentInstructions:null,externalOrderReference:externalOrderReference || undefined,
        subtotal:input.subtotal,discount:input.discount,kwkDiscount:input.kwkDiscount || 0,
        kwkCreditUsed:input.kwkCreditUsed || 0,shipping:input.shipping,total:input.total,
      };
      if (normalCheckoutKey) await persistCheckoutReceipt(tx,normalCheckoutKey,normalFingerprint!,response);
      await queueOrderTask(tx,orderId,'customer_metrics');
      if (customerIntegrityTrigger && !ctx.screenshotOrder) await queueOrderTask(tx,orderId,'customer_duplicate_review');
      await queueOrderTask(tx,orderId,'payment_instructions');
      if (shouldSendConfirmation) await queueOrderTask(tx,orderId,'order_confirmation');
      if (ctx.screenshotOrder && addressWarningNeedsConfirmation) await queueOrderTask(tx,orderId,'screenshot_address_evidence');
      return response;
      });
      // Another concurrent attempt committed the receipt: no second communication.
      if (transactionResponse.orderId !== orderId) return transactionResponse;
      // Screenshot checks must complete before any write, including the standalone
      // address evidence service. Recording evidence is post-commit and never email.
      if (ctx.screenshotOrder && addressWarningNeedsConfirmation) {
        await runOrderTask(db,orderId,'screenshot_address_evidence',async () => {
          await persistAddressValidation({input:input.customer,result:addressValidation,context:'manual_order',orderId,customerId,overrideConfirmed:true,confirmedBy:ctx.user?.username || 'admin'});
        });
      }
      await runOrderTask(db,orderId,'customer_metrics',async () => {
        if (customerId) await refreshCustomerOrderMetrics(customerId);
      });
      await runOrderTask(db,orderId,'customer_duplicate_review',async () => {
        if (customerId && customerIntegrityTrigger) await queueCustomerDuplicateReview(customerId,customerIntegrityTrigger,'order.create');
      });

      // Nach Kundenverknüpfung wird der bereits gesicherte Nachweis zusätzlich der
      // Kundenakte zugeordnet, ohne seinen Inhalt oder seine Bestätigung zu verändern.
      if (customerId && addressWarningNeedsConfirmation) {
        try {
          const pool = await getPool();
          await pool?.query("UPDATE address_validation_records SET customer_id = $1 WHERE order_id = $2 AND customer_id IS NULL", [customerId, orderId]);
        } catch (error) {
          console.error(`[AddressValidation] Kundenverknüpfung für Nachweis ${orderId} konnte nicht ergänzt werden:`, error);
        }
      }

      // Only the durable claim holder invokes the normal automatic shop confirmation.
      if (shouldSendConfirmation) await runOrderTask(db,orderId,'order_confirmation',async () => {
        if (!persistedConfirmationData) throw Error('ORDER_CONFIRMATION_SNAPSHOT_MISSING');
        const accepted = await sendOrderConfirmationEmail(persistedConfirmationData);
        if (!accepted) throw Error('ORDER_CONFIRMATION_NOT_ACCEPTED');
      },true);

      // Admin-Benachrichtigung deaktiviert:
      // Pakko erhält bereits eine BCC-Kopie der Bestellbestätigung (mit IBAN/Zahlungsinfos).
      // Eine zusätzliche interne Mail wäre redundant und führt zu 4 Mails pro Bestellung.
      // sendAdminOrderNotification wurde hier entfernt.

      // Bank transfer is always returned after a successful order, including
      // optional direct/card payments. It is the reliable fallback if a payment
      // link or card transaction cannot be processed.
      const paymentInstructions = await runOrderTask(db,orderId,'payment_instructions',getReleasedBankTransferInstructions);
      return { ...transactionResponse, paymentInstructions };
      } finally {
        if (p4pLockClient) {
          try {
            await p4pLockClient.query("SELECT pg_advisory_unlock(hashtext($1))", [`peps4pets-checkout:${checkoutIdempotencyKey}`]);
          } finally {
            p4pLockClient.release();
          }
        }
      }
    }),

  // ADMIN: List all orders with items
  list: scopedOperationsReadProcedure
    .input(z.object({
      status: z.enum(["alle", "offen", "bezahlt", "gepackt", "versendet", "zugestellt", "abgeholt", "storniert"]).optional(),
      search: z.string().optional(),
    }).optional())
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      // Build WHERE conditions directly in DB – avoids loading all rows into JS
      const conditions: any[] = [];
      if (input?.status && input.status !== "alle") {
        conditions.push(eq(orders.status, input.status as any));
      }
      if (input?.search) {
        const s = `%${input.search.toLowerCase()}%`;
        conditions.push(
          sql`(LOWER(${orders.orderId}) LIKE ${s} OR LOWER(${orders.externalOrderReference}) LIKE ${s} OR LOWER(${orders.firstName}) LIKE ${s} OR LOWER(${orders.lastName}) LIKE ${s} OR LOWER(${orders.email}) LIKE ${s})`
        );
      }

      const filteredOrders = await readOrderListRows(db, conditions);

      // Get items for all returned orders in a single query
      const orderIds = filteredOrders.map(o => o.orderId);
      let items: any[] = [];
      if (orderIds.length > 0) {
        items = await db.select().from(orderItems).where(
          inArray(orderItems.orderId, orderIds)
        );
      }
      const personalPromoAssignments = await getPersonalPromoAssignmentsForOrderIds(orderIds);
      const communicationPhones = await getEffectiveCommunicationPhonesForOrders(
        filteredOrders.map((order) => ({ orderId: order.orderId, phone: order.phone })),
      );
      const dhlLabelLifecycle = await getDhlLabelLifecycleForOrders(filteredOrders
        .filter((order) => order.trackingCarrier === "DHL" || order.trackingCarrier === "DHL_PENDING")
        .map((order) => order.orderId));

      // Combine. Die Datenbankabfrage schließt große Labeldaten vollständig aus.
      // Für vorhandene DHL-Labels wird nur eine kurze, geschützte Abrufroute geliefert.
      const integrityIssues = await getOrderIntegrityIssues(db, orderIds);
      const partialProgress = await partialShipmentProgress(db, orderIds);
      const result = filteredOrders.map(o => ({
        ...o,
        integrityIssues: integrityIssues.get(o.orderId) ?? [],
        partialShipmentProgress: partialProgress.get(o.orderId),
        dhlLabelLifecycle: dhlLabelLifecycle.get(o.orderId) ?? null,
        // Labels werden ausschließlich über eine kurze, geschützte Abrufroute
        // geliefert. Das gilt für DHL-PDFs und extern hochgeladene Labels gleich.
        shippingLabelUrl: o.hasShippingLabel
          ? `/api/shipping/label/${encodeURIComponent(o.orderId)}`
          : null,
        subtotal: parseFloat(o.subtotal),
        discount: parseFloat(o.discount),
        discountBreakdown: o.discountBreakdown || [],
        shipping: parseFloat(o.shipping),
        total: parseFloat(o.total),
        partnerDiscount: parseFloat(o.partnerDiscount ?? "0"),
        partnerCommission: parseFloat(o.partnerCommission ?? "0"),
        creditUsed: parseFloat(o.creditUsed ?? "0"),
        kwkCreditUsed: parseFloat(o.kwkCreditUsed ?? "0"),
        kwkCreditRequested: parseFloat(o.kwkCreditRequested ?? "0"),
        effectiveCommunicationPhone: communicationPhones.get(o.orderId)?.effectivePhone || o.phone,
        communicationPhoneSource: communicationPhones.get(o.orderId)?.source || "order_snapshot",
        communicationPhoneLatestEventId: communicationPhones.get(o.orderId)?.latestEventId ?? null,
        personalPromoCodes: personalPromoAssignments.get(o.orderId) ?? [],
        items: items
          .filter(i => i.orderId === o.orderId)
          .map(i => ({
            ...i,
            price: parseFloat(i.price),
          })),
      }));

      return result;
    }),

  // ADMIN: Get single order with items
  get: scopedOperationsReadProcedure
    .input(z.object({ orderId: z.string() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      const { order, items } = await readOrderDetailRows(db, input.orderId);
      const personalPromoAssignments = await getPersonalPromoAssignmentsForOrderIds([order.orderId]);
      const communicationPhone = await getEffectiveCommunicationPhone(order.orderId);
      const dhlLabelLifecycle = await getDhlLabelLifecycleForOrders(
        order.trackingCarrier === "DHL" || order.trackingCarrier === "DHL_PENDING" ? [order.orderId] : [],
      );

      return {
        ...order,
        integrityIssues: (await getOrderIntegrityIssues(db, [order.orderId])).get(order.orderId) ?? [],
        dhlLabelLifecycle: dhlLabelLifecycle.get(order.orderId) ?? null,
        subtotal: parseFloat(order.subtotal),
        discount: parseFloat(order.discount),
        discountBreakdown: order.discountBreakdown || [],
        shipping: parseFloat(order.shipping),
        total: parseFloat(order.total),
        partnerDiscount: parseFloat(order.partnerDiscount ?? "0"),
        partnerCommission: parseFloat(order.partnerCommission ?? "0"),
        creditUsed: parseFloat(order.creditUsed ?? "0"),
        kwkCreditUsed: parseFloat(order.kwkCreditUsed ?? "0"),
        kwkCreditRequested: parseFloat(order.kwkCreditRequested ?? "0"),
        effectiveCommunicationPhone: communicationPhone.effectivePhone,
        communicationPhoneSource: communicationPhone.source,
        communicationPhoneLatestEventId: communicationPhone.latestEventId,
        personalPromoCodes: personalPromoAssignments.get(order.orderId) ?? [],
        items: items.map(i => ({ ...i, price: parseFloat(i.price) })),
      };
    }),

  // Recipient-only, explicit admin correction. Preview never changes customer or order.
  customerAddressCorrectionPreview: adminProcedure
    .use(({ ctx, next }) => { ctx.res.setHeader('Cache-Control', 'private, no-store'); ctx.res.setHeader('Pragma', 'no-cache'); return next(); })
    .input(z.object({ orderId: z.string().trim().min(1).max(50) }).strict())
    .query(({ input, ctx }) => previewCustomerOrderRecipient(input.orderId, ctx.user)),
  applyCustomerAddressCorrection: adminProcedure
    .use(({ ctx, next }) => { ctx.res.setHeader('Cache-Control', 'private, no-store'); ctx.res.setHeader('Pragma', 'no-cache'); return next(); })
    .input(z.object({ orderId: z.string().trim().min(1).max(50), previewToken: z.string().min(80).max(16384) }).strict())
    .mutation(({ input, ctx }) => applyCustomerOrderRecipientCorrection(input.orderId, input.previewToken, ctx.user)),

  checkoutStatus: publicProcedure.input(z.object({
    checkoutIdempotencyKey:z.string().regex(/^[a-f0-9]{64}$/),
    payloadFingerprint:z.string().regex(/^[a-f0-9]{64}$/),
  })).query(async ({input}) => {
    const db=await getDb(); if(!db) throw Error('Database not available');
    const [receipt]=resultRows(await db.execute(sql`SELECT order_id FROM priority_checkout_receipts WHERE intent_key=${input.checkoutIdempotencyKey} AND payload_fingerprint=${input.payloadFingerprint}`));
    return receipt ? {state:'committed' as const,orderId:receipt.order_id} : {state:'not_found' as const};
  }),
  cancel: scopedOrderCleanupProcedure.input(z.object({orderId:z.string(),restock:z.boolean(),reason:z.string().trim().min(5).max(500)}))
    .mutation(async ({input,ctx}) => {
      const db=await getDb(); if(!db) throw Error('Database not available');
      return db.transaction(async tx => {
        const order=await lockOrder(tx,input.orderId);
        await assertNoPartialShipment(tx, input.orderId);
        const units=input.restock ? await returnOrderStock(tx,order,input.reason,ctx.user?.username || 'Admin') : 0;
        if (input.restock) await releaseBookedOrderBatches(tx,input.orderId);
        await tx.update(orders).set({status:'storniert',cancelledAt:order.cancelledAt || new Date(),updatedAt:new Date()}).where(eq(orders.orderId,input.orderId));
        const finances=await reverseOrderFinancesInTransaction(tx,input.orderId);
        await recordOrderAction(tx,input.orderId,input.restock ? 'cancel_restock' : 'cancel_no_restock',input.reason,ctx.user?.username || 'Admin',units);
        return {success:true,restoredStock:units,financialRepairRequired:finances.repairRequired};
      });
    }),

  // ADMIN: Update order status
  updateStatus: adminProcedure
    .input(updateStatusSchema)
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      let financialRepairRequired = await db.transaction(tx => transitionOrderStatusInTransaction(tx, {...input,actor:ctx.user?.username || 'Admin'}));
      if (isFinanciallyPaidStatus(input.status)) {
        financialRepairRequired = await runOrderStatusFinancialTask(db, input.orderId, input.status);
      }
      // Send shipping notification email when status changes to "versendet"
      let emailResult: { sent: boolean; error?: string } = { sent: false };
      if (input.status === "versendet" && input.sendShippingEmail !== false) {
        try {
          const [order] = await db.select().from(orders).where(eq(orders.orderId, input.orderId)).limit(1);
          if (order) {
            emailResult = await sendShippingNotificationEmail({
              orderId: input.orderId,
              communicationLanguage: normalizeCommunicationLanguage(order.communicationLanguage),
              orderDiscountSnapshot: snapshotFromPersistedOrder(order),
              customerEmail: order.email,
              customerName: order.firstName,
              trackingNumber: input.trackingNumber,
              trackingCarrier: input.trackingCarrier,
            });
          }
        } catch (err: any) {
          emailResult = { sent: false, error: err?.message || "Unbekannter Fehler" };
          console.warn("[Orders] Failed to send shipping notification:", err);
        }
      }

      return {
        success: true,
        financialRepairRequired,
        emailSent: emailResult.sent,
        emailError: emailResult.error,
      };
    }),

  // Narrow operations access, no generic status/communication privilege. Same
  // canonical guards are rechecked under writer/order locks by the mutation.
  manualPaidReopenPreview: adminProcedure
    .input(z.object({orderId:z.string().trim().min(1).max(32)}).strict())
    .query(({input}) => withReadOnlyDatabase(async () => {
      const db=await getDb();if(!db)throw Error('Database not available');
      return manualPaidReopenPreview(db,input.orderId);
    })),
  reopenManualPaid: adminProcedure
    .input(z.object({orderId:z.string().trim().min(1).max(32),reason:z.string().trim().min(5).max(500)}).strict())
    .mutation(async ({input,ctx}) => {
      const db=await getDb();if(!db)throw Error('Database not available');
      await db.transaction(tx=>transitionOrderStatusInTransaction(tx,{orderId:input.orderId,status:'offen',actor:ctx.user?.username || 'Admin',reopenReason:input.reason,correctionOnly:true}));
      return {success:true,orderId:input.orderId,status:'offen' as const,emailSent:false,paymentOrRefundInitiated:false};
    }),
  // Narrow open-to-paid assertion. Preview never writes; mutation rechecks status
  // under the canonical order lock and never opens generic updateStatus.
  markPaidManuallyPreview: adminProcedure
    .input(z.object({orderId:z.string().trim().min(1).max(32)}).strict())
    .query(({input}) => withReadOnlyDatabase(async () => {
      const db=await getDb();if(!db)throw Error('Database not available');
      return markPaidManuallyPreview(db,input.orderId);
    })),
  markPaidManually: adminProcedure
    .input(z.object({
      orderId:z.string().trim().min(1).max(32),
      reason:z.string().trim().min(5).max(500),
      requestId:z.string().uuid().transform(value => value.toLowerCase()),
    }).strict())
    .mutation(async ({input,ctx}) => {
      const db=await getDb();if(!db)throw Error('Database not available');
      return markPaidManually(db,{orderId:input.orderId,reason:input.reason,requestId:input.requestId,actor:ctx.user?.username || 'Admin'});
    }),

  // ADMIN: Get order statistics
  stats: adminProcedure.query(async () => {
    const db = await getDb();
    if (!db) throw new Error("Database not available");

    const allOrders = await db.select().from(orders);

    const commercialOrders = allOrders.filter(isCommercialOrder);
    const stats = {
      total: commercialOrders.length,
      offen: commercialOrders.filter(o => o.status === "offen").length,
      bezahlt: commercialOrders.filter(o => o.status === "bezahlt").length,
      gepackt: commercialOrders.filter(o => o.status === "gepackt").length,
      versendet: commercialOrders.filter(o => o.status === "versendet").length,
      zugestellt: commercialOrders.filter(o => o.status === "zugestellt").length,
      storniert: allOrders.filter(o => o.status === "storniert").length,
      umsatzBezahlt: commercialOrders
        .filter(isCompletedCommercialOrder)
        .reduce((sum, o) => sum + parseFloat(o.total), 0),
      umsatzOffen: commercialOrders
        .filter(o => o.status === "offen")
        .reduce((sum, o) => sum + parseFloat(o.total), 0),
    };

    return stats;
  }),

  // ADMIN: Bunq payment matching (intelligent)
  matchBunqPayments: adminProcedure.mutation(async () => {
    const db = await getDb();
    if (!db) throw new Error("Database not available");

    // Get today's date range (start of day to now)
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // Get ALL recent orders (not just open ones):
    // - Open orders (need matching)
    // - Today's paid orders (for display)
    // - Orders without bunq match (bunqPaymentId is null)
    const allOrders = await db.select().from(orders).orderBy(desc(orders.orderDate));
    
    // Filter: open orders + today's bezahlt orders + any order without bunq match
    const relevantOrders = allOrders.filter(o => {
      const isOpen = o.status === "offen";
      const isTodayPaid = o.status === "bezahlt" && o.orderDate && new Date(o.orderDate) >= today;
      const isUnmatched = !o.bunqPaymentId && ["offen", "bezahlt"].includes(o.status);
      return isOpen || isTodayPaid || isUnmatched;
    });

    if (relevantOrders.length === 0) {
      return { 
        matched: 0, 
        results: [],
        totalPaymentsChecked: 0,
        message: "Keine relevanten Bestellungen vorhanden." 
      };
    }

    // Get incoming payments from Bunq
    const payments = await getIncomingPayments(200);

    let autoMatchedCount = 0;
    const results: Array<{
      orderId: string;
      customerName: string;
      orderTotal: number;
      orderStatus: string;
      orderDate: string;
      matchType: string;
      confidence: string;
      amountMatch: boolean;
      nameMatch: boolean;
      orderNumberMatch: boolean;
      paymentId: number | null;
      paymentAmount: string | null;
      paymentSender: string | null;
      paymentDescription: string | null;
      paymentDate: string | null;
      autoMatched: boolean;
      alreadyPaid: boolean;
    }> = [];

    // Track which payments have been used for matching
    const usedPaymentIds = new Set<number>();

    for (const order of relevantOrders) {
      const alreadyPaid = order.status === "bezahlt";
      const alreadyBunqMatched = !!order.bunqPaymentId;

      // Run intelligent matching
        const match = intelligentMatch(
          {
            orderId: order.orderId,
            externalOrderReference: order.externalOrderReference,
            firstName: order.firstName,
          lastName: order.lastName,
          total: order.total,
        },
        // Exclude already-used payments
        payments.filter(p => !usedPaymentIds.has(p.id))
      );

      let autoMatched = false;

      // Auto-match only for open orders with high confidence + amount match
      if (
        order.status === "offen" &&
        match.confidence === "high" &&
        match.amountMatch &&
        match.matchedPayment &&
        !usedPaymentIds.has(match.matchedPayment.id)
      ) {
        // Auto-mark as paid
        await db.update(orders).set({
          status: "bezahlt",
          paidAt: new Date(),
          bunqPaymentId: String(match.matchedPayment.id),
          bunqMatchedAt: new Date(),
        }).where(eq(orders.orderId, order.orderId));

        const creditResult = await bookPaidPartnerCommission(order.orderId);
        console.log(`[Partners] Prüfung Zahlung und Versand ${order.orderId}: ${creditResult.reason} (${creditResult.amount.toFixed(2)} €)`);
        await releaseKwkCreditForPaidOrder(order.orderId);

        usedPaymentIds.add(match.matchedPayment.id);
        autoMatchedCount++;
        autoMatched = true;
      }

      // If already bunq-matched, find the original payment for display
      let displayPayment = match.matchedPayment;
      if (alreadyBunqMatched && order.bunqPaymentId) {
        const existingPayment = payments.find(p => String(p.id) === order.bunqPaymentId);
        if (existingPayment) displayPayment = existingPayment;
      }

      results.push({
        orderId: order.orderId,
        customerName: `${order.firstName} ${order.lastName}`,
        orderTotal: parseFloat(order.total),
        orderStatus: autoMatched ? "bezahlt" : order.status,
        orderDate: order.orderDate ? new Date(order.orderDate).toISOString() : "",
        matchType: alreadyBunqMatched ? "alreadyMatched" : match.matchType,
        confidence: alreadyBunqMatched ? "high" : match.confidence,
        amountMatch: match.amountMatch,
        nameMatch: match.nameMatch,
        orderNumberMatch: match.orderNumberMatch,
        paymentId: displayPayment?.id || null,
        paymentAmount: displayPayment?.amount.value || null,
        paymentSender: displayPayment?.counterpartyAlias.name || null,
        paymentDescription: displayPayment?.description || null,
        paymentDate: displayPayment?.created || null,
        autoMatched,
        alreadyPaid: alreadyPaid || alreadyBunqMatched,
      });
    }

    // Collect unmatched payments (not used by any order, not already assigned)
    const allAssignedPaymentIds = new Set<number>();
    // Add IDs from auto-matched
    for (const id of usedPaymentIds) allAssignedPaymentIds.add(id);
    // Add IDs from already-matched orders in DB
    for (const o of allOrders) {
      if (o.bunqPaymentId) allAssignedPaymentIds.add(parseInt(o.bunqPaymentId));
    }
    // Add IDs from results that have a payment match
    for (const r of results) {
      if (r.paymentId) allAssignedPaymentIds.add(r.paymentId);
    }

    // Recent unmatched payments (last 7 days, not assigned to any order)
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    const unmatchedPayments = payments
      .filter(p => {
        if (allAssignedPaymentIds.has(p.id)) return false;
        const pDate = new Date(p.created);
        return pDate >= sevenDaysAgo;
      })
      .map(p => ({
        id: p.id,
        amount: p.amount.value,
        currency: p.amount.currency,
        sender: p.counterpartyAlias.name || "Unbekannt",
        description: p.description || "",
        date: p.created,
        iban: (p.counterpartyAlias as any).iban || "",
      }));

    return {
      matched: autoMatchedCount,
      results,
      unmatchedPayments,
      totalPaymentsChecked: payments.length,
      message: autoMatchedCount > 0
        ? `${autoMatchedCount} Bestellung(en) automatisch als bezahlt markiert!`
        : "Keine automatischen Matches gefunden. Prüfe die Details unten.",
    };
  }),

  // ADMIN: Manually assign a Bunq payment to an order
  assignBunqPayment: adminProcedure
    .input(z.object({
      orderId: z.string(),
      paymentId: z.number(),
      paymentAmount: z.string(),
      markAsPaid: z.boolean().default(true),
    }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      const [order] = await db.select().from(orders).where(eq(orders.orderId, input.orderId)).limit(1);
      if (!order) throw new Error("Bestellung nicht gefunden");

      const updateData: Record<string, any> = {
        bunqPaymentId: String(input.paymentId),
        bunqMatchedAt: new Date(),
      };

      if (input.markAsPaid && order.status === "offen") {
        updateData.status = "bezahlt";
        updateData.paidAt = new Date();
      }

      await db.update(orders).set(updateData).where(eq(orders.orderId, input.orderId));

      if (input.markAsPaid && order.status === "offen") {
        const creditResult = await bookPaidPartnerCommission(input.orderId);
        console.log(`[Partners] Prüfung Zahlung und Versand ${input.orderId}: ${creditResult.reason} (${creditResult.amount.toFixed(2)} €)`);
        await releaseKwkCreditForPaidOrder(input.orderId);
      }

      console.log(`[Bunq] Manual assignment: Payment ${input.paymentId} (${input.paymentAmount} EUR) -> Order ${input.orderId}`);

      return { success: true, markedAsPaid: input.markAsPaid && order.status === "offen" };
    }),

  // ADMIN: Get recent Bunq payments (for manual review)
  bunqPayments: adminProcedure
    .input(z.object({ count: z.number().optional() }).optional())
    .query(async ({ input }) => {
      const payments = await getIncomingPayments(input?.count || 50);
      return payments;
    }),

  // ADMIN: Migrate payment_method enum to add new values
  migratePaymentEnum: adminProcedure
    .mutation(async () => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      const newValues = ["SEPA", "Bar", "Kreditkarte", "PayPal", "Crypto", "Guthaben", "Sonstige"];
      const results: string[] = [];

      for (const val of newValues) {
        try {
          await db.execute(`ALTER TYPE payment_method ADD VALUE IF NOT EXISTS '${val}'`);
          results.push(`Added: ${val}`);
        } catch (err: any) {
          results.push(`Skipped ${val}: ${err.message}`);
        }
      }

      return { success: true, results };
    }),

  // Both deletion paths preserve audit and are atomic; financial/shipping links require review.
  cleanupPreview: scopedOperationsReadProcedure.input(z.object({orderId:z.string()})).query(async ({input}) => {
    const db=await getDb(); if(!db) throw Error('Database not available');
    return orderCleanupPreview(db,input.orderId);
  }),
  deleteNoRestock: scopedOrderCleanupProcedure.input(z.object({orderId:z.string(),expectedTotal:z.number().finite().nonnegative().optional(),expectedVersion:z.string().datetime().optional()})).mutation(async ({input,ctx}) => {
    const db=await getDb(); if(!db) throw Error('Database not available');
    try { return await deleteOrderAtomically(db,input.orderId,false,ctx.user?.username || 'Admin',input); } catch(error) { orderCleanupError(error); }
  }),
  delete: scopedOrderCleanupProcedure.input(z.object({orderId:z.string(),expectedTotal:z.number().finite().nonnegative().optional(),expectedVersion:z.string().datetime().optional()})).mutation(async ({input,ctx}) => {
    const db=await getDb(); if(!db) throw Error('Database not available');
    try { return await deleteOrderAtomically(db,input.orderId,true,ctx.user?.username || 'Admin',input); } catch(error) { orderCleanupError(error); }
  }),

  // ADMIN: Add internal note
  addNote: adminProcedure
    .input(z.object({
      orderId: z.string(),
      note: z.string(),
    }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      await db.update(orders).set({
        internalNote: input.note,
      }).where(eq(orders.orderId, input.orderId));

      return { success: true };
    }),

  // ADMIN: Update order (edit items, discount, shipping, total)
  update: scopedOrderEditProcedure
    .input(z.object({
      orderId: z.string(),
      adminAmendment: z.boolean().optional(),
      items: z.array(z.object({
        id: z.number().int().positive().optional(),
        name: z.string(),
        dosage: z.string().optional(),
        variant: z.string().optional(),
        price: z.number().finite().nonnegative(),
        quantity: z.number().int().positive(),
        type: z.string(),
        articleId: z.number().int().positive().nullable().optional().transform(value => value ?? undefined),
        packAsCartridge: z.boolean().optional(),
      })),
      subtotal: z.number().finite().nonnegative(),
      discount: z.number().finite().nonnegative(),
      discountCode: z.string().nullable().optional(),
      discountBreakdown: z.array(discountBreakdownEntrySchema).max(30).optional(),
      shipping: z.number().finite().nonnegative(),
      total: z.number().finite().nonnegative(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");
      try { return await updateOrderAtomically(db,input,ctx.user.username || 'Admin', input.adminAmendment === true && ctx.user.role === 'admin'); }
      catch (error) { orderEditError(error); }
    }),

  // Send packing notification to customer (WhatsApp link + Email)
  sendPackingNotification: adminProcedure
    .input(z.object({
      orderId: z.string(),
      sendEmail: z.boolean().default(true),
    }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      // Bestellung laden
      const [order] = await db.select().from(orders).where(eq(orders.orderId, input.orderId)).limit(1);
      if (!order) throw new Error("Bestellung nicht gefunden");

      const customerName = `${order.firstName} ${order.lastName}`.trim();
      const results: { channel: string; success: boolean; error?: string }[] = [];

      // E-Mail senden
      if (input.sendEmail && order.email) {
        const emailResult = await sendPackingNotificationEmail({
          orderId: order.orderId,
          communicationLanguage: normalizeCommunicationLanguage(order.communicationLanguage),
          orderDiscountSnapshot: snapshotFromPersistedOrder(order),
          customerEmail: order.email,
          customerName,
        });
        results.push({ channel: "email", success: emailResult.sent, error: emailResult.error });

        // The shared CRM service already stores the complete message, its sender
        // identity and the Resend status. Do not create a second summary record here.
      } else if (input.sendEmail && !order.email) {
        results.push({ channel: "email", success: false, error: "Keine E-Mail-Adresse hinterlegt" });
      }

      // WhatsApp-Nachricht generieren (Vorschau für Frontend)
      const communicationPhone = await getEffectiveCommunicationPhone(order.orderId);
      const phone = communicationPhone.effectivePhone || "";
      const waMessage = buildPackingWhatsAppMessage({
        customerName,
        orderId: order.orderId,
        communicationLanguage: order.communicationLanguage,
        orderDiscountSnapshot: snapshotFromPersistedOrder(order),
      });

      console.log(`[Orders] Packing notification for ${order.orderId}: email=${input.sendEmail}, phone=${phone}`);
      return {
        success: true,
        results,
        whatsappPhone: phone,
        communicationPhoneSource: communicationPhone.source,
        whatsappMessage: waMessage,
        orderDiscountSnapshot: snapshotFromPersistedOrder(order),
        customerName,
        orderId: order.orderId,
      };
    }),

  // ADMIN: A WhatsApp contact correction belongs to exactly one order. The
  // historical customer/order snapshots, invoices, delivery data and DHL data
  // are deliberately never updated here.
  getCommunicationPhone: adminProcedure
    .input(z.object({ orderId: z.string().trim().min(1).max(32) }))
    .query(async ({ input }) => getEffectiveCommunicationPhone(input.orderId)),

  setCommunicationPhoneOverride: adminProcedure
    .input(z.object({
      orderId: z.string().trim().min(1).max(32),
      phone: z.string().trim().min(1).max(80),
      reason: z.string().trim().min(5).max(500),
      requestId: z.string().uuid(),
      expectedLatestEventId: z.number().int().positive().nullable(),
    }))
    .mutation(async ({ input, ctx }) => setOrderCommunicationPhoneOverride({
      ...input,
      actor: ctx.user?.name || ctx.user?.username || `Admin ${ctx.user?.id || ""}`.trim(),
    })),

  clearCommunicationPhoneOverride: adminProcedure
    .input(z.object({
      orderId: z.string().trim().min(1).max(32),
      reason: z.string().trim().min(5).max(500),
      requestId: z.string().uuid(),
      expectedLatestEventId: z.number().int().positive().nullable(),
    }))
    .mutation(async ({ input, ctx }) => clearOrderCommunicationPhoneOverride({
      ...input,
      actor: ctx.user?.name || ctx.user?.username || `Admin ${ctx.user?.id || ""}`.trim(),
    })),

  // Reassign order to a different customer (admin only)
  reassignCustomer: adminProcedure
    .input(z.object({
      orderId: z.string(),
      newCustomerId: z.number().int().positive(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");
      return reassignOrderCustomer(db, input, ctx.user.id);
    }),
});
