import { and, eq, inArray, sql } from 'drizzle-orm';
import { batches, orderItemBatches } from '../drizzle/schema.js';

/** Reverses only documented batch deductions while the caller owns the order lock.
 * QR scans record a batch for traceability and do not deduct its quantity. */
export async function releaseBookedOrderBatches(
  tx: any,
  orderId: string,
  itemIds?: number[],
) {
  if (itemIds?.length === 0) return 0;
  const scope = itemIds
    ? and(eq(orderItemBatches.orderId,orderId), inArray(orderItemBatches.orderItemId,itemIds))
    : eq(orderItemBatches.orderId,orderId);
  const assignments: {batchId:number | null;articleId:number;quantity:number}[] =
    await tx.delete(orderItemBatches).where(scope).returning({
      batchId:orderItemBatches.batchId, articleId:orderItemBatches.articleId, quantity:orderItemBatches.quantity,
    });
  const returns = new Map<number,{articleId:number;quantity:number}>();
  for (const assignment of assignments) {
    if (assignment.batchId == null) continue;
    const previous = returns.get(assignment.batchId);
    if (!Number.isSafeInteger(assignment.quantity) || assignment.quantity<=0 ||
        (previous && previous.articleId!==assignment.articleId)) throw Error('ORDER_BATCH_RETURN_REVIEW_REQUIRED');
    returns.set(assignment.batchId,{articleId:assignment.articleId,quantity:(previous?.quantity ?? 0)+assignment.quantity});
  }
  let total = 0;
  for (const [batchId,{articleId,quantity}] of [...returns].sort(([a],[b]) => a-b)) {
    const restored = await tx.update(batches).set({
      remainingQty:sql`${batches.remainingQty}+${quantity}`, updatedAt:new Date(),
    }).where(and(
      eq(batches.id,batchId),
      eq(batches.articleId,articleId),
      sql`${batches.remainingQty}+${quantity}<=${batches.quantity}`,
    )).returning({id:batches.id});
    if (restored.length!==1) throw Error('ORDER_BATCH_RETURN_REVIEW_REQUIRED');
    total += quantity;
  }
  return total;
}
