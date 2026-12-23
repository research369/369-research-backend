import { eq, sql } from 'drizzle-orm';
import { orders } from '../drizzle/schema.js';
import { lockOrder } from './orderStockReturnService.js';
import { reverseOrderFinancesInTransaction } from './priorityOrderFinancialAdapter.js';
import { isFinanciallyPaidStatus } from './paidFinancialStatus.js';
import { queueOrderTask, resultRows, runOrderTask } from './priorityOrderIntegrity.js';
import { bookPaidPartnerCommission } from './partnerCreditService.js';
import { releaseCredit } from './kwkService.js';
import { clearManualPaidAssertion, lockManualPaidReopen } from './manualPaidReopenService.js';
import { assertNoPartialShipment } from './orderPartialShipmentState.js';

export interface OrderStatusTransition {
  orderId: string;
  status: string;
  trackingNumber?: string;
  trackingCarrier?: string;
  internalNote?: string;
  /** A payment observation, NOT an invented Wise creditedTime. */
  observedPaidAt?: Date;
  actor?: string;
  reopenReason?: string;
  /** Internal only: explicit manual-payment correction, not generic status access. */
  correctionOnly?: boolean;
  /** Internal only. The shipment service verifies every ordered unit first. */
  completePartialShipment?: boolean;
}
/** Extracted from order.updateStatus. Caller supplies its transaction; always uses
 * the canonical order lock shared with editing/cleanup. No stock mutations. */
export async function transitionOrderStatusInTransaction(tx: any, input: OrderStatusTransition) {
  const wiseInstalled = input.status === 'offen' ? await lockManualPaidReopen(tx) : false;
  const previous = await lockOrder(tx, input.orderId);
  if (!input.completePartialShipment && ['offen','gepackt','versendet','storniert'].includes(input.status)) {
    await assertNoPartialShipment(tx, input.orderId);
  }
  const now = new Date();
  const updateData: Record<string, any> = { status: input.status };
  if (input.status === 'bezahlt') updateData.paidAt = previous.paidAt || input.observedPaidAt || now;
  if (input.status === 'gepackt') updateData.packedAt = now;
  if (input.status === 'versendet') {
    updateData.shippedAt = previous.shippedAt || now;
    if (input.trackingNumber) updateData.trackingNumber = input.trackingNumber;
    if (input.trackingCarrier) updateData.trackingCarrier = input.trackingCarrier;
  }
  if (['zugestellt', 'abgeholt'].includes(input.status)) updateData.deliveredAt = now;
  if (input.status === 'storniert') updateData.cancelledAt = previous.cancelledAt || now;
  if (input.internalNote !== undefined) updateData.internalNote = input.internalNote;
  if (previous.status === 'storniert' && input.status !== 'storniert') {
    const [obligation] = resultRows(await tx.execute(sql`SELECT EXISTS(SELECT 1 FROM priority_stock_returns WHERE order_id=${input.orderId}) OR EXISTS(SELECT 1 FROM priority_order_tasks WHERE order_id=${input.orderId} AND task='financial_cancellation') OR EXISTS(SELECT 1 FROM partner_transactions WHERE order_id=${input.orderId}) OR EXISTS(SELECT 1 FROM kwk_ledger WHERE order_id=${input.orderId}) AS blocked`));
    if (obligation?.blocked) throw Error('ORDER_CANCELLED_REOPEN_REVIEW_REQUIRED');
  }
  if (input.status === 'offen' && await clearManualPaidAssertion(tx, previous, input.actor || 'system', wiseInstalled, { reason: input.reopenReason, correctionOnly: input.correctionOnly })) {
    updateData.paidAt = null;
    updateData.updatedAt = now;
  }
  await tx.update(orders).set(updateData).where(eq(orders.orderId, input.orderId));
  if (input.status === 'storniert') return (await reverseOrderFinancesInTransaction(tx, input.orderId)).repairRequired;
  // A prior manual assertion may already have completed this task. A NEW paid
  // assertion needs its own release attempt; repeated paid clicks do not rearm it.
  if (isFinanciallyPaidStatus(input.status) && !previous.paidAt) {
    await tx.execute(sql`UPDATE priority_order_tasks SET state='pending',updated_at=now() WHERE order_id=${input.orderId} AND task=${`financial_status_${input.status}`} AND state='done'`);
  }
  if (isFinanciallyPaidStatus(input.status)) await queueOrderTask(tx, input.orderId, `financial_status_${input.status}`);
  return false;
}
/** Shared durable financial obligation. Partner requires paid AND shipped in its
 * canonical service; KWK requires paid_at and releases its ledger only once. */
export async function runOrderStatusFinancialTask(db: any, orderId: string, status: string) {
  if (!isFinanciallyPaidStatus(status)) return false;
  const taskName = `financial_status_${status}`;
  const completed = await runOrderTask(db, orderId, taskName, async () => {
    const [order] = await db.select({ paidAt: orders.paidAt }).from(orders).where(eq(orders.orderId, orderId));
    if (order?.paidAt) {
      await bookPaidPartnerCommission(orderId);
      const result = await releaseCredit(orderId);
      if (result.reason === 'ambiguous_pending_credit') throw Error('KWK_PENDING_CREDIT_REVIEW_REQUIRED');
    }
    return true;
  });
  if (completed === true) return false;
  const [task] = resultRows(await db.execute(sql`SELECT state FROM priority_order_tasks WHERE order_id=${orderId} AND task=${taskName}`));
  return task?.state !== 'done';
}
