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
export function findOrderVariantArticles<T extends OrderItemArticleIdentity & { name: string }>(
  item: { name: string; dosage?: string; shopProductId?: string }, catalog: T[],
): T[] {
  const dosage = normalizeVariantDosage(item.dosage ?? '');
  const dosageMatches = (a: T) => !dosage || articleVariantDosage(a) === dosage;
  const ref = item.shopProductId?.trim().toLowerCase();
  if (ref) {
    const exact = catalog.filter(a => a.sku.trim().toLowerCase() === ref);
    // A supplied variant SKU with a contradictory dosage fails closed.
    if (exact.length) return exact.filter(dosageMatches);
    return catalog.filter(a => a.shopProductId?.trim().toLowerCase() === ref && dosageMatches(a));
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
