import { eq, inArray, sql } from 'drizzle-orm';
import { articles } from '../drizzle/schema.js';
import { packSourceFingerprint } from './packLineIdentity.js';
import { resultRows } from './priorityOrderIntegrity.js';
import { returnStockMovements } from './orderStockReturnService.js';
import { applyStockMovement } from './stockMovementService.js';

type Part = { articleId: number; units: number };
type Item = { id: number; name: string; dosage?: string | null; articleId?: number | null; quantity: number; isNasalSpray?: boolean; isNasalDiySet?: boolean };
type Sale = { id: number; articleId: number; quantityChange: number };
export type PackBindingUpdate = { itemId: number; articleId: number; units: number };

function requireReview(): never {
  throw Error('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED');
}

function countUnits(parts: Part[]): Map<number, number> {
  const totals = new Map<number, number>();
  for (const part of parts) totals.set(part.articleId, (totals.get(part.articleId) ?? 0) + part.units);
  return totals;
}

export async function reduceOrderStock(
  tx: any,
  orderId: string,
  items: Item[],
  retained: Map<number, number>,
  sales: Sale[],
  actor: string,
  bindingUpdates: PackBindingUpdate[],
) {
  const currentBindings = resultRows(await tx.execute(sql`
    SELECT i.id, m.article_id, m.units FROM order_items i
    JOIN pack_line_articles m ON m.item_id=i.id AND m.source_hash=${sql.raw(packSourceFingerprint)}
    WHERE i.order_id=${orderId}
  `));
  const bindings = new Map<number, Part[]>();
  for (const row of currentBindings) {
    const parts = bindings.get(row.id) ?? [];
    parts.push({ articleId: row.article_id, units: row.units });
    bindings.set(row.id, parts);
  }
  const sold = countUnits(sales.map(sale => ({ articleId: sale.articleId, units: -sale.quantityChange })));
  const catalogIds = [...sold.keys()];
  const catalog: { id: number; name: string }[] = catalogIds.length
    ? await tx.select({ id: articles.id, name: articles.name }).from(articles).where(inArray(articles.id, catalogIds))
    : [];
  const booked = new Map<number, Part[]>();
  const ambiguous = new Set<number>();
  for (const item of items) {
    const binding = bindings.get(item.id);
    if (binding) booked.set(item.id, binding);
    else if (item.articleId) booked.set(item.id, [{ articleId: item.articleId, units: item.quantity }]);
    else {
      const variantName = item.dosage ? `${item.name} (${item.dosage})` : item.name;
      const candidates = catalog.filter(a => a.name === item.name || a.name === variantName);
      if (candidates.length === 1 && !item.isNasalSpray && !item.isNasalDiySet) {
        booked.set(item.id, [{ articleId: candidates[0].id, units: item.quantity }]);
      } else if (candidates.length) ambiguous.add(item.id);
    }
  }
  const explained = countUnits([...booked.values()].flat());
  const everySaleExplained = [...sold].every(([id, units]) => explained.get(id) === units);
  const released: Part[] = [];
  for (const item of items) {
    const remaining = retained.get(item.id) ?? 0;
    if (remaining === item.quantity) continue;
    if (ambiguous.has(item.id) || item.isNasalSpray || item.isNasalDiySet) requireReview();
    const parts = booked.get(item.id) ?? [];
    if (!parts.length || parts.some(part => !sold.has(part.articleId))) {
      // When the journal is fully accounted for by other positions, removing an
      // unbooked position must not manufacture a stock return.
      if (!sales.length || !everySaleExplained || parts.some(part => sold.has(part.articleId))) requireReview();
      continue;
    }
    if (parts.some(part => sold.get(part.articleId) !== explained.get(part.articleId))) requireReview();
    if (!remaining) {
      released.push(...parts);
      continue;
    }
    if (parts.length !== 1 || parts[0].units !== item.quantity) requireReview();
    released.push({ ...parts[0], units: item.quantity - remaining });
    if (bindings.has(item.id) || !item.articleId) bindingUpdates.push({
      itemId: item.id, articleId: parts[0].articleId, units: remaining,
    });
  }

  const returned = countUnits(released);
  if (!returned.size) return 0;
  const selected = sales.filter(sale => returned.has(sale.articleId));
  await returnStockMovements(tx, orderId, selected, 'Admin order item reduction', actor);
  for (const [articleId, units] of [...returned].sort(([a],[b]) => a-b)) {
    const remaining = sold.get(articleId)! - units;
    if (!remaining) continue;
    const [article] = await tx.select().from(articles).where(eq(articles.id, articleId));
    await applyStockMovement(tx, {
      articleId, sku: article.sku, expectedStock: article.stock, change: -remaining,
      type: 'verkauf', reason: 'Remaining units after admin order item reduction', orderId, actor,
    });
  }
  return -[...returned.values()].reduce((sum, units) => sum + units, 0);
}
