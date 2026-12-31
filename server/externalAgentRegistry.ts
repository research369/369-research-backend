import { zodToJsonSchema } from "zod-to-json-schema";
import type { AppRouter } from "./routers.js";

export const EXTERNAL_AGENT_SCOPES = [
  "catalog.read", "catalog.write", "catalog.publish", "inventory.read", "inventory.write",
  "customers.read", "customers.write", "orders.read", "orders.write", "campaigns.read", "campaigns.write",
  "communications.read", "communications.write", "communications.send",
] as const;
export type ExternalAgentScope = typeof EXTERNAL_AGENT_SCOPES[number];
export type ExternalAgentProcedureType = "query" | "mutation";
type Caller = ReturnType<AppRouter["createCaller"]>;
export interface ExternalAgentOperation {
  readonly procedure: string;
  readonly type: ExternalAgentProcedureType;
  readonly scopes: readonly ExternalAgentScope[];
  readonly allowedAgentIds?: readonly string[];
  readonly inputDescription: string;
  readonly inputSchema: Record<string, unknown>;
  validateInput(input: unknown): Promise<void>;
  invoke(caller: Caller, input: unknown): Promise<unknown>;
}
export type ExternalAgentRegistry = ReadonlyMap<string, ExternalAgentOperation>;
interface Definition {
  procedure: string;
  type: ExternalAgentProcedureType;
  scopes: readonly ExternalAgentScope[];
  allowedAgentIds?: readonly string[];
  inputDescription: string;
  invoke(caller: Caller, input: any): Promise<unknown>;
}
const op = (procedure: string, type: ExternalAgentProcedureType, scopes: readonly ExternalAgentScope[], inputDescription: string, invoke: Definition["invoke"], allowedAgentIds?: readonly string[]): Definition =>
  ({ procedure, type, scopes, inputDescription, invoke, ...(allowedAgentIds ? { allowedAgentIds } : {}) });

// Dedicated capability for the operator-provisioned 2026-12-04 migration key.
// Keep the bulk migration endpoints unavailable to other agents even if they
// hold the general catalog.write and inventory.write scopes.
const SKU_MIGRATION_AGENT_IDS = ["c3de5af0-8240-48d7-8377-67b8b0625cc8"] as const;
// The operator's dedicated Agent API key may import already printed product QR URLs.
// Keep this independent from marketing QR campaigns and unavailable to other agents.
const PRODUCT_QR_IMPORT_AGENT_IDS = ["c3de5af0-8240-48d7-8377-67b8b0625cc8"] as const;
async function previewSkuBarcodeBulk(caller: Caller, input: unknown): Promise<unknown> {
  try {
    return await caller.internalBarcode.previewSkuBarcodeBulk(input as any);
  } catch (error) {
    // tRPC caller errors can cross a dynamically imported router boundary where
    // instanceof identity is not stable. Read only the public code/message shape.
    const failure = error as { code?: unknown; message?: unknown } | null;
    if (failure?.code === "CONFLICT" && typeof failure.message === "string") {
      const gate = /SKU_BULK_GATE:([A-Za-z0-9_.:, -]+)/.exec(failure.message)?.[1];
      if (gate) return { previewBlocked: true, gate };
      const transactionAbort = /SKU_BULK_TRANSACTION_ABORTED:SCHEMA_LOCK_TIMEOUT_OR_DATABASE_ERROR(?::([A-Z0-9]{5}))?/.exec(failure.message);
      if (transactionAbort)
        return { previewBlocked: true, gate: `TRANSACTION_ABORTED_SCHEMA_LOCK_TIMEOUT_OR_DATABASE_ERROR:${transactionAbort[1] ?? "UNKNOWN"}` };
      return { previewBlocked: true, gate: "CONFLICT_UNCLASSIFIED" };
    }
    throw error;
  }
}

// Every selector is literal, reviewed and independent of user input. Never enumerate
// a router prefix to grant access: new application procedures stay inaccessible.
const DEFINITIONS: readonly Definition[] = [
  op("productAdmin.getFaqSnapshot", "query", ["catalog.read"], "shopProductId, articleId. Read-only native family FAQs/hash; supports existing legacy schema.", (c,i)=>c.productAdmin.getFaqSnapshot(i)),
  op("productAdmin.appendFaqs", "mutation", ["catalog.write"], "shopProductId, articleId, requestKey UUID, expectedFaqHash, 1..6 DE FAQs. Append-only, exact existing family, question-deduplicated and transactionally audited; no publication, price, stock or existing FAQ edits.", (c,i)=>c.productAdmin.appendFaqs(i)),
  op("productAdmin.getVariantReleaseSnapshot", "query", ["catalog.read"], "shopProductId; optional masterArticleId. Returns exact release snapshot/hash.", (c,i)=>c.productAdmin.getVariantReleaseSnapshot(i)),
  op("productAdmin.releaseVariant", "mutation", ["catalog.write","catalog.publish","inventory.write"], "shopProductId, masterArticleId, requestKey UUID, expectedSnapshotHash, selected variant (articleId, composition, price, targetStock, images); optional content. Atomic release.", (c,i)=>c.productAdmin.releaseVariant(i)),
  op("productAdmin.createDraft", "mutation", ["catalog.write"], "Existing strict draft contract: requestKey, shopProductId, composition variants, editorial/SEO/Merchant/FAQs. Hidden, zero-stock draft only.", (c,i)=>c.productAdmin.createDraft(i)),
  op("productAdmin.getDraft", "query", ["catalog.read"], "shopProductId.", (c,i)=>c.productAdmin.getDraft(i)),
  op("productAdmin.finalizeDraft", "mutation", ["catalog.write","catalog.publish","inventory.write"], "shopProductId, masterArticleId, requestKey UUID, expectedSnapshotHash, exactly one variants entry {sku,price,stock}. Atomic publication/price/stock.", (c,i)=>c.productAdmin.finalizeDraft(i)),
  op("productAdmin.createFamily", "mutation", ["catalog.write","inventory.write"], "Strict family contract: requestKey, shopProductId, metadata, variants {label,sku,price,stock,imageUrl}, SEO, Merchant, FAQs, optional translations/useCaseSlugs.", (c,i)=>c.productAdmin.createFamily(i)),
  op("productAdmin.getFamily", "query", ["catalog.read"], "shopProductId.", (c,i)=>c.productAdmin.getFamily(i)),
  op("productAdmin.publishFamily", "mutation", ["catalog.publish"], "shopProductId, masterArticleId, requestKey UUID. Existing validation remains mandatory.", (c,i)=>c.productAdmin.publishFamily(i)),
  op("productAdmin.createSingleBlend", "mutation", ["catalog.write","inventory.write"], "Existing strict SOMATIDE single-blend contract including exact composition and initial stock.", (c,i)=>c.productAdmin.createSingleBlend(i)),
  op("productAdmin.publishSingleBlend", "mutation", ["catalog.publish"], "shopProductId SOMATIDE contract, masterArticleId, requestKey UUID.", (c,i)=>c.productAdmin.publishSingleBlend(i)),
  op("productAdmin.preview", "query", ["catalog.read"], "shopProductId. Product, SEO, Merchant and translations.", (c,i)=>c.productAdmin.preview(i)),
  op("productAdmin.updateBasicInfo", "mutation", ["catalog.write"], "shopProductId; optional name, description, shortDescription, badge, casNumber, molecularWeight, purity, notes.", (c,i)=>c.productAdmin.updateBasicInfo(i)),
  op("productAdmin.updatePricing", "mutation", ["catalog.write"], "shopProductId; optional sellingPrice, salePrice, salePriceLabel (nullable string, max100), saleActive. Existing finalized-draft pricing guard applies.", (c,i)=>c.productAdmin.updatePricing(i)),
  op("productAdmin.updateSeo", "mutation", ["catalog.write"], "shopProductId; optional lang, slug, seoTitle, seoDescription, seoKeywords, canonical, ogImage, schemaJson.", (c,i)=>c.productAdmin.updateSeo(i)),
  op("productAdmin.updateMerchant", "mutation", ["catalog.write"], "shopProductId; optional lang, merchantTitle, merchantDescription, availability, condition, imageLink, gtin, mpn, brand.", (c,i)=>c.productAdmin.updateMerchant(i)),
  op("productAdmin.updateTranslation", "mutation", ["catalog.write"], "shopProductId, lang; optional name, description, shortDescription.", (c,i)=>c.productAdmin.updateTranslation(i)),
  op("productAdmin.updateImages", "mutation", ["catalog.write"], "shopProductId; optional mockupImageUrl, labelImageUrl, labReportImageUrl, galleryImages. Stores URLs; not an arbitrary URL-fetch proxy.", (c,i)=>c.productAdmin.updateImages(i)),
  op("productAdmin.toggleShopVisible", "mutation", ["catalog.publish"], "shopProductId, visible boolean. Existing draft publication guard applies.", (c,i)=>c.productAdmin.toggleShopVisible(i)),
  op("productAdmin.getAuditLog", "query", ["catalog.read"], "shopProductId; optional articleId and limit (1..200).", (c,i)=>c.productAdmin.getAuditLog(i)),
  op("productAdmin.listProducts", "query", ["catalog.read"], "{shopOnly:boolean}; defaults inside existing Zod contract.", (c,i)=>c.productAdmin.listProducts(i)),
  op("productAdmin.validateProduct", "query", ["catalog.read"], "shopProductId. Existing RUO/product validation.", (c,i)=>c.productAdmin.validateProduct(i)),
  op("article.list", "query", ["catalog.read"], "Optional search, sortBy, sortDir, onlyLowStock, onlyActive.", (c,i)=>c.article.list(i)),
  op("article.get", "query", ["catalog.read"], "id number.", (c,i)=>c.article.get(i)),
  op("internalBarcode.previewSkuBarcodeBulk", "mutation", ["catalog.write","inventory.write"], "Approved Mapping V4.1, exactly 99 rows; read-only server snapshot preview. Returns only allowlisted sanitized gate codes on known conflicts. Migration-agent key only.", previewSkuBarcodeBulk, SKU_MIGRATION_AGENT_IDS),
  op("internalBarcode.assignSkuBarcodeBulk", "mutation", ["catalog.write","inventory.write"], "Approved Mapping V4.1, exactly 99 rows, requestKey UUID, expectedSnapshotHash; atomic SKU/barcode/reference migration. Migration-agent key only.", (c,i)=>c.internalBarcode.assignSkuBarcodeBulk(i), SKU_MIGRATION_AGENT_IDS),
  op("internalBarcode.skuBarcodeBulkStatus", "query", ["catalog.write","inventory.write"], "requestKey UUID; read-only status for the migration receipt. Migration-agent key only.", (c,i)=>c.internalBarcode.skuBarcodeBulkStatus(i), SKU_MIGRATION_AGENT_IDS),
  op("internalBarcode.rollbackSkuBarcodeBulk", "mutation", ["catalog.write","inventory.write"], "requestKey UUID; exact inverse of a recorded Mapping V4.1 migration. Migration-agent key only.", (c,i)=>c.internalBarcode.rollbackSkuBarcodeBulk(i), SKU_MIGRATION_AGENT_IDS),
  op("productQr.importTokens", "mutation", ["catalog.write"], "Import existing /i/<token> product QR URLs with article IDs and serial codes. Atomic per request; only the operator-provisioned QR import key.", (c,i)=>c.productQr.importTokens(i), PRODUCT_QR_IMPORT_AGENT_IDS),
  op("productQr.createLot", "mutation", ["catalog.write", "inventory.write"], "Create or reuse an article lot without booking stock; use a stable registrationId when supplier lot is unknown.", (c,i)=>c.productQr.createLot(i), PRODUCT_QR_IMPORT_AGENT_IDS),
  op("productQr.generateTokens", "mutation", ["catalog.write", "inventory.write"], "Create or reuse exactly one QR for a specific article and lot; no stock movement.", (c,i)=>c.productQr.generateTokens(i), PRODUCT_QR_IMPORT_AGENT_IDS),
  op("productQr.batches", "query", ["inventory.read"], "List existing lots for an article.", (c,i)=>c.productQr.batches(i), PRODUCT_QR_IMPORT_AGENT_IDS),
  op("productQr.tokens", "query", ["catalog.read"], "List registered QR tokens for an article.", (c,i)=>c.productQr.tokens(i), PRODUCT_QR_IMPORT_AGENT_IDS),
  op("productQr.qrAsset", "query", ["catalog.read"], "Get a registered QR image and compact lot URL.", (c,i)=>c.productQr.qrAsset(i), PRODUCT_QR_IMPORT_AGENT_IDS),
  op("productQr.inspectLabel", "query", ["catalog.read"], "Resolve an existing label to its exact article and lot.", (c,i)=>c.productQr.inspectLabel(i), PRODUCT_QR_IMPORT_AGENT_IDS),
  op("productQr.agentBatchMeasurement", "query", ["catalog.read", "inventory.read"], "Read the measurement for an exact article and batch.", (c,i)=>c.productQr.agentBatchMeasurement(i), PRODUCT_QR_IMPORT_AGENT_IDS),
  op("productQr.agentSaveBatchMeasurement", "mutation", ["catalog.write", "inventory.write"], "Save a measured mean for an exact article and batch, only if the expected prior value matches. No stock or other fields are changed.", (c,i)=>c.productQr.agentSaveBatchMeasurement(i), PRODUCT_QR_IMPORT_AGENT_IDS),
  op("article.create", "mutation", ["catalog.write","inventory.write"], "sku, name; optional article fields and initial stock. Prefer productAdmin draft/family contracts for products.", (c,i)=>c.article.create(i)),
  op("article.update", "mutation", ["catalog.write","catalog.publish","inventory.write"], "id and optional existing article fields. Additional scopes protect variant visibility/inventory identity edits. Stock is NOT changed here; use adjustStock. Existing finalized-draft guard applies.", (c,i)=>c.article.update(i)),
  op("article.clone", "mutation", ["catalog.write"], "id. Existing clone with zero initial stock.", (c,i)=>c.article.clone(i)),
  op("article.adjustStock", "mutation", ["inventory.write"], "id, change integer, type wareneingang|verkauf|korrektur|retoure; optional reason, expectedStock. Atomic stock movement and audit.", (c,i)=>c.article.adjustStock(i)),
  op("article.history", "query", ["inventory.read"], "Optional articleId, limit.", (c,i)=>c.article.history(i)),
  op("article.dashboardStats", "query", ["inventory.read"], "No input.", (c)=>c.article.dashboardStats()),
  op("article.salesStats", "query", ["inventory.read"], "Optional existing statistics filters.", (c,i)=>c.article.salesStats(i)),
  op("article.updateDescription", "mutation", ["catalog.write"], "Existing id/description contract.", (c,i)=>c.article.updateDescription(i)),
  op("article.toggleShopVisible", "mutation", ["catalog.publish"], "id, visible boolean. Existing publication guards apply.", (c,i)=>c.article.toggleShopVisible(i)),
  op("article.checkAvailability", "query", ["inventory.read"], "shopProductIds string array.", (c,i)=>c.article.checkAvailability(i)),
  op("customer.list", "query", ["customers.read"], "Optional search, tags, sorting and pagination in existing customer list contract.", (c,i)=>c.customer.list(i)),
  op("customer.summary", "query", ["customers.read"], "No input.", (c)=>c.customer.summary()),
  op("customer.get", "query", ["customers.read"], "id number.", (c,i)=>c.customer.get(i)),
  op("customer.search", "query", ["customers.read"], "Optional phone/email. POST transport keeps contact details out of URLs.", (c,i)=>c.customer.search(i)),
  op("customer.create", "mutation", ["customers.write"], "name; optional firstName,lastName,phone,email,company,street,houseNumber,zip,city,country,tags,source,notes,dhlPostNumber,communicationLanguage,addressValidationOverride.", (c,i)=>c.customer.create(i)),
  op("customer.update", "mutation", ["customers.write"], "id and optional existing customer fields; address validation and eligible-order shipping synchronization remain canonical.", (c,i)=>c.customer.update(i)),
  op("customer.getTags", "query", ["customers.read"], "No input.", (c)=>c.customer.getTags()),
  op("customer.getCommunications", "query", ["communications.read"], "customerId.", (c,i)=>c.customer.getCommunications(i)),
  op("customer.addCommunication", "mutation", ["communications.write"], "customerId,type email|note|whatsapp|phone; optional subject,body,htmlBody,orderId,status. Archive/log only, not sending.", (c,i)=>c.customer.addCommunication(i)),
  op("customer.listTemplates", "query", ["communications.read"], "No input; existing CRM templates.", (c)=>c.customer.listTemplates()),
  op("customer.createTemplate", "mutation", ["communications.write"], "Existing CRM template creation fields.", (c,i)=>c.customer.createTemplate(i)),
  op("customer.updateTemplate", "mutation", ["communications.write"], "Existing CRM template update fields including id.", (c,i)=>c.customer.updateTemplate(i)),
  op("customer.listCampaigns", "query", ["campaigns.read"], "No input.", (c)=>c.customer.listCampaigns()),
  op("customerDossier.tagDefinitions", "query", ["customers.read"], "Optional activeOnly.", (c,i)=>c.customerDossier.tagDefinitions(i)),
  op("customerDossier.saveTagDefinition", "mutation", ["customers.write"], "tagKey,label; optional id,color,description,sortOrder,isActive.", (c,i)=>c.customerDossier.saveTagDefinition(i)),
  op("customerDossier.setCustomerTags", "mutation", ["customers.write"], "customerId,tags array (max 30).", (c,i)=>c.customerDossier.setCustomerTags(i)),
  op("customerDossier.overview", "query", ["customers.read"], "customerId.", (c,i)=>c.customerDossier.overview(i)),
  op("customerDossier.createCase", "mutation", ["customers.write"], "customerId,category,title,details; optional orderId,severity,occurredAt.", (c,i)=>c.customerDossier.createCase(i)),
  op("customerDossier.resolveCase", "mutation", ["customers.write"], "Existing case resolution contract (case id/status/resolution note).", (c,i)=>c.customerDossier.resolveCase(i)),
  op("customerDossier.casesForOrders", "query", ["customers.read"], "orderIds array (max 100).", (c,i)=>c.customerDossier.casesForOrders(i)),
  op("order.list", "query", ["orders.read"], "Optional search,status,sorting/pagination in existing order list contract.", (c,i)=>c.order.list(i)),
  op("order.get", "query", ["orders.read"], "orderId.", (c,i)=>c.order.get(i)),
  op("order.stats", "query", ["orders.read"], "No input.", (c)=>c.order.stats()),
  op("order.manualPaidReopenPreview", "query", ["orders.read"], "orderId. Database-enforced read-only manual payment correction diagnostics/guards; no Wise API/install, no communication.", (c,i)=>c.order.manualPaidReopenPreview(i)),
  op("order.reopenManualPaid", "mutation", ["orders.write"], "orderId, reason (5..500 chars). Only canonical safe manual-paid-to-open correction, atomic audit/KWK compensation/old Wise review; no payment/assignment/send.", (c,i)=>c.order.reopenManualPaid(i)),
  op("order.markPaidManuallyPreview", "query", ["orders.read"], "orderId. Database-enforced read-only offen-to-bezahlt eligibility; no payment matching, Wise/Bunq assignment or communication.", (c,i)=>c.order.markPaidManuallyPreview(i)),
  op("order.markPaidManually", "mutation", ["orders.write"], "orderId, reason (5..500 chars), requestId UUID. Only canonical offen-to-bezahlt assertion via transitionOrderStatusInTransaction; no generic status, cancellation, payment matching or send.", (c,i)=>c.order.markPaidManually(i)),
  op("order.addNote", "mutation", ["orders.write"], "orderId,note.", (c,i)=>c.order.addNote(i)),
  op("order.update", "mutation", ["orders.write"], "orderId,items,subtotal,discount,shipping,total; optional discountCode/discountBreakdown. Existing updateOrderAtomically pricing, inventory, status and audit checks.", (c,i)=>c.order.update({ ...i, adminAmendment: false })),
  op("order.getCommunicationPhone", "query", ["communications.read"], "orderId.", (c,i)=>c.order.getCommunicationPhone(i)),
  op("order.setCommunicationPhoneOverride", "mutation", ["communications.write"], "orderId,phone,reason,requestId UUID,expectedLatestEventId. Own canonical idempotency remains required.", (c,i)=>c.order.setCommunicationPhoneOverride(i)),
  op("order.clearCommunicationPhoneOverride", "mutation", ["communications.write"], "orderId,reason,requestId UUID,expectedLatestEventId.", (c,i)=>c.order.clearCommunicationPhoneOverride(i)),
  op("screenshotOrder.catalog", "query", ["catalog.read"], "Optional query,strength,form vial|plug_play|nasal|other. Canonical SKU/form catalog.", (c,i)=>c.screenshotOrder.catalog(i)),
  op("screenshotOrder.customers", "mutation", ["customers.read"], "At least one phone,email,name. Read-only business lookup, but actual tRPC type is mutation: outer requestId required.", (c,i)=>c.screenshotOrder.customers(i)),
  op("screenshotOrder.quote", "mutation", ["orders.write"], "draftId UUID,customer full address + deliveryType,items [{sku,quantity,form?}],discount {mode:none|code|percent|amount,...},customerConfirmed:true; optional existingCustomerId+existingCustomerReviewed,coldShippingRequested,freeBaseShippingRequested,internalNote,addressWarningConfirmed.", (c,i)=>c.screenshotOrder.quote(i)),
  op("screenshotOrder.execute", "mutation", ["orders.write"], "quoteToken,confirmed:true. ONLY canonical signed quote execution; no client-priced generic order.create.", (c,i)=>c.screenshotOrder.execute(i)),
  op("screenshotOrder.status", "query", ["orders.read"], "draftId UUID; actor-bound canonical status.", (c,i)=>c.screenshotOrder.status(i)),
  op("screenshotOrder.result", "query", ["orders.read"], "draftId UUID; actor-bound canonical result.", (c,i)=>c.screenshotOrder.result(i)),
  op("screenshotOrder.prepareMessage", "mutation", ["orders.read","communications.read"], "draftId UUID. Canonical message preparation, not sending.", (c,i)=>c.screenshotOrder.prepareMessage(i)),
  op("communicationTemplate.list", "query", ["communications.read"], "Optional channel email|whatsapp,language de|en,activeOnly.", (c,i)=>c.communicationTemplate.list(i)),
  op("communicationTemplate.render", "query", ["communications.read"], "templateId; optional customerId/orderId. Financial/order template requirements remain enforced.", (c,i)=>c.communicationTemplate.render(i)),
  op("communicationTemplate.update", "mutation", ["communications.write"], "id,title,bodyTemplate,isActive 0|1,sortOrder; optional subjectTemplate. Canonical placeholder validation/version audit.", (c,i)=>c.communicationTemplate.update(i)),
  op("crmCommunication.getByCustomer", "query", ["communications.read"], "customerId.", (c,i)=>c.crmCommunication.getByCustomer(i)),
  op("crmCommunication.getByOrder", "query", ["communications.read"], "orderId.", (c,i)=>c.crmCommunication.getByOrder(i)),
  op("crmCommunication.getOrderContext", "query", ["communications.read"], "orderId.", (c,i)=>c.crmCommunication.getOrderContext(i)),
  op("crmCommunication.previewMessage", "query", ["communications.read"], "channel,body; customerId and/or orderId; optional subject,plainText,communicationLanguage.", (c,i)=>c.crmCommunication.previewMessage(i)),
  op("crmCommunication.sendEmail", "mutation", ["communications.send"], "customerId and/or orderId,subject,htmlBody; optional plainText,communicationLanguage,financialFingerprint,idempotencyKey. Explicit send opt-in; canonical archive/send flow.", (c,i)=>c.crmCommunication.sendEmail(i)),
  op("crmCommunication.linkExistingOrder", "mutation", ["customers.write","orders.write"], "orderId. Canonical CRM link, no new order creation.", (c,i)=>c.crmCommunication.linkExistingOrder(i)),
  op("qrCampaign.list", "query", ["campaigns.read"], "No input.", (c)=>c.qrCampaign.list()),
  op("qrCampaign.create", "mutation", ["campaigns.write"], "name,shortCode,targetUrl; optional campaign,medium,locationPartner,status. Stores safe redirect target, does not fetch arbitrary URLs.", (c,i)=>c.qrCampaign.create(i)),
  op("qrCampaign.update", "mutation", ["campaigns.write"], "id and optional QR campaign fields.", (c,i)=>c.qrCampaign.update(i)),
  op("qrCampaign.qrAsset", "query", ["campaigns.read"], "id. Existing QR PNG/SVG asset.", (c,i)=>c.qrCampaign.qrAsset(i)),
  op("qrCampaign.timeline", "query", ["campaigns.read"], "id; optional days 7..365.", (c,i)=>c.qrCampaign.timeline(i)),
  op("qrCampaign.breakdown", "query", ["campaigns.read"], "id; optional days 1..365.", (c,i)=>c.qrCampaign.breakdown(i)),
  op("promoCode.list", "query", ["campaigns.read"], "Optional existing promo list filters.", (c,i)=>c.promoCode.list(i)),
  op("promoCode.get", "query", ["campaigns.read"], "Existing promo identifier contract.", (c,i)=>c.promoCode.get(i)),
  op("promoCode.create", "mutation", ["campaigns.write"], "Existing validated promo creation fields.", (c,i)=>c.promoCode.create(i)),
  op("promoCode.createForOrder", "mutation", ["campaigns.write","orders.read"], "orderId,code,discountType and explicit offer terms. Canonical per-order promo flow.", (c,i)=>c.promoCode.createForOrder(i)),
  op("promoCode.update", "mutation", ["campaigns.write"], "Existing promo id/update contract.", (c,i)=>c.promoCode.update(i)),
  op("shopSettings.getGlobalAutomaticDiscount", "query", ["campaigns.read"], "No input.", (c)=>c.shopSettings.getGlobalAutomaticDiscount()),
  op("shopSettings.getGlobalAutomaticDiscountPresets", "query", ["campaigns.read"], "No input.", (c)=>c.shopSettings.getGlobalAutomaticDiscountPresets()),
  op("shopSettings.saveGlobalAutomaticDiscountPreset", "mutation", ["campaigns.write"], "Existing promotionPresetSchema.", (c,i)=>c.shopSettings.saveGlobalAutomaticDiscountPreset(i)),
  op("shopSettings.getGlobalAutomaticDiscountAdmin", "query", ["campaigns.read"], "No input; only the explicit campaign config, not all shop settings.", (c)=>c.shopSettings.getGlobalAutomaticDiscountAdmin()),
  op("shopSettings.setGlobalAutomaticDiscount", "mutation", ["campaigns.write"], "Existing globalAutomaticDiscountConfigInputSchema; canonical save validation.", (c,i)=>c.shopSettings.setGlobalAutomaticDiscount(i)),
  op("shopSettings.setPromo2for3", "mutation", ["campaigns.write"], "enabled; optional durationHours,expiresAt,mode all|include|exclude,products.", (c,i)=>c.shopSettings.setPromo2for3(i)),
  op("shopSettings.getWhatsAppChannelConfig", "query", ["communications.read"], "No input.", (c)=>c.shopSettings.getWhatsAppChannelConfig()),
  op("shopSettings.setWhatsAppChannelConfig", "mutation", ["communications.write"], "Existing WhatsApp channel configuration (enabled,channelUrl,localized texts,placements). No message sending.", (c,i)=>c.shopSettings.setWhatsAppChannelConfig(i)),
  op("bundle.getAll", "query", ["catalog.read"], "Optional existing bundle filters.", (c,i)=>c.bundle.getAll(i)),
  op("bundle.getBySlug", "query", ["catalog.read"], "slug.", (c,i)=>c.bundle.getBySlug(i)),
  op("bundle.getPenOptions", "query", ["catalog.read"], "No input.", (c)=>c.bundle.getPenOptions()),
  op("bundle.update", "mutation", ["catalog.write","catalog.publish"], "id; optional imageUrl,isActive,description,tagline. Publish scope required because isActive affects visibility.", (c,i)=>c.bundle.update(i)),
  op("substitution.getConfig", "query", ["inventory.read"], "No input.", (c)=>c.substitution.getConfig()),
];

export function buildExternalAgentRegistry(app: AppRouter): ExternalAgentRegistry {
  const result = new Map<string, ExternalAgentOperation>();
  const procedures = app._def.procedures as unknown as Record<string, { _def: { type: string; inputs: unknown[] } }>;
  for (const definition of DEFINITIONS) {
    if (!Object.hasOwn(procedures, definition.procedure)) throw new Error("External agent registry procedure missing");
    const actual = procedures[definition.procedure];
    if (actual._def.type !== definition.type || result.has(definition.procedure)) throw new Error("External agent registry metadata mismatch");
    const parsers = actual._def.inputs as Array<{ parseAsync?: (input: unknown) => Promise<unknown>; parse?: (input: unknown) => unknown }>;
    const converted = parsers.map(parser => zodToJsonSchema(parser as any, { target: "openApi3", $refStrategy: "none", effectStrategy: "input" }));
    const inputSchema = converted.length === 1 ? converted[0] : converted.length > 1 ? { allOf: converted } : { description: "No input required." };
    result.set(definition.procedure, Object.freeze({
      ...definition,
      scopes: Object.freeze([...definition.scopes]),
      inputSchema: Object.freeze({ ...inputSchema, description: definition.inputDescription + " Existing application Zod validation is authoritative; refinements/transforms are not fully represented by JSON Schema.", "x-existing-zod-validation": true }),
      async validateInput(input: unknown) {
        // Validate before claiming a mutation, but pass original JSON to createCaller:
        // canonical Zod transforms/defaults must not be applied twice.
        for (const parser of parsers) {
          if (parser.parseAsync) await parser.parseAsync(input);
          else if (parser.parse) parser.parse(input);
          else throw new Error("External agent input parser unavailable");
        }
      },
    }));
  }
  return result;
}
let pendingRegistry: Promise<ExternalAgentRegistry> | undefined;
export function getExternalAgentRegistry(): Promise<ExternalAgentRegistry> {
  return pendingRegistry ??= import("./routers.js").then(({ appRouter }) => buildExternalAgentRegistry(appRouter));
}
export function describeExternalAgentOperation(operation: ExternalAgentOperation) {
  return { procedure: operation.procedure, type: operation.type, scopes: operation.scopes,
    requestIdRequired: operation.type === "mutation", inputDescription: operation.inputDescription, inputSchema: operation.inputSchema };
}
