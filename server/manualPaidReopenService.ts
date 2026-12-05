import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { resultRows } from './priorityOrderIntegrity.js';
import { createPartnerCreditTransactionQueryClient } from './partnerCreditTransactionQuery.js';
import { syncKwkAccountCache } from './kwkService.js';
import { normalizeWiseOrderReference } from './wisePaymentSource.js';

export const WISE_PAYMENT_LOCK = '369:wise-payment-reconciliation:v1';
const compensationPrefix = 'Manual paid reopen compensation: ';
const fail = (reason: string): never => { throw Error('ORDER_MANUAL_PAID_REOPEN_' + reason); };
/** Acquire BEFORE the order lock: Wise writers lock ledger -> order. Sharing their
 * session key transactionally prevents inverted locks and partially observed repair.
 * Wise is optional/lazy; this does not install anything or require a new migration. */
export async function lockManualPaidReopen(tx: any) {
  const [schema] = resultRows(await tx.execute(sql`SELECT to_regclass('public.wise_payment_ledger') IS NOT NULL AS wise`));
  if (schema?.wise) await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${WISE_PAYMENT_LOCK},0))`);
  return schema?.wise === true;
}

/** Restore only simple, unspent referral earnings. Original bookings are retained;
 * an additive negative correction + new pending entry undo the release, NOT the
 * checkout redemption. Repayment can release that pending entry exactly once. */
async function compensateManualKwkRelease(tx: any, orderId: string, action: string, actor: string, preview = false) {
  const client = createPartnerCreditTransactionQueryClient(query => tx.execute(query));
  const lock = preview ? '' : ' FOR UPDATE';
  if (!preview) await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`kwk-order:${orderId}`]);
  const entries = (await client.query('SELECT * FROM kwk_ledger WHERE order_id=$1 ORDER BY id'+lock, [orderId])).rows;
  const earnings = entries.filter(e => e.type !== 'redeemed');
  if (!earnings.length) return null;
  if (earnings.some(e => !['pending_credit','credit_released','manual_correction'].includes(e.type)
    || (e.type === 'manual_correction' && (!String(e.note).startsWith(compensationPrefix) || e.status !== 'confirmed'))
    || (e.type !== 'manual_correction' && (!Number.isFinite(Number(e.amount)) || Number(e.amount) < 0))
    || (e.type === 'credit_released' && e.status !== 'confirmed')
    || (e.type === 'pending_credit' && !['pending','confirmed'].includes(e.status)))) fail('KWK_HISTORY_REVIEW_REQUIRED');
  const owners = [...new Set(earnings.map(e => Number(e.kwk_id)))];
  const referrals = (await client.query('SELECT * FROM kwk_referrals WHERE order_id=$1'+lock, [orderId])).rows;
  if (owners.length !== 1 || referrals.some(r => Number(r.kwk_id) !== owners[0] || !['pending','confirmed'].includes(r.status))) fail('KWK_OWNER_REVIEW_REQUIRED');
  const pending = earnings.filter(e => e.type === 'pending_credit' && e.status === 'pending');
  const released = earnings.filter(e => e.type === 'credit_released');
  const cents = (value: unknown) => Math.round(Number(value) * 100);
  const net = earnings.filter(e => ['credit_released','manual_correction'].includes(e.type)).reduce((sum,e) => sum + cents(e.amount), 0);
  if (!Number.isSafeInteger(net) || net < 0 || pending.length > 1 || (pending.length && net !== 0)) fail('KWK_HISTORY_REVIEW_REQUIRED');
  const corrections = earnings.filter(e => e.type === 'manual_correction');
  const confirmedPending = earnings.filter(e => e.type === 'pending_credit' && e.status === 'confirmed');
  if (released.length !== confirmedPending.length
    || (released.length && corrections.length !== released.length - (net > 0 ? 1 : 0))
    || (released.length && net === 0 && pending.length !== 1)
    || corrections.some(e => !Number.isFinite(Number(e.amount)) || Number(e.amount) >= 0)) fail('KWK_HISTORY_REVIEW_REQUIRED');
  if (!net) return null; // pending-only credit remains pending, no synthetic effects
  const originals = earnings.filter(e => e.type === 'pending_credit');
  if (pending.length || !released.length || !originals.length
    || [...released,...originals].some(e => cents(e.amount) !== net)
    || earnings.filter(e => e.type === 'manual_correction').some(e => cents(e.amount) !== -net)) fail('KWK_HISTORY_REVIEW_REQUIRED');
  const kwkId = owners[0];
  const account = (await client.query('SELECT id FROM kwk_accounts WHERE id=$1'+lock, [kwkId])).rows[0];
  if (!account) fail('KWK_OWNER_REVIEW_REQUIRED');
  const balance = (await client.query(`SELECT COALESCE(SUM(amount),0) available FROM kwk_ledger
    WHERE kwk_id=$1 AND type IN ('credit_released','redeemed','cancelled','refund','manual_correction') AND status='confirmed'`, [kwkId])).rows[0];
  if (cents(balance.available) < net) fail('KWK_CREDIT_ALREADY_SPENT_REVIEW_REQUIRED');
  if (preview) return {kwkId,amountCents:net,originalReleaseIds:released.map(e => e.id)};
  const correction = (await client.query(`INSERT INTO kwk_ledger(kwk_id,order_id,amount,type,status,note,created_by)
    VALUES($1,$2,$3,'manual_correction','confirmed',$4,$5) RETURNING id`, [kwkId,orderId,(-net/100).toFixed(2),compensationPrefix+action,actor])).rows[0];
  const restored = (await client.query(`INSERT INTO kwk_ledger(kwk_id,order_id,amount,type,status,note,created_by)
    VALUES($1,$2,$3,'pending_credit','pending',$4,$5) RETURNING id`, [kwkId,orderId,(net/100).toFixed(2),'Manual paid reopen pending: '+action,actor])).rows[0];
  await client.query("UPDATE kwk_referrals SET status='pending' WHERE order_id=$1 AND status='confirmed'", [orderId]);
  await syncKwkAccountCache(kwkId,client);
  return { kwkId,amountCents:net,originalReleaseIds:released.map(e => e.id),correctionId:correction.id,pendingId:restored.id };
}

/** Caller owns Wise writer key (if installed) and canonical order row lock. */
export async function clearManualPaidAssertion(tx: any, order: any, actor: string, wiseInstalled: boolean, options: {preview?:boolean;reason?:string;correctionOnly?:boolean} = {}) {
  // Real payment evidence remains protected even if paidAt is inconsistently NULL.
  if (order.bunqPaymentId != null || order.bunqMatchedAt != null) fail('BANK_PAYMENT_REVIEW_REQUIRED');
  let resolutionsInstalled = false;
  if (wiseInstalled) {
    const [applied] = resultRows(await tx.execute(sql`SELECT 1 FROM wise_payment_ledger WHERE order_id=${order.orderId} AND decision='applied' LIMIT 1`));
    if (applied) fail('WISE_APPLIED_PAYMENT_REVIEW_REQUIRED');
    const [schema] = resultRows(await tx.execute(sql`SELECT to_regclass('public.wise_payment_review_resolutions') IS NOT NULL AS present`));
    resolutionsInstalled = schema?.present === true;
    if (resolutionsInstalled && resultRows(await tx.execute(sql`SELECT 1 FROM wise_payment_review_resolutions WHERE chosen_order_id=${order.orderId} AND action <> 'reject' LIMIT 1`)).length) fail('WISE_RESOLVED_PAYMENT_REVIEW_REQUIRED');
  }
  // The explicit correction endpoint is not a generic status-reopen privilege.
  if (options.correctionOnly && !['offen','bezahlt'].includes(order.status)) fail('FULFILMENT_REVIEW_REQUIRED');
  if (!order.paidAt) return false; // ordinary unpaid transitions retain their baseline behavior
  if (order.packedAt || order.shippedAt || order.deliveredAt || order.cancelledAt
    || !['offen','bezahlt'].includes(order.status) || order.packingPhotoAt || order.packingPhotoUrl
    || order.shippingLabelUrl || order.shippingLabelContent || order.trackingNumber) fail('FULFILMENT_REVIEW_REQUIRED');
  for (const table of ['dhl_label_generations','packing_photo_history']) {
    const [present] = resultRows(await tx.execute(sql`SELECT to_regclass(${table}) IS NOT NULL AS present`));
    if (present?.present) {
      const query = table === 'dhl_label_generations'
        ? sql`SELECT 1 FROM dhl_label_generations WHERE order_id=${order.orderId} AND state <> 'create_rejected' LIMIT 1`
        : sql`SELECT 1 FROM packing_photo_history WHERE order_id=${order.orderId} LIMIT 1`;
      if (resultRows(await tx.execute(query)).length) fail('FULFILMENT_HISTORY_REVIEW_REQUIRED');
    }
  }
  const tasks = resultRows(await tx.execute(sql`SELECT task,state FROM priority_order_tasks WHERE order_id=${order.orderId} ${options.preview ? sql`` : sql`FOR UPDATE`}`));
  if (tasks.some(t => t.task.startsWith('financial_status_') && t.state === 'running')) fail('FINANCIAL_TASK_RUNNING_RETRY');
  if (tasks.some(t => ['payment_receipt','financial_cancellation'].includes(t.task))) fail('PAYMENT_HISTORY_REVIEW_REQUIRED');
  const [crm] = resultRows(await tx.execute(sql`SELECT to_regclass('customer_communications') IS NOT NULL AS present`));
  if (crm?.present && resultRows(await tx.execute(sql`SELECT 1 FROM customer_communications WHERE idempotency_key=${'payment-receipt-'+order.orderId} LIMIT 1`)).length) fail('PAYMENT_HISTORY_REVIEW_REQUIRED');
  const partner = resultRows(await tx.execute(sql`SELECT type,amount,status FROM partner_transactions WHERE order_id=${order.orderId} ${options.preview ? sql`` : sql`FOR UPDATE`}`));
  // Checkout credit is a real payment instrument; retain it, never cancel it.
  if (partner.some(e => e.type !== 'einloesung' || e.status !== 'normal' || !(Number(e.amount) < 0))) fail('PARTNER_BOOKING_REVIEW_REQUIRED');
  const action = 'reopen:'+randomUUID().replaceAll('-','').slice(0,24);
  const kwk = await compensateManualKwkRelease(tx,order.orderId,action,actor,options.preview);
  if (options.preview) return true;
  const moved: any[] = [];
  if (wiseInstalled) {
    // Only unresolved already_paid observations. Applied/history/resolutions are never erased.
    const resolutionGuard = resolutionsInstalled
      ? sql`AND NOT EXISTS(SELECT 1 FROM wise_payment_review_resolutions r WHERE r.profile_id=l.profile_id AND r.balance_id=l.balance_id AND r.transfer_id=l.transfer_id)` : sql``;
    moved.push(...resultRows(await tx.execute(sql`UPDATE wise_payment_ledger l SET decision='review',review_reason='manual_paid_reopened'
      WHERE l.order_id=${order.orderId} AND l.decision='already_paid' ${resolutionGuard} RETURNING transfer_id,profile_id,balance_id`)));
    // Pending rows may not yet carry order_id. Only a unique exact parsed
    // reference to this order establishes association; never guess by name/amount.
    const pending = resultRows(await tx.execute(sql`SELECT * FROM wise_payment_ledger WHERE decision='pending' FOR UPDATE`));
    for (const row of pending) {
      const reference = normalizeWiseOrderReference(row.evidence?.details?.reference);
      if (!reference) continue;
      const found = resultRows(await tx.execute(sql`SELECT order_id FROM orders WHERE order_id=${reference} OR external_order_reference=${reference} LIMIT 2`));
      if (found.length !== 1 || found[0].order_id !== order.orderId) continue;
      moved.push(...resultRows(await tx.execute(sql`UPDATE wise_payment_ledger l SET decision='review',review_reason='manual_paid_reopened'
        WHERE l.profile_id=${row.profile_id} AND l.balance_id=${row.balance_id} AND l.transfer_id=${row.transfer_id} AND l.decision='pending' ${resolutionGuard} RETURNING transfer_id,profile_id,balance_id`)));
    }
  }
  await tx.execute(sql`UPDATE priority_order_tasks SET state='done',updated_at=now()
    WHERE order_id=${order.orderId} AND task LIKE 'financial_status_%' AND state <> 'done'`);
  // now() is transaction START (potentially before a long writer-lock wait).
  // The correction cutoff must reflect the actual locked correction instead.
  const [clock] = resultRows(await tx.execute(sql`SELECT clock_timestamp() AS reopened_at`));
  const reopenedAt = new Date(clock.reopened_at);
  await tx.execute(sql`INSERT INTO priority_order_actions(order_id,action,reason,actor,stock_units,created_at)
    VALUES(${order.orderId},${action},${JSON.stringify({version:1,reason:'manual_paid_reopened',operatorReason:options.reason ?? 'Normal admin status correction to open',reopenedAt:reopenedAt.toISOString(),oldStatus:order.status,newStatus:'offen',oldPaidAt:new Date(order.paidAt).toISOString(),newPaidAt:null,actor,financialTasks:tasks,kwkCompensation:kwk,wiseTransfersMovedToReview:moved,paymentOrRefundInitiated:false,communicationInitiated:false})},${actor},0,${reopenedAt})`);
  return true;
}

/** Only transfers created before a correction require explicit review. Truly new
 * incoming transfers retain normal automation. Wise created is NOT creditedTime. */
export async function wasManualPaidReopened(tx: any, orderId: string, transferCreatedAt: Date | null) {
  if (!transferCreatedAt) return false;
  return resultRows(await tx.execute(sql`SELECT 1 FROM priority_order_actions WHERE order_id=${orderId} AND action LIKE 'reopen:%' AND created_at >= ${transferCreatedAt} LIMIT 1`)).length > 0;
}

export async function isOldReopenedPendingTransfer(tx: any, referenceValue: unknown, created: Date | null) {
  const reference = normalizeWiseOrderReference(referenceValue);
  if (!reference) return false;
  const found = resultRows(await tx.execute(sql`SELECT order_id FROM orders WHERE order_id=${reference} OR external_order_reference=${reference} LIMIT 2`));
  return found.length === 1 && await wasManualPaidReopened(tx,found[0].order_id,created);
}

/** Run only inside withReadOnlyDatabase: stable snapshot, no install, row locks,
 * advisory locks, API calls or secrets/raw communication bodies. */
export async function manualPaidReopenPreview(db: any, orderId: string) {
  const [order] = resultRows(await db.execute(sql`SELECT * FROM orders WHERE order_id=${orderId}`));
  if (!order) throw Error('ORDER_NOT_FOUND');
  const [schemas] = resultRows(await db.execute(sql`SELECT
    to_regclass('public.wise_payment_ledger') IS NOT NULL AS wise,
    to_regclass('public.wise_payment_review_resolutions') IS NOT NULL AS resolutions,
    to_regclass('customer_communications') IS NOT NULL AS communications`));
  const wiseLedger = schemas.wise ? resultRows(await db.execute(sql`SELECT profile_id,balance_id,transfer_id,order_id,decision,review_reason,amount_cents,currency,transfer_created_at,first_observed_at,confirmed_observed_at,evidence_sha256,
    evidence->>'id' AS evidence_transfer_id,evidence->>'status' AS evidence_status,evidence->'details'->>'reference' AS evidence_reference,evidence->>'created' AS evidence_created,evidence->>'type' AS evidence_type,
    evidence->>'targetCurrency' AS evidence_target_currency,evidence->>'targetValue' AS evidence_target_value,
    receipt_snapshot IS NOT NULL AS has_receipt_snapshot
    FROM wise_payment_ledger WHERE order_id=${orderId}
      OR position(${orderId} in (evidence->'details'->>'reference')) > 0
      OR position(${orderId.replace(/^369-/,'')} in (evidence->'details'->>'reference')) > 0
      OR (${order.external_order_reference ?? null}::text IS NOT NULL AND position(${order.external_order_reference ?? null} in (evidence->'details'->>'reference')) > 0)
    ORDER BY transfer_id`)).filter(r => r.order_id === orderId
      || (normalizeWiseOrderReference(r.evidence_reference) !== null && [orderId,order.external_order_reference].includes(normalizeWiseOrderReference(r.evidence_reference)))) : [];
  const transferIds = wiseLedger.map(r => sql`${r.transfer_id}`);
  const wiseResolutions = schemas.resolutions ? resultRows(await db.execute(sql`SELECT transfer_id,action,chosen_order_id,actor_username,decided_at,previous_reason,reason,evidence_fingerprint,original_evidence_sha256 FROM wise_payment_review_resolutions
    WHERE chosen_order_id=${orderId} ${transferIds.length ? sql`OR transfer_id IN (${sql.join(transferIds,sql`,`)})` : sql``} ORDER BY transfer_id`)) : [];
  const [wiseControl] = schemas.wise ? resultRows(await db.execute(sql`SELECT enabled,activated_at,baseline_complete FROM wise_payment_control WHERE singleton=true`)) : [];
  const wiseBaseline = schemas.wise && transferIds.length ? resultRows(await db.execute(sql`SELECT transfer_id,created_at,initial_status,pending_at_activation FROM wise_transfer_baseline WHERE transfer_id IN (${sql.join(transferIds,sql`,`)}) ORDER BY transfer_id`)) : [];
  const financialTasks = resultRows(await db.execute(sql`SELECT task,state,updated_at FROM priority_order_tasks WHERE order_id=${orderId} ORDER BY task`));
  const partnerEntries = resultRows(await db.execute(sql`SELECT id,partner_id,type,amount,status FROM partner_transactions WHERE order_id=${orderId} ORDER BY id`));
  const kwkEntries = resultRows(await db.execute(sql`SELECT id,kwk_id,type,amount,status,note,created_by,created_at FROM kwk_ledger WHERE order_id=${orderId} ORDER BY id`));
  const kwkReferrals = resultRows(await db.execute(sql`SELECT id,kwk_id,status,commission_amount FROM kwk_referrals WHERE order_id=${orderId}`));
  const receipts = schemas.communications ? resultRows(await db.execute(sql`SELECT id,status,idempotency_key,created_at FROM customer_communications WHERE idempotency_key=${'payment-receipt-'+orderId} ORDER BY id`)) : [];
  const audits = resultRows(await db.execute(sql`SELECT action,actor,reason,created_at FROM priority_order_actions WHERE order_id=${orderId} AND action LIKE 'reopen:%' ORDER BY created_at,action`));
  // Convert only the order model's own persisted markers for the canonical guard.
  const model = {orderId,status:order.status,paidAt:order.paid_at,bunqPaymentId:order.bunq_payment_id,bunqMatchedAt:order.bunq_matched_at,
    packedAt:order.packed_at,shippedAt:order.shipped_at,deliveredAt:order.delivered_at,cancelledAt:order.cancelled_at,
    packingPhotoAt:order.packing_photo_at,packingPhotoUrl:order.packing_photo_url,shippingLabelUrl:order.shipping_label_url,
    shippingLabelContent:order.shipping_label_content,trackingNumber:order.tracking_number};
  let blockingReason: string | null = null;
  try { await clearManualPaidAssertion(db,model,'preview',schemas.wise,{preview:true,correctionOnly:true}); }
  catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (!message.startsWith('ORDER_MANUAL_PAID_REOPEN_')) throw error;
    blockingReason = message;
  }
  return {orderId,status:order.status,total:order.total,paidAt:order.paid_at,
    markers:{bunqPaymentId:order.bunq_payment_id,bunqMatchedAt:order.bunq_matched_at,packedAt:order.packed_at,shippedAt:order.shipped_at,deliveredAt:order.delivered_at,cancelledAt:order.cancelled_at},
    canReopen:!blockingReason,blockingReason,alreadyOpenUnpaid:order.status==='offen'&&!order.paid_at,
    installed:{wise:schemas.wise,resolutions:schemas.resolutions},wiseControl:wiseControl ?? null,wiseBaseline,wiseLedger,wiseResolutions,financialTasks,partnerEntries,kwkEntries,kwkReferrals,receipts,audits,
    counts:{wiseLedger:wiseLedger.length,wiseResolutions:wiseResolutions.length,partnerEntries:partnerEntries.length,kwkEntries:kwkEntries.length,kwkReferrals:kwkReferrals.length,receipts:receipts.length},
    communicationInitiated:false,paymentOrRefundInitiated:false};
}
