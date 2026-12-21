import { z } from 'zod';
import { findOrderVariantArticles, resolveSubstitutionProductFamily } from './orderItemIdentity.js';
import { extractDosageMg, isSubstitutionEligible, resolveSubstitution } from './substitutionService.js';

/** Physical cart lines only: this endpoint grants neither price nor free-gift authority. */
export const shopStockPlanInput = z.object({
  items: z.array(z.object({
    name: z.string().trim().min(1).max(240),
    shopProductId: z.string().trim().min(1).max(160).optional(),
    dosage: z.string().trim().max(80).optional(),
    quantity: z.number().int().min(1).max(1000),
    type: z.enum(['peptide', 'accessory']),
    isPlugPlay: z.boolean().optional(),
    isNasalSpray: z.boolean().optional(),
    isNasalDiySet: z.boolean().optional(),
    isFreeGift: z.boolean().optional(),
    variant: z.string().trim().max(160).optional(),
  }).strict()).min(1).max(80),
}).strict();

export type ShopStockPlanItem = z.infer<typeof shopStockPlanInput>['items'][number];
export type ShopStockPlanArticle = {
  id: number;
  name: string;
  sku: string;
  shopProductId: string | null;
  stock: number | null;
  category: string | null;
  isActive: number;
  variants?: unknown;
};
export type ShopStockPlanLine = {
  name: string;
  dosage?: string;
  quantity: number;
  available: boolean;
  checked: boolean;
  directStock: number;
  substituted?: boolean;
  reason?: string;
};

// Deliberately narrower than order.create: prepared forms/components keep their
// existing policies, and must never receive a false confirmation from vial stock.
function nonVialForm(text: string): boolean {
  return /nasal|nasenspray|patrone|cartridge|plug[\s&+_-]*play|\bp\s*&\s*p\b|kapsel|tablett|capsule|tablet|fertigpen|forscherpen/i.test(text);
}
function isVialArticle(article: ShopStockPlanArticle): boolean {
  return isSubstitutionEligible(article.category) && !nonVialForm(`${article.name} ${article.sku} ${article.category ?? ''}`);
}

/** Read-only, shared snapshot. The authoritative order transaction still rechecks stock. */
export function planShopStock(
  items: ShopStockPlanItem[], catalog: readonly ShopStockPlanArticle[], substitutionEnabled: boolean,
): { available: boolean; lines: ShopStockPlanLine[]; reservation: false } {
  const mutable = catalog.filter(a => a.isActive === 1).map(a => ({ ...a }));
  const initialStock = new Map(mutable.map(a => [a.id, a.stock ?? 0]));
  const prepared = items.map(item => {
    const skip = item.type !== 'peptide' || item.isPlugPlay === true || item.isNasalSpray === true ||
      item.isNasalDiySet === true || nonVialForm(`${item.name} ${item.variant ?? ''} ${item.shopProductId ?? ''}`);
    const matches = skip ? [] : findOrderVariantArticles(item, mutable);
    return { item, matches, skip: skip || (matches.length === 1 && !isVialArticle(matches[0])) };
  });
  const totalDemand = new Map<number, number>();
  for (const { item, matches, skip } of prepared) {
    if (!skip && matches.length === 1) totalDemand.set(matches[0].id, (totalDemand.get(matches[0].id) ?? 0) + item.quantity);
  }
  const lines: ShopStockPlanLine[] = prepared.map(({ item, matches, skip }) => {
    const line: ShopStockPlanLine = { name: item.name, ...(item.dosage !== undefined ? { dosage: item.dosage } : {}),
      quantity: item.quantity, available: true, checked: !skip, directStock: 0 };
    if (skip) return { ...line, reason: 'Bestehende Bestandsregel für Zubehör oder Sonderform; hier nicht geprüft.' };
    if (matches.length !== 1) return { ...line, available: false,
      reason: matches.length ? 'Keine eindeutige aktive Lager-SKU für diese Stärke. Bitte Variante auswählen.' : 'Keine passende aktive Lager-SKU für diese Produktvariante.' };
    const article = matches[0];
    line.directStock = Math.max(0, article.stock ?? 0);
    if (Number.isSafeInteger(article.stock) && line.directStock >= item.quantity) {
      article.stock = line.directStock - item.quantity;
      return { ...line, substituted: false };
    }
    const family = resolveSubstitutionProductFamily(item.shopProductId, matches);
    const dosageMg = extractDosageMg(item.dosage || item.name);
    // The order router substitutes the WHOLE line, never direct stock + a missing
    // remainder. Use its canonical SmallerOnly helper against the same snapshot.
    const sub = substitutionEnabled && family && dosageMg !== null && isVialArticle(article)
      ? resolveSubstitution(family, dosageMg, item.quantity, mutable.filter(isVialArticle), article) : null;
    if (sub?.possible) {
      for (const component of sub.components) {
        const source = mutable.find(a => a.id === component.articleId)!;
        source.stock = (source.stock ?? 0) - component.quantity;
      }
      return { ...line, substituted: true };
    }
    return { ...line, available: false, substituted: false,
      reason: `Gesamtbedarf: ${totalDemand.get(article.id)} Stück einschließlich Gratispositionen; physischer Bestand: ${initialStock.get(article.id)}. Für diese Position verbleibend: ${line.directStock}; keine verfügbare Substitution.` };
  });
  return { available: lines.every(line => !line.checked || line.available), lines, reservation: false };
}
