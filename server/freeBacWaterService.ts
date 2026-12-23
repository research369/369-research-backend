import type { ActiveGlobalAutomaticDiscount } from "./globalAutomaticDiscountConfig.js";

export const FREE_BAC_WATER_THRESHOLD = 50;
export const FREE_BAC_WATER_PRODUCT_ID = "bac-wasser-3ml";
const FREE_BAC_WATER_NAME = "BAC Wasser 3ml (GRATIS)";

export function isStoredFreeBacWater(item: {
  type: string;
  name: string;
  price: string | number;
  dosage?: string | null;
  variant?: string | null;
  isNasalSpray?: boolean;
  isNasalDiySet?: boolean;
  isPlugPlay?: boolean;
}): boolean {
  return item.type === "accessory" && item.name === FREE_BAC_WATER_NAME &&
    item.variant === "3ml" && !item.dosage && Number(item.price) === 0 &&
    !item.isNasalSpray && !item.isNasalDiySet && !item.isPlugPlay;
}

const NON_VIAL_CATEGORIES = new Set([
  "Nasensprays",
  "Fertigpens",
  "Forscherpens",
  "Kapseln / Tabletten",
  "Tabletten",
  "Kapseln",
  "369 BeautyLine",
  "Forscher-Bundles",
  "Zubehör",
]);

export type CheckoutOrderItem = {
  name: string;
  dosage?: string;
  variant?: string;
  price: number;
  quantity: number;
  type: string;
  shopProductId?: string;
  isNasalSpray?: boolean;
  isNasalDiySet?: boolean;
  isPlugPlay?: boolean;
  isFreeGift?: boolean;
};

export type BacEligibilityArticle = {
  sku?: string | null;
  shopProductId?: string | null;
  category?: string | null;
  categories?: unknown;
};

function normalise(value: string | null | undefined): string {
  return String(value || "").trim().toLocaleLowerCase("de-DE");
}

function articleCategories(article: BacEligibilityArticle | undefined): string[] {
  if (!article) return [];
  const categories = Array.isArray(article.categories)
    ? article.categories.filter((value): value is string => typeof value === "string")
    : [];
  if (article.category && !categories.includes(article.category)) categories.push(article.category);
  return categories;
}

function findArticleForItem(item: CheckoutOrderItem, catalog: BacEligibilityArticle[]): BacEligibilityArticle | undefined {
  const itemProductId = normalise(item.shopProductId);
  if (itemProductId) {
    const bySku = catalog.find((article) => normalise(article.sku) === itemProductId);
    if (bySku) return bySku;
    const byShopProductId = catalog.find((article) => normalise(article.shopProductId) === itemProductId);
    if (byShopProductId) return byShopProductId;
  }
  return undefined;
}

export function isVialForm(item: CheckoutOrderItem, article: BacEligibilityArticle | undefined): boolean {
  if (item.type !== "peptide") return false;
  if (item.isFreeGift || item.isNasalSpray || item.isNasalDiySet || item.isPlugPlay) return false;
  const isBundlePosition = item.variant?.startsWith("Bundle:") === true;
  return !articleCategories(article).some((category) =>
    NON_VIAL_CATEGORIES.has(category) && !(isBundlePosition && category === "Forscher-Bundles"),
  );
}

function isGeneratedFreeBacWater(item: CheckoutOrderItem): boolean {
  return item.isFreeGift === true
    && Number(item.price) === 0
    && normalise(item.shopProductId) === FREE_BAC_WATER_PRODUCT_ID
    && normalise(item.name) === "bac wasser 3ml (gratis)";
}

export function isCampaignExcludedForm(item: CheckoutOrderItem, article: BacEligibilityArticle | undefined): boolean {
  const formDescription = [item.name, item.variant, ...articleCategories(article)].join(" ");
  return /nasal|nasenspray|plug\s*[&+]?\s*play|fertigpen|forscherpen|patrone|beautyline|kosmetik|cosmetic|serum|kapsel|tablette/i.test(formDescription);
}

/**
 * Reconciles the auto-generated 3 ml BAC gift against the authoritative product catalogue.
 * The customer may receive one only per qualifying peptide vial. Cosmetics, pens, nasal
 * products, tablets, accessories and bundles that contain those forms never qualify.
 *
 * The browser's generated free line is deliberately not trusted. This protects the actual
 * order even if a stale cart classified a cosmetic product as a peptide.
 */
export function reconcileFreeBacWaterForShopOrder(
  items: CheckoutOrderItem[],
  catalog: BacEligibilityArticle[],
  activeCampaign: ActiveGlobalAutomaticDiscount | null = null,
): CheckoutOrderItem[] {
  const normalItems = items.filter((item) => !isGeneratedFreeBacWater(item));
  const campaignPerPaidVial = activeCampaign?.freeBacWaterPerPaidVial === true;
  const eligibleUnits = normalItems.reduce((sum, item) => {
    const article = findArticleForItem(item, catalog);
    const isBundleVial = item.variant?.startsWith("Bundle:") === true;
    const price = Number(item.price);
    const quantity = Number(item.quantity);
    // Campaign entitlement is catalogue-confirmed and paid only. Call AFTER
    // server repricing; the browser must never supply the qualifying price.
    const qualifies = campaignPerPaidVial
      ? Boolean(article) && Number.isFinite(price) && price > 0 && !isCampaignExcludedForm(item, article)
      : isBundleVial || price >= FREE_BAC_WATER_THRESHOLD;
    return isVialForm(item, article) && qualifies && Number.isInteger(quantity) && quantity > 0
      ? sum + quantity
      : sum;
  }, 0);

  if (eligibleUnits === 0) return normalItems;

  return [
    ...normalItems,
    {
      name: FREE_BAC_WATER_NAME,
      dosage: "",
      variant: "3ml",
      price: 0,
      quantity: eligibleUnits,
      type: "accessory",
      shopProductId: FREE_BAC_WATER_PRODUCT_ID,
      isNasalSpray: false,
      isNasalDiySet: false,
      isPlugPlay: false,
      isFreeGift: true,
    },
  ];
}

type WaterArticle = { sku: string; shopProductId: string | null; isActive: number };

function waterArticle<T extends WaterArticle>(item: CheckoutOrderItem, catalog: readonly T[]) {
  const ref = normalise(item.shopProductId);
  if (!ref || item.type !== "accessory" || item.isNasalDiySet || item.isNasalSpray || item.isPlugPlay) return;
  const matches = catalog.filter(a => a.isActive === 1 &&
    (normalise(a.sku) === ref || normalise(a.shopProductId) === ref));
  if (matches.length !== 1) return;
  const a = matches[0];
  if (a.shopProductId === FREE_BAC_WATER_PRODUCT_ID || a.shopProductId === "bac-wasser") return a;
}

// Older shops sent a zero-price bundle placeholder as a normal accessory.
// Discard ONLY that placeholder before catalog repricing. Entitlement is
// rebuilt from qualifying items later; the marker never grants a free unit.
export function cleanBundleWater<T extends CheckoutOrderItem>(items: T[], catalog: readonly WaterArticle[]): T[] {
  return items.filter(item => {
    if (item.variant !== "Gratis im Bundle" || item.price !== 0) return true;
    return waterArticle(item, catalog)?.shopProductId !== FREE_BAC_WATER_PRODUCT_ID;
  });
}

// Preserve the authoritative ID before order_items drops the public product
// reference. Multipacks require their own physical unit mapping.
export function paidWaterBinding(item: CheckoutOrderItem, catalog: readonly (WaterArticle & {id: number})[]) {
  if (item.isFreeGift || !(item.price > 0) || !Number.isSafeInteger(item.quantity) || item.quantity < 1) return;
  const article = waterArticle(item, catalog);
  if (!article) return;
  const volume = article.shopProductId === FREE_BAC_WATER_PRODUCT_ID ? "3ml" : "10ml";
  const name = normalise(item.name).replaceAll(" ", "");
  if (name !== "bacwasser" + volume && name !== "bacwasser") return;
  const dosage = normalise(item.dosage).replaceAll(" ", "");
  if (dosage && dosage !== volume) return;
  const variant = normalise(item.variant).replaceAll(" ", "");
  if (variant && variant !== volume && !(volume === "3ml" && item.variant === "Gratis im Bundle") &&
      !new RegExp("^1x" + volume + "([–-][0-9]+([,.][0-9]+)?€)?$").test(variant)) return;
  return { articleId: article.id, units: item.quantity, volume };
}
