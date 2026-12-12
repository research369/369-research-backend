export type OrderItemArticleIdentity = {
  sku: string;
  shopProductId: string | null;
};

/** Normalize spelling only; dosage values, units and form remain distinct. */
export function normalizeVariantDosage(value: string): string {
  return value.trim().toLowerCase().replace(/^(\d+(?:\.\d+)?)\s*(mg|mcg|ml|iu)$/i, '$1 $2');
}
export function articleVariantDosage(article: { name: string; sku: string }): string {
  const suffix = article.name.match(/\((\d+(?:\.\d+)?\s*(?:mg|mcg|ml|iu))\)\s*$/i)
    ?? article.name.match(/\b(\d+(?:\.\d+)?\s*(?:mg|mcg|ml|iu))\s*$/i)
    ?? article.sku.match(/(?:^|[-_])(\d+(?:\.\d+)?\s*(?:mg|mcg|ml|iu))$/i);
  return normalizeVariantDosage(suffix?.[1] ?? '');
}
type StockArticle = OrderItemArticleIdentity & {
  name: string;
  id?: number;
  isActive?: number;
  variants?: unknown;
};

function configuredStock<T extends StockArticle>(family: T[], dosage: string): T[] | undefined {
  const definitions = family.flatMap(article => Array.isArray(article.variants) ? article.variants : [])
    .filter((variant): variant is Record<string, unknown> => {
      if (!variant || typeof variant !== 'object') return false;
      const label = variant.dosage ?? variant.label ?? variant.name;
      return typeof label === 'string' && normalizeVariantDosage(label) === dosage;
    });
  // Only legacy rows without a configured identity use the name/SKU suffix.
  if (!definitions.length) return undefined;
  if (definitions.length !== 1) return [];
  const [variant] = definitions;
  if (variant.hidden === true || variant.isActive === false || variant.isActive === 0) return [];
  const sku = typeof variant.sku === 'string' ? variant.sku.trim() : '';
  const id = variant.inventoryArticleId;
  if (id == null && !sku) return undefined;
  if (id != null && !((typeof id === 'number' && Number.isSafeInteger(id) && id > 0) ||
    (typeof id === 'string' && /^[1-9]\d*$/.test(id)))) return [];
  const targets = family.filter(row =>
    (id == null || row.id === Number(id)) && (!sku || row.sku === sku));
  if (targets.length !== 1) return [];
  const inferred = articleVariantDosage(targets[0]);
  return inferred && inferred !== dosage ? [] : targets;
}

export function findOrderVariantArticles<T extends StockArticle>(
  item: { name: string; dosage?: string; shopProductId?: string }, catalog: T[],
): T[] {
  const dosage = normalizeVariantDosage(item.dosage ?? '');
  const dosageMatches = (a: T) => !dosage || articleVariantDosage(a) === dosage;
  const ref = item.shopProductId?.trim().toLowerCase();
  if (ref) {
    const active = catalog.filter(a => a.isActive !== 0);
    const exact = active.filter(a => a.sku.trim().toLowerCase() === ref);
    if (exact.length > 1) return [];
    const familyId = exact.length ? exact[0].shopProductId?.trim().toLowerCase() : ref;
    const family = familyId ? active.filter(a => a.shopProductId?.trim().toLowerCase() === familyId) : [];
    const configured = dosage ? configuredStock(family, dosage) : undefined;
    if (configured !== undefined) {
      // Bundle SKUs must agree with the inventory row selected by the family.
      return exact.length && configured[0] !== exact[0] ? [] : configured;
    }
    return (exact.length ? exact : family).filter(dosageMatches);
  }
  const name = item.name.replace(/\s*\[.*?\]\s*/g, '').replace(/\s*\([^)]*\)\s*$/, '').trim().toLowerCase();
  return catalog.filter(a => a.name.replace(/\s*\([^)]*\)\s*$/, '').trim().toLowerCase() === name && dosageMatches(a));
}

/**
 * Smart Substitution is indexed by a canonical shop product family. Older
 * bundle carts can still submit the selected inventory SKU as shopProductId;
 * retain that exact SKU for matching, but resolve the canonical family before
 * asking the substitution engine for an alternative fulfillment plan.
 */
export function resolveSubstitutionProductFamily(
  submittedShopProductId: string | undefined,
  matchingArticles: OrderItemArticleIdentity[],
): string | null {
  const submitted = submittedShopProductId?.trim();
  if (!submitted) return matchingArticles[0]?.shopProductId ?? null;

  const directSkuArticle = matchingArticles.find(
    (article) => article.sku.trim().toLowerCase() === submitted.toLowerCase(),
  );

  return directSkuArticle?.shopProductId ?? submitted;
}
