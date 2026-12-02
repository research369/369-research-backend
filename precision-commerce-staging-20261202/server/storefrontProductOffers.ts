import {
  mainshopArticleForLine,
  canonicalizeMainshopLines,
  assertMainshopStock,
  type MainshopCatalogArticle,
  type MainshopLine,
} from "./mainshopCanonicalPricing.js";
import { precisionFormat, precisionBac10 } from "./precisionCommercePolicy.js";

export type StorefrontOfferArticle = MainshopCatalogArticle & {
  mockupImageUrl?: string | null;
  labelImageUrl?: string | null;
  nasalSprayImageUrl?: string | null;
};
export type StorefrontOfferFormat = "vial" | "cartridge" | "nasal-diy";
export type StorefrontProductOffers = {
  kind: "369-storefront-offers";
  version: 1;
  shopProductId: string;
  masterArticleId: number;
  complete: true;
  variants: Array<{
    articleId: number;
    sku: string;
    dosage: string;
    label: string;
    stock: number;
    formats: Array<{ format: StorefrontOfferFormat; price: number; image: string | null; directlyAvailable: boolean }>;
  }>;
};
type ConfiguredVariant = Record<string, unknown>;
type VerifiedVariant = { article: StorefrontOfferArticle; configured?: ConfiguredVariant; dosage: string; label: string; public: boolean };
const norm = (v: string) => v.trim().toLocaleLowerCase("de-DE");
const dosageKey = (v: string) => norm(v).replace(/\s/g, "");
const positiveId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const nonempty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
function articleDosages(a: StorefrontOfferArticle): string[] {
  const name = a.name.match(/(\d+(?:\.\d+)?\s*(?:mg|iu|ml|mcg))\s*\)?\s*$/i)?.[1];
  const sku = a.sku.match(/-(\d+(?:\.\d+)?(?:MG|IU|ML|MCG))$/i)?.[1];
  return [name, sku].filter((v): v is string => !!v).map(dosageKey);
}
function httpsImage(...sources: unknown[]): string | null {
  for (const source of sources) {
    if (typeof source !== "string" || !/^https:\/\/[^\s/\\]+(?:[/?#][^\s\\]*)?$/i.test(source)) continue;
    try { if (new URL(source).protocol === "https:") return source; } catch { /* Invalid URLs are not public images. */ }
  }
  return null;
}
function formatImage(format: StorefrontOfferFormat, v: VerifiedVariant): string | null {
  // The catalog has no explicit cartridge-image field. Protected UI assets are
  // deliberately not a backend product/format image and must remain UI-only.
  if (format === "cartridge") return null;
  if (format === "nasal-diy") return httpsImage(v.article.nasalSprayImageUrl);
  return httpsImage(v.configured?.imageUrl, v.configured?.image, v.article.mockupImageUrl, v.article.labelImageUrl);
}
function inputLine(shopProductId: string, dosage: string, format: StorefrontOfferFormat): MainshopLine {
  return {
    name: "Storefront projection", shopProductId, dosage, quantity: 1, price: 0, type: "peptide",
    isPlugPlay: format === "cartridge", isNasalSpray: format === "nasal-diy", isNasalDiySet: format === "nasal-diy",
  };
}

/** Pure candidate-only projection. The caller must supply the entire original
 * family (including hidden/inactive rows and unfiltered variants) and BAC family.
 * No DB writes, catalog backfill, inference of links, discounts or substitution.
 * This is direct single-unit availability, never a cart/order authorization. */
export function resolveStorefrontProductOffers(shopProductId: string, catalog: StorefrontOfferArticle[]): StorefrontProductOffers | null {
  if (!nonempty(shopProductId) || shopProductId !== shopProductId.trim()) return null;
  const family = catalog.filter(a => a.shopProductId === shopProductId);
  const masters = family.filter(a => a.isActive === 1 && a.shopVisible === 1);
  if (masters.length !== 1) return null;
  const master = masters[0];
  const ids = new Set<number>(), skus = new Set<string>();
  for (const row of family) {
    if (!positiveId(row.id) || !nonempty(row.sku) || ids.has(row.id) || skus.has(norm(row.sku))) return null;
    if (![0, 1].includes(row.isActive) || ![0, 1].includes(row.shopVisible)) return null;
    ids.add(row.id); skus.add(norm(row.sku));
  }
  if (master.variants != null && !Array.isArray(master.variants)) return null;
  const original: unknown[] = Array.isArray(master.variants) ? master.variants : [];
  const verified: VerifiedVariant[] = [];
  const configuredIds = new Set<number>(), configuredSkus = new Set<string>(), configuredDosages = new Set<string>();
  // Verify EVERY original entry before applying any publication filters. There
  // is intentionally no dedupe, sorting preference or legacy ID/SKU inference.
  for (const raw of original) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const v = raw as ConfiguredVariant;
    const dosage = v.dosage ?? v.label ?? v.name;
    if (!nonempty(dosage) || !positiveId(v.inventoryArticleId) || !nonempty(v.sku)) return null;
    const key = dosageKey(dosage), sku = norm(v.sku);
    if (configuredIds.has(v.inventoryArticleId) || configuredSkus.has(sku) || configuredDosages.has(key)) return null;
    configuredIds.add(v.inventoryArticleId); configuredSkus.add(sku); configuredDosages.add(key);
    const matchingId = family.filter(a => a.id === v.inventoryArticleId);
    const matchingSku = family.filter(a => norm(a.sku) === sku);
    if (matchingId.length !== 1 || matchingSku.length !== 1 || matchingId[0] !== matchingSku[0]) return null;
    const article = matchingId[0];
    if (articleDosages(article).some(d => d !== key)) return null;
    if (v.hidden !== undefined && typeof v.hidden !== "boolean") return null;
    if (v.isActive !== undefined && ![true, false, 1, 0].includes(v.isActive as boolean | number)) return null;
    const isPublic = v.hidden !== true && v.isActive !== false && v.isActive !== 0;
    if (isPublic && article.isActive !== 1) return null;
    verified.push({ article, configured: v, dosage: dosage.trim(), label: nonempty(v.label) ? v.label.trim() : dosage.trim(), public: isPublic });
  }
  if (!original.length) {
    // Only the actual single visible inventory row, not an inferred sibling.
    const dosages = articleDosages(master);
    if (!dosages.length || dosages.some(d => d !== dosages[0])) return null;
    const dosage = dosages[0].replace(/(\d)(mg|iu|ml|mcg)$/, "$1 $2");
    verified.push({ article: master, dosage, label: dosage, public: true });
  }
  const result: StorefrontProductOffers = { kind: "369-storefront-offers", version: 1, shopProductId, masterArticleId: master.id, complete: true, variants: [] };
  try {
    for (const v of verified.filter(v => v.public)) {
      if (!Number.isSafeInteger(v.article.stock) || Number(v.article.stock) < 0) return null;
      const vialLine = inputLine(shopProductId, v.dosage, "vial");
      // Existing resolver remains the exact checkout identity authority. Its SKU
      // selection must agree with the stricter explicit ID+SKU proof above.
      if (mainshopArticleForLine(vialLine, catalog) !== v.article) return null;
      const formats: StorefrontProductOffers["variants"][number]["formats"] = [];
      for (const format of ["vial", "cartridge", "nasal-diy"] as const) {
        const line = inputLine(shopProductId, v.dosage, format);
        try { precisionFormat(line, master, v.article); }
        catch (error) {
          if (format !== "vial" && error instanceof Error && error.message === "PRECISION_CHECKOUT_FORMAT_UNSUPPORTED") continue;
          throw error;
        }
        // BAC10 references/ambiguity are catalog contract failures, not stock0.
        if (format === "nasal-diy") precisionBac10(catalog);
        const canonical = canonicalizeMainshopLines([line], catalog, [], [], undefined, true);
        const paid = canonical.items.filter(i => !i.isFreeGift);
        if (paid.length !== 1 || paid[0].shopProductId !== v.article.sku || !Number.isFinite(paid[0].price) || paid[0].price < 0) return null;
        let directlyAvailable = true;
        try {
          if (assertMainshopStock(canonical.items, catalog, false, true).size !== 0) return null;
        } catch (error) {
          if (!(error instanceof Error) || !error.message.startsWith("CHECKOUT_STOCK_DEMAND_NOT_COVERED:")) throw error;
          directlyAvailable = false;
        }
        formats.push({ format, price: paid[0].price, image: formatImage(format, v), directlyAvailable });
      }
      result.variants.push({ articleId: v.article.id, sku: v.article.sku, dosage: v.dosage, label: v.label, stock: Number(v.article.stock), formats });
    }
    return result;
  } catch { return null; }
}
