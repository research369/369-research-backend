import { findOrderVariantArticles } from './orderItemIdentity.js';

type BundleArticle = {
  sku: string;
  shopProductId: string | null;
  name: string;
  variants: unknown;
};

type StockRow = BundleArticle & { id: number; stock: number | null; isActive: number };

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Only direct inventory belongs in inStock. The shop checks substitutions separately. */
export function withBundleStock<T extends BundleArticle>(
  article: T | undefined, inventory: StockRow[], quantity: number,
) {
  if (!article) return null;
  if (!Array.isArray(article.variants) || !article.variants.length) return article;

  const variants = article.variants.flatMap(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
    const variant = raw as Record<string, unknown>;
    const dosage = text(variant.dosage ?? variant.label ?? variant.name);
    const family = article.shopProductId?.trim();
    if (!dosage || !family || variant.hidden === true || variant.isActive === false || variant.isActive === 0) return [];

    const matches = findOrderVariantArticles({ name: article.name, shopProductId: family, dosage }, inventory);
    if (matches.length !== 1) return [];
    const [target] = matches;
    // The article details and stock may have been read on either side of an edit.
    if (target.shopProductId !== article.shopProductId ||
        (variant.inventoryArticleId != null && Number(variant.inventoryArticleId) !== target.id) ||
        (text(variant.sku) && text(variant.sku) !== target.sku)) return [];
    return [{
      ...variant,
      label: text(variant.label) || dosage,
      dosage,
      sku: target.sku,
      variantSku: target.sku,
      ...('stock' in variant ? { stock: target.stock ?? 0 } : {}),
      inStock: (target.stock ?? 0) >= quantity,
    }];
  });
  // An invalid variant list must not turn a selectable line into a fixed master SKU.
  return variants.length ? { ...article, variants } : null;
}
