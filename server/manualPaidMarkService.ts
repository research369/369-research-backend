import { createHash } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { eq, sql } from 'drizzle-orm';
import { orders } from '../drizzle/schema.js';
import { lockOrder, recordOrderAction } from './orderStockReturnService.js';
import { resultRows } from './priorityOrderIntegrity.js';
import { runOrderStatusFinancialTask, transitionOrderStatusInTransaction } from './orderStatusService.js';

export const MARK_PAID_MANUALLY_STATUS_NOT_OPEN = 'ORDER_MARK_PAID_MANUALLY_STATUS_NOT_OPEN';
export const MARK_PAID_MANUALLY_REQUEST_CONFLICT = 'ORDER_MARK_PAID_MANUALLY_REQUEST_CONFLICT';

export type MarkPaidManuallyInput = {
  orderId: string;
  reason: string;
  requestId: string;
  actor: string;
};

const fail = (code: TRPCError['code'], message: string): never => {
  throw new TRPCError({ code, message });
};

/** Stable per-request audit key that fits priority_order_actions.action varchar(32). */
export function markPaidManuallyAction(requestId: string): string {
  return 'mp:' + createHash('sha256').update(requestId.toLowerCase(), 'utf8').digest('hex').slice(0, 29);
}

function parseAudit(reason: string): { requestId?: string; operatorReason?: string } {
  try { return JSON.parse(reason); } catch { return {}; }
}

async function readOrder(db: any, orderId: string) {
  const [order] = await db.select().from(orders).where(eq(orders.orderId, orderId)).limit(1);
  if (!order) fail('NOT_FOUND', 'ORDER_NOT_FOUND');
  return order;
}

/** Database-enforced read-only snapshot. No payment matching, communication or writes. */
export async function markPaidManuallyPreview(db: any, orderId: string) {
  const order = await readOrder(db, orderId);
  const canMarkPaid = order.status === 'offen';
  return {
    orderId,
    status: order.status,
    total: order.total,
    paidAt: order.paidAt,
    canMarkPaid,
    blockingReason: canMarkPaid ? null : MARK_PAID_MANUALLY_STATUS_NOT_OPEN,
    alreadyPaid: order.status === 'bezahlt',
    communicationInitiated: false,
    paymentOrRefundInitiated: false,
  };
}

async function applyMarkPaidManually(db: any, input: MarkPaidManuallyInput) {
  const requestId = input.requestId.toLowerCase();
  const action = markPaidManuallyAction(requestId);
  return db.transaction(async (tx: any) => {
    const order = await lockOrder(tx, input.orderId);
    const [prior] = resultRows(await tx.execute(sql`SELECT action,reason,actor FROM priority_order_actions WHERE order_id=${input.orderId} AND action=${action}`));
    if (prior) {
      const recorded = parseAudit(String(prior.reason ?? ''));
      if (recorded.requestId !== requestId || recorded.operatorReason !== input.reason) fail('CONFLICT', MARK_PAID_MANUALLY_REQUEST_CONFLICT);
      const current = await readOrder(tx, input.orderId);
      if (current.status !== 'bezahlt') fail('PRECONDITION_FAILED', MARK_PAID_MANUALLY_STATUS_NOT_OPEN);
      return { alreadyApplied: true as const, paidAt: current.paidAt, status: current.status };
    }
    if (order.status !== 'offen') fail('PRECONDITION_FAILED', MARK_PAID_MANUALLY_STATUS_NOT_OPEN);
    await transitionOrderStatusInTransaction(tx, { orderId: input.orderId, status: 'bezahlt', actor: input.actor });
    const [paid] = await tx.select({ paidAt: orders.paidAt, status: orders.status }).from(orders).where(eq(orders.orderId, input.orderId)).limit(1);
    await recordOrderAction(tx, input.orderId, action, JSON.stringify({
      version: 1,
      reason: 'manual_paid_marked',
      operatorReason: input.reason,
      requestId,
      oldStatus: order.status,
      newStatus: 'bezahlt',
      oldPaidAt: order.paidAt ? new Date(order.paidAt).toISOString() : null,
      newPaidAt: paid?.paidAt ? new Date(paid.paidAt).toISOString() : null,
      actor: input.actor,
      paymentOrRefundInitiated: false,
      communicationInitiated: false,
    }), input.actor);
    return { alreadyApplied: false as const, paidAt: paid?.paidAt ?? null, status: paid?.status ?? 'bezahlt' };
  });
}

/** Narrow offen→bezahlt assertion. Canonical locks, paidAt and financial tasks stay in the status service. */
export async function markPaidManually(db: any, input: MarkPaidManuallyInput) {
  let applied;
  try {
    applied = await applyMarkPaidManually(db, input);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    if (error instanceof Error && error.message === 'ORDER_NOT_FOUND') fail('NOT_FOUND', 'ORDER_NOT_FOUND');
    throw error;
  }
  const financialRepairRequired = await runOrderStatusFinancialTask(db, input.orderId, 'bezahlt');
  return {
    success: true as const,
    orderId: input.orderId,
    status: 'bezahlt' as const,
    paidAt: applied.paidAt,
    alreadyApplied: applied.alreadyApplied,
    financialRepairRequired,
    emailSent: false as const,
    paymentOrRefundInitiated: false as const,
  };
}
