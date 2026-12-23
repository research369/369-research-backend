import { eq, inArray, sql } from 'drizzle-orm';
import { articles } from '../drizzle/schema.js';
import { packSourceFingerprint } from './packLineIdentity.js';
import { resultRows } from './priorityOrderIntegrity.js';
import { returnStockMovements } from './orderStockReturnService.js';
import { applyStockMovement, type AdminOrderStockOptions } from './stockMovementService.js';

type Part = { articleId: number; units: number };
type Item = { id: number; name: string; dosage?: string | null; articleId?: number | null; quantity: number; isNasalSpray?: boolean; isNasalDiySet?: boolean; isPlugPlay?: boolean };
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
  additions: Part[],
  increasedFreeWater: ReadonlySet<number>,
  stockOptions: AdminOrderStockOptions,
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
  const increased = [...additions];
  for (const item of items) {
    const remaining = retained.get(item.id) ?? 0;
    if (remaining === item.quantity) continue;
    if (ambiguous.has(item.id) || item.isNasalSpray || item.isNasalDiySet) requireReview();
    const parts = booked.get(item.id) ?? [];
    // Checkout's free water is a packing position without a stock sale.
    // Keep an edit to that position independent of the reconciled stock exchange.
    if (increasedFreeWater.has(item.id) && !parts.length && everySaleExplained) continue;
    if (!parts.length || parts.some(part => !sold.has(part.articleId))) {
      // When the journal is fully accounted for by other positions, removing an
      // unbooked position must not manufacture a stock return.
      if (remaining > item.quantity || !sales.length || !everySaleExplained || parts.some(part => sold.has(part.articleId))) requireReview();
      continue;
    }
    if (parts.some(part => sold.get(part.articleId) !== explained.get(part.articleId))) requireReview();
    if (!remaining) {
      released.push(...parts);
      continue;
    }
    if (parts.length !== 1 || parts[0].units !== item.quantity) requireReview();
    if (remaining < item.quantity) released.push({ ...parts[0], units: item.quantity - remaining });
    else {
      if (item.isPlugPlay) requireReview();
      increased.push({ ...parts[0], units: remaining - item.quantity });
    }
    if (bindings.has(item.id) || !item.articleId) bindingUpdates.push({
      itemId: item.id, articleId: parts[0].articleId, units: remaining,
    });
  }

  const returned = countUnits(released);
  const newDemand = countUnits(increased);
  const articleIds = [...new Set([...returned.keys(), ...newDemand.keys()])].sort((a,b) => a-b);
  if (!articleIds.length) return 0;
  // Lock the complete exchange in one order so concurrent orders can safely
  // exchange overlapping sets of variants. Returned units count toward demand.
  const locked: {id:number;stock:number;isActive:number}[] = await tx.select({
    id:articles.id,stock:articles.stock,isActive:articles.isActive,
  }).from(articles).where(inArray(articles.id,articleIds)).orderBy(articles.id).for('update');
  if (locked.length !== articleIds.length) requireReview();
  for (const article of locked) {
    const added = newDemand.get(article.id) ?? 0;
    if (added && article.isActive !== 1) requireReview();
    if (added && !stockOptions.orderShortages && article.stock + (returned.get(article.id) ?? 0) < added) throw Error('invalid_stock');
  }
  const selected = sales.filter(sale => returned.has(sale.articleId));
  await returnStockMovements(tx, orderId, selected, 'Admin order item reduction', actor);
  const startingStock = new Map(locked.map(article => [article.id, article.stock]));
  for (const articleId of articleIds) {
    const releasedUnits = returned.get(articleId);
    const remaining = (releasedUnits === undefined ? 0 : sold.get(articleId)! - releasedUnits)
      + (newDemand.get(articleId) ?? 0);
    if (!remaining) continue;
    const [article] = await tx.select().from(articles).where(eq(articles.id, articleId));
    await applyStockMovement(tx, {
      ...stockOptions,
      stockBeforeOrderReturns: startingStock.get(articleId),
      articleId, sku: article.sku, expectedStock: article.stock, change: -remaining,
      type: 'verkauf', reason: 'Required units after admin order item edit', orderId, actor,
    });
  }
  const sum = (units: Map<number,number>) => [...units.values()].reduce((total, count) => total + count, 0);
  return sum(newDemand) - sum(returned);
}
