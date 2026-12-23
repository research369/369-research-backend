import { activityGap, notifyWiseReviews, recordWiseFailure, sameCredit, scanActivityCredits, sendWiseAlert, type WiseAlert } from './wiseActivity.js';
import { createWisePaymentReview, type WiseReviewDecideInput, type WiseReviewOrdersInput } from './wisePaymentReview.js';
export type { WiseReviewItem, WiseReviewOrder, WiseReviewOrdersInput, WiseReviewOrdersResult, WiseReviewPreview, WiseReviewDecision, WiseReviewDecideInput } from './wisePaymentReview.js';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg, { type Pool, type PoolClient } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq, or, sql } from 'drizzle-orm';
import { orders } from '../drizzle/schema.js';
import { getPool } from './db.js';
import { getWiseApiTokenForWorker } from './wisePaymentConfig.js';
import { createWisePaymentSource, euroCents, normalizeWiseOrderReference, parseWiseCreated, wiseTransferReviewReason, WISE_LOOKBACK_DAYS, WISE_PAYMENT_SCOPE, WISE_PENDING_STATUSES, type WisePaymentSource, type WiseTransfer } from './wisePaymentSource.js';
import { transitionOrderStatusInTransaction, runOrderStatusFinancialTask } from './orderStatusService.js';
import { queueOrderTask, resultRows, runOrderTask } from './priorityOrderIntegrity.js';
import { sendPaymentReceiptEmail, type PaymentReceiptSnapshot } from './emailService.js';
import { WISE_PAYMENT_LOCK, wasManualPaidReopened, isOldReopenedPendingTransfer } from './manualPaidReopenService.js';

const S = WISE_PAYMENT_SCOPE;
const LOCK = WISE_PAYMENT_LOCK;
const MAX_RETAINED_DETAILS = 50;
const MAX_TASKS = 50;
const safeErrors = new Set(['wise_activity_check_failed','wise_activity_detail_failed','wise_activity_format','wise_activity_range','wise_activity_incomplete','wise_activity_conflict','wise_alert_failed','wise_alert_unavailable','wise_token_missing','wise_auth_denied','wise_api_failed','wise_invalid_response','wise_response_too_large','wise_scope_validation_failed','wise_transfer_scope_invalid','wise_pagination_incomplete','wise_list_incomplete','wise_list_inconsistent','wise_filter_not_honored','wise_transfer_identity_invalid','wise_retained_pending_limit','wise_busy','wise_database_unavailable','wise_baseline_incomplete','wise_journal_identity_invalid']);
const errorCode = (error: unknown) => error instanceof Error && safeErrors.has(error.message) ? error.message : 'wise_cycle_failed';
async function connectBounded(pool: Pool): Promise<PoolClient> {
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pool.connect().then(client => { if (expired) { client.release(); throw Error('wise_database_unavailable'); } return client; }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { expired = true; reject(Error('wise_database_unavailable')); }, 1000); }),
    ]);
  } finally { clearTimeout(timer); }
}
export interface WisePaymentStatus {
  installed: boolean; enabled: boolean; activatedAt: string | null; baselineComplete: boolean;
  lastScanAt: string | null; lastSuccessAt: string | null; lastError: string | null;
  mode: 'native_api_scan'; intervalSeconds: 60; profileId: number; balanceId: number;
  reviewCount: number; pendingTaskCount: number; communicationReviewCount: number;
  referencePolicy: 'single_order_number_with_optional_vz_and_name';
  warning: string;
}
export interface WiseOpenCatchupMatch { orderId: string; transferId: number }
export interface WiseOpenCatchupResult { orderId: string; transferId: number; decision: string; reason: string | null; amountCents: number | null }
const warning = 'Only standard EUR transfers to the validated own Wise Balance are supported. created is not credit time; paidAt records confirmed observation. Completed activation history is never applied. Pending history uses the documented status filter with a 10-page total cap; older/unknown/missed history requires manual review. Unknown/running receipt tasks are never auto-retried.';
export function createWisePaymentService(options: {
  getPool: () => Promise<Pool | null>; source: WisePaymentSource; now?: () => Date;
  getReadPool?: () => Promise<Pool | null>;
  activityAlert?: WiseAlert;
  sendReceipt?: (snapshot: PaymentReceiptSnapshot) => Promise<any>;
}) {
  const now = options.now ?? (() => new Date());
  let installed = false;
  async function install() {
    if (installed) return;
    const pool = await options.getPool(); if (!pool) throw Error('wise_database_unavailable');
    const client = await connectBounded(pool);
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='5000ms'");
      await client.query(await readFile(new URL('../drizzle/migrations/wise_0041_payment_reconciliation.sql', import.meta.url), 'utf8'));
      await client.query(await readFile(new URL('../drizzle/migrations/wise_0042_manual_review.sql', import.meta.url), 'utf8'));
      await client.query(await readFile(new URL('../drizzle/migrations/wise_0043_activity_monitor.sql', import.meta.url), 'utf8'));
      await client.query('COMMIT'); installed = true;
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  }
  /** Session lock spans bounded Wise I/O, but NOT an open SQL transaction/order
   * lock. Only the dedicated Wise connection is occupied; business readiness and
   * business advisory keys are independent. Multiple replicas use the same key. */
  async function withSession<T>(work: (client: PoolClient, pool: Pool) => Promise<T>): Promise<T> {
    await install();
    const pool = await options.getPool(); if (!pool) throw Error('wise_database_unavailable');
    const client = await connectBounded(pool);
    let locked = false;
    try {
      const result = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked', [LOCK]);
      locked = result.rows[0]?.locked === true;
      if (!locked) throw Error('wise_busy');
      return await work(client, pool);
    } finally {
      let destroy = false;
      if (locked) await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [LOCK]).catch(() => { destroy = true; });
      client.release(destroy);
    }
  }
  /** Order discovery must not compete for the non-waiting Wise writer key.
   * Both page queries share a bounded, database-enforced read-only snapshot. */
  async function withReadSession<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    await install();
    const pool = await (options.getReadPool ?? options.getPool)();
    if (!pool) throw Error('wise_database_unavailable');
    const client = await connectBounded(pool);
    let destroy = false;
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='2000ms'; SET LOCAL idle_in_transaction_session_timeout='4000ms'");
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => { destroy = true; });
      throw error;
    } finally { client.release(destroy); }
  }
  async function snapshotLists(at: Date) {
    const budget = { pages: 0 };
    const recent = await options.source.list(new Date(at.getTime() - WISE_LOOKBACK_DAYS * 86400000), at, false, budget);
    // Explicit pending-only bounded pagination (NOT an unbounded all-history call).
    const pending = await options.source.list(null, at, true, budget);
    const map = new Map<number, WiseTransfer>();
    for (const transfer of [...recent, ...pending]) {
      const created = parseWiseCreated(transfer.created);
      if (!Number.isSafeInteger(transfer.id) || transfer.id <= 0 || transfer.business !== S.profileId || !created || created > at) throw Error('wise_baseline_incomplete');
      map.set(transfer.id, transfer);
    }
    return map;
  }
  async function setEnabled(enabled: boolean) {
    return withSession(async client => {
      const control = (await client.query('SELECT * FROM wise_payment_control WHERE singleton=true')).rows[0];
      if (!enabled) {
        await client.query('UPDATE wise_payment_control SET enabled=false WHERE singleton=true');
        return { enabled: false };
      }
      await options.source.validate();
      if (!control.activated_at) {
        const baseline = await snapshotLists(now());
        const cutoff = now();
        await client.query('BEGIN');
        try {
          await client.query("SET LOCAL lock_timeout='1000ms'; SET LOCAL statement_timeout='5000ms'; SET LOCAL synchronous_commit=on");
          for (const t of baseline.values()) {
            const pending = WISE_PENDING_STATUSES.includes(t.status as any);
            await client.query(`INSERT INTO wise_transfer_baseline(profile_id,balance_id,transfer_id,created_at,initial_status,pending_at_activation,evidence) VALUES($1,$2,$3,$4,$5,$6,$7)`, [S.profileId,S.balanceId,t.id,parseWiseCreated(t.created),t.status,pending,JSON.stringify(t)]);
          }
          await client.query('UPDATE wise_payment_control SET activated_at=$1,baseline_complete=true,enabled=true,last_error=NULL WHERE singleton=true', [cutoff]);
          await client.query('COMMIT');
        } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
      } else {
        if (!control.baseline_complete) throw Error('wise_baseline_incomplete');
        await client.query('UPDATE wise_payment_control SET enabled=true,last_error=NULL WHERE singleton=true');
      }
      return { enabled: true };
    });
  }
  async function observe(client: PoolClient, t: WiseTransfer, account: any, cutoff: Date, at: Date) {
    // Ledger decisions and canonical status transition share ONE commit.
    const db = drizzle(client);
    return db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL lock_timeout='1000ms'`);
      await tx.execute(sql`SET LOCAL statement_timeout='5000ms'`);
      const [existing] = resultRows(await tx.execute(sql`SELECT * FROM wise_payment_ledger WHERE profile_id=${S.profileId} AND balance_id=${S.balanceId} AND transfer_id=${t.id} FOR UPDATE`));
      if (existing?.decision === 'applied') {
        await tx.execute(sql`UPDATE wise_payment_ledger SET latest_evidence=${JSON.stringify(t)}::jsonb,latest_status=${t.status},review_reason=${t.status === 'outgoing_payment_sent' ? existing.review_reason : 'applied_transfer_status_regression_review'} WHERE profile_id=${S.profileId} AND balance_id=${S.balanceId} AND transfer_id=${t.id}`);
        return;
      }
      const [manualResolution] = resultRows(await tx.execute(sql`SELECT 1 FROM wise_payment_review_resolutions WHERE profile_id=${S.profileId} AND balance_id=${S.balanceId} AND transfer_id=${t.id}`));
      if (manualResolution) return;
      // A parser upgrade may retry only a reference-only rejection. Every other
      // review stays sticky; original evidence, activation and order guards remain.
      const referenceOnlyRetry = existing?.decision === 'review' && existing.review_reason === 'invalid_full_reference'
        && normalizeWiseOrderReference(t.details?.reference) !== null;
      const gap = existing?.decision==='review' && existing.review_reason===activityGap
        && existing.evidence?.source==='wise_activity';
      if (existing && existing.decision !== 'pending' && !referenceOnlyRetry && !gap) return;
      if (gap && (!sameCredit(t,existing.evidence) || !parseWiseCreated(t.created))) return;
      const [baseline] = resultRows(await tx.execute(sql`SELECT * FROM wise_transfer_baseline WHERE profile_id=${S.profileId} AND balance_id=${S.balanceId} AND transfer_id=${t.id}`));
      const created = parseWiseCreated(t.created);
      let reason = wiseTransferReviewReason(t, account, at);
      let decision = reason === 'pending_transfer' ? 'pending' : 'review';
      let orderId: string | null = null, total: number | null = null, receipt: PaymentReceiptSnapshot | null = null;
      if (baseline && !baseline.pending_at_activation) { decision = 'baseline_ignored'; reason = 'completed_or_terminal_at_activation'; }
      else if (!created || created > at) { decision = 'review'; reason = 'invalid_or_future_created'; }
      else if (!baseline && created < cutoff) { decision = 'review'; reason = 'new_id_older_than_activation_manual_review'; }
      else if (referenceOnlyRetry && JSON.stringify([t.id,t.business,t.type,t.targetAccount,t.sourceAccount,t.sourceCurrency,t.targetCurrency,euroCents(t.sourceValue),euroCents(t.targetValue),parseWiseCreated(t.created)?.getTime(),t.details?.reference])
        !== JSON.stringify([existing.evidence.id,existing.evidence.business,existing.evidence.type,existing.evidence.targetAccount,existing.evidence.sourceAccount,existing.evidence.sourceCurrency,existing.evidence.targetCurrency,euroCents(existing.evidence.sourceValue),euroCents(existing.evidence.targetValue),parseWiseCreated(existing.evidence.created)?.getTime(),existing.evidence.details?.reference])) {
        decision = 'review'; reason = 'reference_review_evidence_changed';
      }
      else if (baseline?.pending_at_activation && (parseWiseCreated(baseline.evidence.created)?.getTime() !== created.getTime() || euroCents(baseline.evidence.targetValue) !== euroCents(t.targetValue) || baseline.evidence.targetCurrency !== t.targetCurrency || baseline.evidence.details?.reference !== t.details?.reference || baseline.evidence.targetAccount !== t.targetAccount || baseline.evidence.type !== t.type)) {
        decision = 'review'; reason = 'baseline_pending_evidence_changed';
      }
      else if (existing && !gap && (new Date(existing.transfer_created_at).getTime() !== created.getTime() || existing.amount_cents !== String(euroCents(t.targetValue)) || existing.currency !== t.targetCurrency || existing.evidence.details?.reference !== t.details?.reference)) {
        decision = 'review'; reason = 'pending_transfer_evidence_changed';
      } else if (reason === 'pending_transfer' && await isOldReopenedPendingTransfer(tx,t.details?.reference,created)) {
        decision = 'review'; reason = 'manual_paid_reopened';
      } else if (!reason) {
        const reference = normalizeWiseOrderReference(t.details.reference)!;
        // External alias collisions are explicitly ambiguous, never pick one.
        const found = await tx.select().from(orders).where(or(eq(orders.orderId,reference),eq(orders.externalOrderReference,reference))).limit(2).for('update');
        if (found.length !== 1) reason = found.length ? 'ambiguous_order_reference' : 'order_not_found';
        else {
          const order = found[0];
          orderId = order.orderId;
          total = euroCents(order.total);
          const [applied] = resultRows(await tx.execute(sql`SELECT transfer_id FROM wise_payment_ledger WHERE order_id=${orderId} AND decision='applied'`));
          if (applied) reason = 'order_already_has_full_payment';
          else if (order.paidAt) { decision = 'already_paid'; reason = 'order_already_paid_no_receipt'; }
          else if (order.status !== 'offen' || order.shippedAt || order.deliveredAt || order.cancelledAt || order.bunqPaymentId || order.bunqMatchedAt) reason = 'order_not_open_or_payment_marker';
          else if (await wasManualPaidReopened(tx, orderId, created)) reason = 'manual_paid_reopened';
          else if (total === null || total <= 0 || total !== euroCents(t.targetValue)) reason = 'exact_amount_mismatch';
          else if (!['de','en','it'].includes(order.communicationLanguage) || !['369research','peps4pets'].includes(order.storeKey)) reason = 'unsupported_order_language_or_brand';
          else if (order.storeKey === 'peps4pets' && !order.externalOrderReference) reason = 'missing_brand_order_reference';
          else {
            receipt = { orderId,customerFirstName:order.firstName,customerEmail:order.email,communicationLanguage:order.communicationLanguage as any,storeKey:order.storeKey as any,externalOrderReference:order.externalOrderReference,amountCents:total };
            await transitionOrderStatusInTransaction(tx, { orderId, status: 'bezahlt', observedPaidAt: at });
            await queueOrderTask(tx,orderId,'payment_receipt');
            decision = 'applied';
          }
        }
      }
      // A linked activity was only a hint. Preserve it alongside the first
      // authoritative transfer in the same transaction as the guarded transition.
      const evidence = JSON.stringify(gap ? {...t, initialWiseActivity:existing.evidence} : t);
      const hash = createHash('sha256').update(evidence).digest('hex');
      if (gap) {
        await tx.execute(sql`UPDATE wise_payment_ledger SET evidence=${evidence}::jsonb,
          evidence_sha256=${hash},transfer_created_at=${created}
          WHERE profile_id=${S.profileId} AND balance_id=${S.balanceId} AND transfer_id=${t.id}
          AND decision='review' AND review_reason=${activityGap}`);
      }
      const amount = euroCents(t.targetValue);
      await tx.execute(sql`INSERT INTO wise_payment_ledger(profile_id,balance_id,transfer_id,amount_cents,currency,transfer_created_at,first_observed_at,confirmed_observed_at,decision,review_reason,order_id,matched_order_total_cents,receipt_snapshot,evidence,evidence_sha256,latest_evidence,latest_status)
        VALUES(${S.profileId},${S.balanceId},${t.id},${amount},${t.targetCurrency ?? null},${created},${at},${decision === 'applied' ? at : null},${decision},${reason},${orderId},${total},${receipt ? JSON.stringify(receipt) : null}::jsonb,${evidence}::jsonb,${hash},${evidence}::jsonb,${t.status})
        ON CONFLICT(profile_id,balance_id,transfer_id) DO UPDATE SET decision=EXCLUDED.decision,review_reason=EXCLUDED.review_reason,order_id=EXCLUDED.order_id,matched_order_total_cents=EXCLUDED.matched_order_total_cents,receipt_snapshot=EXCLUDED.receipt_snapshot,confirmed_observed_at=EXCLUDED.confirmed_observed_at,latest_evidence=EXCLUDED.latest_evidence,latest_status=EXCLUDED.latest_status`);
    });
  }
  async function reconcileOpenWiseOrdersWithoutReceipt(matches: WiseOpenCatchupMatch[]): Promise<WiseOpenCatchupResult[]> {
    if (!Array.isArray(matches) || matches.length === 0 || matches.length > 20) throw Error('wise_catchup_input_invalid');
    const ordersSeen = new Set<string>(), transfersSeen = new Set<number>();
    for (const match of matches) {
      if (!match || typeof match.orderId !== 'string' || !/^369-[1-9]\d{0,12}$/.test(match.orderId) || !Number.isSafeInteger(match.transferId) || match.transferId <= 0 || ordersSeen.has(match.orderId) || transfersSeen.has(match.transferId)) throw Error('wise_catchup_input_invalid');
      ordersSeen.add(match.orderId); transfersSeen.add(match.transferId);
    }
    return withSession(async client => {
      const at = now(), account = await options.source.account(S.accountId), results: WiseOpenCatchupResult[] = [];
      for (const match of matches) {
        const t = await options.source.transfer(match.transferId), amount = euroCents(t.targetValue);
        if (t.id !== match.transferId) throw Error('wise_catchup_transfer_id_mismatch');
        let result: WiseOpenCatchupResult = { orderId: match.orderId, transferId: match.transferId, decision: 'review', reason: null, amountCents: amount };
        await drizzle(client).transaction(async tx => {
          await tx.execute(sql`SET LOCAL lock_timeout='1000ms'`); await tx.execute(sql`SET LOCAL statement_timeout='5000ms'`);
          const [existing] = resultRows(await tx.execute(sql`SELECT * FROM wise_payment_ledger WHERE profile_id=${S.profileId} AND balance_id=${S.balanceId} AND transfer_id=${t.id} FOR UPDATE`));
          if (existing?.decision === 'applied') {
            if (existing.order_id !== match.orderId) { result.reason = 'reference_mismatch'; return; }
            result = { ...result, decision: 'applied', reason: 'already_applied' }; return;
          }
          const [manualResolution] = resultRows(await tx.execute(sql`SELECT 1 FROM wise_payment_review_resolutions WHERE profile_id=${S.profileId} AND balance_id=${S.balanceId} AND transfer_id=${t.id}`));
          if (manualResolution) { result.reason = 'manual_review_already_resolved'; return; }
          if (existing?.review_reason === 'manual_paid_reopened') { result.reason = 'manual_paid_reopened'; return; }
          let reason = wiseTransferReviewReason(t, account, at), decision = 'review', total: number | null = null, receipt: PaymentReceiptSnapshot | null = null;
          const [baseline] = resultRows(await tx.execute(sql`SELECT evidence FROM wise_transfer_baseline WHERE profile_id=${S.profileId} AND balance_id=${S.balanceId} AND transfer_id=${t.id}`));
          const immutableEvidence = (e: WiseTransfer) => JSON.stringify([parseWiseCreated(e.created)?.getTime(), euroCents(e.targetValue), e.targetCurrency, e.details?.reference, e.targetAccount, e.type, e.business, e.sourceAccount, euroCents(e.sourceValue), e.sourceCurrency]);
          if (!reason && [existing?.evidence, baseline?.evidence].some(e => e && immutableEvidence(e) !== immutableEvidence(t))) reason = 'catchup_transfer_evidence_changed';
          const reference = normalizeWiseOrderReference(t.details?.reference);
          if (!reason && reference !== match.orderId) reason = 'reference_mismatch';
          const found = reason ? [] : await tx.select().from(orders).where(or(eq(orders.orderId, match.orderId),eq(orders.externalOrderReference, match.orderId))).limit(2).for('update');
          if (!reason && (found.length !== 1 || found[0].orderId !== match.orderId)) reason = found.length ? 'ambiguous_order_reference' : 'order_not_found';
          if (!reason) {
            const order = found[0]; total = euroCents(order.total);
            if (order.paidAt) reason = 'order_already_paid_no_receipt';
            else if (order.status !== 'offen' || order.shippedAt || order.deliveredAt || order.cancelledAt || order.bunqPaymentId || order.bunqMatchedAt) reason = 'order_not_open_or_payment_marker';
            else if (await wasManualPaidReopened(tx, order.orderId, parseWiseCreated(t.created))) reason = 'manual_paid_reopened';
            else if (total === null || amount === null || total !== amount) reason = 'exact_amount_mismatch';
            else {
              const [applied] = resultRows(await tx.execute(sql`SELECT transfer_id FROM wise_payment_ledger WHERE order_id=${match.orderId} AND decision='applied'`));
              if (applied) reason = 'order_already_has_full_payment';
              else {
                receipt = { orderId: match.orderId, customerFirstName: order.firstName, customerEmail: order.email, communicationLanguage: order.communicationLanguage as any, storeKey: order.storeKey as any, externalOrderReference: order.externalOrderReference, amountCents: total };
                await transitionOrderStatusInTransaction(tx, { orderId: match.orderId, status: 'bezahlt', observedPaidAt: at });
                decision = 'applied'; reason = 'user_authorized_current_open_silent';
              }
            }
          }
          const evidence = JSON.stringify(t), hash = createHash('sha256').update(evidence).digest('hex'), created = parseWiseCreated(t.created);
          await tx.execute(sql`INSERT INTO wise_payment_ledger(profile_id,balance_id,transfer_id,amount_cents,currency,transfer_created_at,first_observed_at,confirmed_observed_at,decision,review_reason,order_id,matched_order_total_cents,receipt_snapshot,evidence,evidence_sha256,latest_evidence,latest_status)
            VALUES(${S.profileId},${S.balanceId},${t.id},${amount},${t.targetCurrency ?? null},${created},${at},${decision === 'applied' ? at : null},${decision},${reason},${decision === 'applied' ? match.orderId : null},${total},${receipt ? JSON.stringify(receipt) : null}::jsonb,${existing?.evidence ? JSON.stringify(existing.evidence) : evidence}::jsonb,${existing?.evidence_sha256 ?? hash},${evidence}::jsonb,${t.status})
            ON CONFLICT(profile_id,balance_id,transfer_id) DO UPDATE SET decision=EXCLUDED.decision,review_reason=EXCLUDED.review_reason,order_id=EXCLUDED.order_id,matched_order_total_cents=EXCLUDED.matched_order_total_cents,receipt_snapshot=EXCLUDED.receipt_snapshot,confirmed_observed_at=EXCLUDED.confirmed_observed_at,latest_evidence=EXCLUDED.latest_evidence,latest_status=EXCLUDED.latest_status`);
          result = { orderId: match.orderId, transferId: match.transferId, decision, reason, amountCents: amount };
        });
        results.push(result);
      }
      return results;
    });
  }
  async function consumeJournalHints(client: PoolClient, cutoff: Date) {
    const exists = (await client.query("SELECT to_regclass('public.wise_webhook_events') IS NOT NULL AS present")).rows[0].present;
    if (!exists) return;
    const events = (await client.query(`SELECT e.body_sha256,e.raw_body,e.received_at FROM wise_webhook_events e LEFT JOIN wise_payment_journal_consumption c USING(body_sha256) WHERE c.body_sha256 IS NULL AND e.signature_verified=true ORDER BY e.received_at LIMIT 50`)).rows;
    for (const event of events) {
      // Documentation gives transfer_reference such as BNK-1234567, but does NOT
      // guarantee correlation to the numeric /transfers ID. Never strip BNK or
      // mistake incoming UUID / step_id / balance id for a standard transfer id.
      // The native complete API list is authoritative; preserve the signed journal.
      const decision = event.received_at < cutoff ? 'pre_activation_journal_ignored' : 'no_documented_standard_transfer_id';
      await client.query('INSERT INTO wise_payment_journal_consumption(body_sha256,transfer_id,decision) VALUES($1,NULL,$2) ON CONFLICT DO NOTHING',[event.body_sha256,decision]);
    }
  }
  async function recoverTasks(client: PoolClient, pool: Pool, orderId: string | null = null) {
    // Session lock guarantees no other Wise worker still owns these finance tasks.
    // Financial services are idempotent: safe to reclaim an interrupted finance task.
    // NEVER reclaim running/unknown communication tasks.
    await client.query(`UPDATE priority_order_tasks t SET state='pending',updated_at=now() FROM wise_payment_ledger l
      WHERE l.decision='applied' AND l.order_id=t.order_id AND ($1::varchar IS NULL OR t.order_id=$1)
        AND t.task='financial_status_bezahlt' AND t.state='running'`, [orderId]);
    const tasks = (await client.query(`SELECT t.order_id,t.task,l.receipt_snapshot FROM priority_order_tasks t
      JOIN wise_payment_ledger l ON l.order_id=t.order_id AND l.decision='applied'
      WHERE ($1::varchar IS NULL OR t.order_id=$1)
        AND t.state='pending' AND t.task IN ('financial_status_bezahlt','payment_receipt')
      ORDER BY t.updated_at,t.order_id,t.task LIMIT $2`, [orderId, MAX_TASKS])).rows;
    const db = drizzle(pool);
    for (const task of tasks) {
      if (task.task === 'financial_status_bezahlt') await runOrderStatusFinancialTask(db,task.order_id,'bezahlt');
      else await runOrderTask(db,task.order_id,'payment_receipt',() => (options.sendReceipt ?? sendPaymentReceiptEmail)(task.receipt_snapshot),true);
    }
  }
  async function dispatchReviewTasks(orderId: string) {
    return withSession(async (client, pool) => {
      const { enabled, baseline_complete } = (await client.query(
        'SELECT enabled,baseline_complete FROM wise_payment_control WHERE singleton=true',
      )).rows[0];
      if (enabled && baseline_complete) await recoverTasks(client, pool, orderId);
    });
  }
  async function cycle() {
    return withSession(async (client,pool) => {
      const control = (await client.query('SELECT * FROM wise_payment_control WHERE singleton=true')).rows[0];
      if (!control.enabled) return { enabled:false, scanned:0 };
      if (!control.activated_at || !control.baseline_complete) throw Error('wise_baseline_incomplete');
      await client.query('UPDATE wise_payment_control SET last_scan_at=$1 WHERE singleton=true',[now()]);
      try {
        const at = now();
        const map = await snapshotLists(at);
        // Retain known activation pending IDs even after the 14-day list window.
        const retained = (await client.query(`SELECT transfer_id FROM wise_transfer_baseline b WHERE pending_at_activation AND NOT EXISTS(SELECT 1 FROM wise_payment_ledger l WHERE l.profile_id=b.profile_id AND l.balance_id=b.balance_id AND l.transfer_id=b.transfer_id AND l.decision<>'pending') UNION SELECT transfer_id FROM wise_payment_ledger WHERE decision='pending' LIMIT $1`,[MAX_RETAINED_DETAILS+1])).rows;
        const missing = retained.filter(row => !map.has(Number(row.transfer_id)));
        if (retained.length > MAX_RETAINED_DETAILS) throw Error('wise_retained_pending_limit');
        for (const row of missing) map.set(Number(row.transfer_id),await options.source.transfer(Number(row.transfer_id)));
        await consumeJournalHints(client,control.activated_at);
        // Hydrate only the admitted target, once/cycle, before ANY order transaction.
        const account = await options.source.account(S.accountId);
        for (const transfer of map.values()) await observe(client,transfer,account,control.activated_at,at);
        // Standard transfers commit first. Activity failure cannot undo, block
        // or duplicate these payments. Never report a partial scan as healthy.
        if (options.source.activities) {
          try {
            try {
              await scanActivityCredits(client,options.source,at,control.activated_at,WISE_LOOKBACK_DAYS,map,
                t=>observe(client,t,account,control.activated_at,at));
            } finally {
              if (options.activityAlert) await notifyWiseReviews(client,at,options.activityAlert);
            }
            await client.query('UPDATE wise_activity_monitor SET failure_since=NULL,last_alert_at=NULL WHERE singleton AND failure_since IS NOT NULL');
          } catch (e) {
            if (errorCode(e)==='wise_cycle_failed') throw Error('wise_activity_check_failed');
            throw e;
          }
        }
        await client.query('UPDATE wise_payment_control SET last_success_at=$1,last_error=NULL WHERE singleton=true',[now()]);
        return { enabled:true,scanned:map.size };
      } catch (error) {
        await client.query('UPDATE wise_payment_control SET last_error=$1 WHERE singleton=true',[errorCode(error)]).catch(() => {});
        await recordWiseFailure(client,now(),options.activityAlert).catch(()=>console.warn('[Wise] operator alert unavailable'));
        throw Error(errorCode(error));
      } finally {
        // A committed payment survives API outages; pending obligations still drain.
        await recoverTasks(client,pool).catch(() => {});
      }
    });
  }
  async function status(): Promise<WisePaymentStatus> {
    const base: WisePaymentStatus = { installed:false,enabled:false,activatedAt:null,baselineComplete:false,lastScanAt:null,lastSuccessAt:null,lastError:null,mode:'native_api_scan',intervalSeconds:60,profileId:S.profileId,balanceId:S.balanceId,reviewCount:0,pendingTaskCount:0,communicationReviewCount:0,referencePolicy:'single_order_number_with_optional_vz_and_name',warning };
    const pool = await options.getPool(); if (!pool) return {...base,lastError:'wise_database_unavailable'};
    const client = await connectBounded(pool);
    try {
      if (!(await client.query("SELECT to_regclass('public.wise_payment_control') IS NOT NULL AS present")).rows[0].present) return base;
      const c = (await client.query('SELECT * FROM wise_payment_control WHERE singleton=true')).rows[0];
      const counts = (await client.query(`SELECT (SELECT count(*)::int FROM wise_payment_ledger WHERE (decision='review' OR review_reason='applied_transfer_status_regression_review') AND review_reason IS DISTINCT FROM 'manual_review_rejected') AS reviews,(SELECT count(*)::int FROM priority_order_tasks t JOIN wise_payment_ledger l ON l.order_id=t.order_id AND l.decision='applied' WHERE t.state='pending' AND t.task IN ('payment_receipt','financial_status_bezahlt')) AS pending,(SELECT count(*)::int FROM priority_order_tasks t JOIN wise_payment_ledger l ON l.order_id=t.order_id AND l.decision='applied' WHERE t.task='payment_receipt' AND t.state IN ('running','unknown')) AS communication_reviews`)).rows[0];
      const iso = (v: Date | null) => v?.toISOString() ?? null;
      return {...base,installed:true,enabled:c.enabled,activatedAt:iso(c.activated_at),baselineComplete:c.baseline_complete,lastScanAt:iso(c.last_scan_at),lastSuccessAt:iso(c.last_success_at),lastError:c.last_error,reviewCount:counts.reviews,pendingTaskCount:counts.pending,communicationReviewCount:counts.communication_reviews};
    } finally { client.release(); }
  }
  const reviews = createWisePaymentReview({withSession,withReadSession,source:options.source,now});
  return { install,setEnabled,status,cycle,reconcileOpenWiseOrdersWithoutReceipt,dispatchReviewTasks,...reviews };
}

// Separate small native pool: no Wise network wait consumes a business pool slot.
let workerPool: Pool | null = null;
async function getWiseWorkerPool() {
  if (!workerPool) {
    const businessPool = await getPool(); if (!businessPool) return null;
    workerPool = new pg.Pool({ ...businessPool.options,max:2,connectionTimeoutMillis:1000,idleTimeoutMillis:30_000,application_name:'369-wise-payment-worker',statement_timeout:10_000 });
    workerPool.on('error',() => console.warn('[Wise] worker connection unavailable'));
  }
  return workerPool;
}
// Search traffic cannot occupy either of the two reconciliation worker slots.
let reviewReadPool: Pool | null = null;
async function getWiseReviewReadPool() {
  if (!reviewReadPool) {
    const businessPool = await getPool(); if (!businessPool) return null;
    reviewReadPool = new pg.Pool({ ...businessPool.options,max:2,connectionTimeoutMillis:1000,idleTimeoutMillis:30_000,application_name:'369-wise-review-read',statement_timeout:2000 });
    reviewReadPool.on('error',() => console.warn('[Wise] review read connection unavailable'));
  }
  return reviewReadPool;
}
const service = createWisePaymentService({getPool:getWiseWorkerPool,getReadPool:getWiseReviewReadPool,source:createWisePaymentSource(getWiseApiTokenForWorker),activityAlert:sendWiseAlert});
export const installWisePaymentReconciliation = () => service.install();
export const setWisePaymentEnabled = (enabled: boolean) => service.setEnabled(enabled);
export const getWisePaymentStatus = () => service.status();
export const runWisePaymentCycle = () => service.cycle();
export const listWisePaymentReviews = (input: {offset?:number;limit?:number;resolved?:boolean}) => service.reviewList(input);
export const listWisePaymentReviewOrders = (input: WiseReviewOrdersInput) => service.reviewOrders(input);
export const previewWisePaymentReview = (input: {transferId:number;orderId?:string}) => service.reviewPreview(input);
export async function decideWisePaymentReview(input: WiseReviewDecideInput, actor: string) {
  const result = await service.reviewDecide(input, actor);
  if (result.orderId && !result.replayed) {
    // The decision is durable. Start the existing jobs without delaying the
    // response or depending on another Wise fetch. The periodic worker can
    // collect anything left pending if another instance owns the worker lock.
    void service.dispatchReviewTasks(result.orderId).catch(error => {
      if (errorCode(error) !== 'wise_busy') console.warn(`[Wise] review dispatch deferred: ${errorCode(error)}`);
    });
  }
  return result;
}
export const reconcileOpenWiseOrdersWithoutReceipt = (matches: WiseOpenCatchupMatch[]) => service.reconcileOpenWiseOrdersWithoutReceipt(matches);
/** Native Railway process scheduling only. Startup never enables reconciliation.
 * The caller starts this AFTER existing readiness; errors do not affect readiness. */
export function startWisePaymentWorker() {
  let running = false, stopped = false;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try { await runWisePaymentCycle(); }
    catch (error) { if (errorCode(error) !== 'wise_busy') console.warn(`[Wise] ${errorCode(error)}`); }
    finally { running = false; }
  };
  const timer = setInterval(() => { void tick(); },60_000);
  timer.unref(); void tick();
  return () => { stopped = true; clearInterval(timer); };
}
