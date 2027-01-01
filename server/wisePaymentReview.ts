import { activityGap } from './wiseActivity.js';
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq, sql } from 'drizzle-orm';
import { orders } from '../drizzle/schema.js';
import { euroCents, normalizeWiseOrderReference, parseWiseCreated, wiseTransferReviewReason, WISE_PAYMENT_SCOPE as S, type WisePaymentSource, type WiseTransfer } from './wisePaymentSource.js';
import { transitionOrderStatusInTransaction } from './orderStatusService.js';
import { queueOrderTask } from './priorityOrderIntegrity.js';

export type WiseReviewAction = 'confirm' | 'reject' | 'reassign';
export interface WiseReviewItem {
  transferId: number; amountCents: number | null; currency: string | null; reference: string;
  createdAt: string | null; firstObservedAt: string; reason: string; orderId: string | null; decision: string;
  resolution: null | { action: WiseReviewAction; orderId: string | null; actor: string; decidedAt: string };
}
export interface WiseReviewOrder { orderId: string; firstName: string; lastName: string; email: string; totalCents: number | null; status: string; paidAt: string | null; externalOrderReference?: string | null; orderDate?: string | null }
export interface WiseReviewOrdersInput { transferId: number; query?: string; offset?: number; limit?: number }
export interface WiseReviewOrdersResult { orders: WiseReviewOrder[]; total: number; offset: number; limit: number }
export interface WiseReviewPreview { review: WiseReviewItem; candidates: WiseReviewOrder[]; selectedOrder: WiseReviewOrder | null; fingerprint: string; canConfirm: boolean; blockingReason: string | null }
export interface WiseReviewDecideInput { transferId: number; action: WiseReviewAction; orderId?: string; expectedFingerprint: string; idempotencyKey: string; reason: string }
export interface WiseReviewDecision { transferId: number; action: WiseReviewAction; orderId: string | null; decidedAt: string; replayed: boolean }
const iso = (v: any): string | null => v == null ? null : new Date(v).toISOString();
function canonical(v: any): string {
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v) ?? 'null';
}
const hash = (v: any) => createHash('sha256').update(canonical(v)).digest('hex');
const fail = (code: string): never => { throw Error('WISE_REVIEW_' + code); };
function item(r: any): WiseReviewItem {
  const hint = r.evidence?.source==='wise_activity';
  const display = hint ? 'Wise-Gutschrift · '+(r.evidence.payer || 'Absender unbekannt') : r.evidence?.details?.reference;
  return { transferId: Number(r.transfer_id), amountCents: r.amount_cents == null ? null : Number(r.amount_cents), currency: r.currency, reference: typeof display==='string' ? display : '', createdAt: iso(r.transfer_created_at), firstObservedAt: iso(r.first_observed_at)!, reason: r.review_reason===activityGap ? 'Wise zeigt den Eingang ohne Transferdetails. Bitte die Bestellnummer im Wise-Beleg prüfen.' : r.review_reason ?? '', orderId: r.order_id, decision: r.decision, resolution: r.action ? { action: r.action, orderId: r.chosen_order_id, actor: r.actor_username, decidedAt: iso(r.decided_at)! } : null };
}
function reviewOrder(o: any): WiseReviewOrder { return { orderId: o.orderId, firstName: o.firstName, lastName: o.lastName, email: o.email, totalCents: euroCents(o.total), status: o.status, paidAt: iso(o.paidAt), externalOrderReference: o.externalOrderReference ?? null, orderDate: iso(o.orderDate) }; }
const openOrder = `status='offen' AND paid_at IS NULL AND shipped_at IS NULL AND delivered_at IS NULL AND cancelled_at IS NULL AND bunq_payment_id IS NULL AND bunq_matched_at IS NULL`;
// Use a fixed SQL ESCAPE character; user wildcards (including the escape itself)
// are literal data. Backslashes are also literal with ESCAPE '!'.
const containsPattern = (value: string) => '%' + value.replace(/[!%_]/g, '!$&') + '%';
// Historical completed activation IDs and unknown preactivation IDs are not a new manual authorization.
const currentScope = `l.profile_id=82107617 AND l.balance_id=146183881 AND l.decision<>'baseline_ignored' AND c.baseline_complete AND c.activated_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM wise_transfer_baseline b WHERE b.profile_id=l.profile_id AND b.balance_id=l.balance_id AND b.transfer_id=l.transfer_id AND NOT b.pending_at_activation) AND (l.transfer_created_at>=c.activated_at OR EXISTS(SELECT 1 FROM wise_transfer_baseline b WHERE b.profile_id=l.profile_id AND b.balance_id=l.balance_id AND b.transfer_id=l.transfer_id AND b.pending_at_activation))`;
const joins = `FROM wise_payment_ledger l CROSS JOIN wise_payment_control c LEFT JOIN wise_payment_review_resolutions r USING(profile_id,balance_id,transfer_id)`;
const unresolved = `(l.decision='review' OR (l.decision='applied' AND l.review_reason='applied_transfer_status_regression_review'))`;
// Reference association alone may be overridden. All financial/source evidence remains identical.
function immutable(t: WiseTransfer) {
  return { id:t.id, business:t.business, type:t.type, targetAccount:t.targetAccount, sourceAccount:t.sourceAccount, sourceCurrency:t.sourceCurrency, targetCurrency:t.targetCurrency, sourceValue:euroCents(t.sourceValue), targetValue:euroCents(t.targetValue), created:parseWiseCreated(t.created)?.toISOString(), reference:t.details?.reference, rate:t.rate ?? 1, originalTransferId:t.originalTransferId ?? null, originator:t.originator ?? null, hasActiveIssues:t.hasActiveIssues ?? false };
}
export function createWisePaymentReview(options: {
  withSession: <T>(work: (client: PoolClient, pool: Pool) => Promise<T>) => Promise<T>;
  withReadSession: <T>(work: (client: PoolClient) => Promise<T>) => Promise<T>;
  source: WisePaymentSource; now: () => Date;
}) {
  async function reviewList(input: { offset?: number; limit?: number; resolved?: boolean } = {}): Promise<{items: WiseReviewItem[]; total: number; offset: number; limit: number}> {
    const { offset=0, limit=20, resolved=false } = input;
    if (!Number.isSafeInteger(offset) || offset<0 || offset>100000 || !Number.isSafeInteger(limit) || limit<1 || limit>100 || typeof resolved!=='boolean') fail('INPUT_INVALID');
    return options.withSession(async client => {
      const where = `${currentScope} AND ${resolved ? 'r.transfer_id IS NOT NULL' : `((r.transfer_id IS NULL AND l.decision='review') OR (l.decision='applied' AND l.review_reason='applied_transfer_status_regression_review'))`}`;
      const total = Number((await client.query(`SELECT count(*)::int n ${joins} WHERE ${where}`)).rows[0].n);
      const rows = (await client.query(`SELECT l.*,r.action,r.chosen_order_id,r.actor_username,r.decided_at ${joins} WHERE ${where} ORDER BY l.first_observed_at DESC,l.transfer_id DESC LIMIT $1 OFFSET $2`,[limit,offset])).rows;
      return {items:rows.map(item),total,offset,limit};
    });
  }
  async function load(client: PoolClient, transferId: number, lock=false) {
    const r = (await client.query(`SELECT l.*,r.action,r.chosen_order_id,r.actor_username,r.decided_at ${joins} WHERE ${currentScope} AND l.transfer_id=$1 AND (${unresolved} OR r.transfer_id IS NOT NULL) ${lock ? 'FOR UPDATE OF l' : ''}`,[transferId])).rows[0];
    if (!r) fail('NOT_FOUND');
    return r;
  }
  async function reviewOrders(input: WiseReviewOrdersInput): Promise<WiseReviewOrdersResult> {
    const { transferId, offset=0, limit=20, query='' } = input;
    if (!Number.isSafeInteger(transferId) || transferId<=0 || typeof query!=='string' || query.length>100 || /\u0000/.test(query) || !Number.isSafeInteger(offset) || offset<0 || offset>100000 || !Number.isSafeInteger(limit) || limit<1 || limit>50) fail('INPUT_INVALID');
    const text=query.trim();
    return options.withReadSession(async client => {
      // Identical current-review scope, without the reconciliation advisory key.
      // Database-enforced read-only snapshot, no Wise I/O or order locks.
      const r=await load(client,transferId);
      const reference=normalizeWiseOrderReference(r.evidence?.details?.reference) ?? (typeof r.evidence?.details?.reference==='string' ? r.evidence.details.reference.trim() : null);
      const search = `order_id ILIKE $1 ESCAPE '!' OR external_order_reference ILIKE $1 ESCAPE '!' OR email ILIKE $1 ESCAPE '!' OR NOT EXISTS (SELECT 1 FROM unnest($2::text[]) AS token(pattern) WHERE concat_ws(' ',first_name,last_name) NOT ILIKE token.pattern ESCAPE '!')`;
      const where=text ? `(${search})` : openOrder;
      const params=text ? [containsPattern(text),text.split(/\s+/u).map(containsPattern)] : [];
      const total=Number((await client.query(`SELECT count(*)::int n FROM orders WHERE ${where}`,params)).rows[0].n);
      const p=params.length;
      const rows=(await client.query(`SELECT order_id AS "orderId",first_name AS "firstName",last_name AS "lastName",email,total,status,paid_at AS "paidAt",external_order_reference AS "externalOrderReference",order_date AS "orderDate" FROM orders WHERE ${where}
        ORDER BY CASE WHEN total=$${p+1}::numeric/100 THEN 0 ELSE 1 END,
        CASE WHEN order_id=$${p+2} OR external_order_reference=$${p+2} THEN 0 ELSE 1 END,
        order_date DESC,order_id DESC LIMIT $${p+3} OFFSET $${p+4}`,[...params,r.amount_cents,reference,limit,offset])).rows;
      return {orders:rows.map(reviewOrder),total,offset,limit};
    });
  }
  async function explicitSelection(client: PoolClient, value: string) {
    const id=value.trim(), numericId=/^[1-9]\d{0,12}$/.test(id) ? '369-'+id : id;
    // An actual internal ID wins, preserving explicit collision resolution.
    // Otherwise an external alias must resolve uniquely; never fuzzy/first-row.
    const exact=(await client.query('SELECT order_id FROM orders WHERE order_id=$1 OR order_id=$2 ORDER BY CASE WHEN order_id=$1 THEN 0 ELSE 1 END LIMIT 1',[id,numericId])).rows[0];
    if (exact) return {id:exact.order_id as string,ambiguous:false};
    const aliases=(await client.query('SELECT order_id FROM orders WHERE external_order_reference=$1 ORDER BY order_id LIMIT 2',[id])).rows;
    return {id:aliases.length===1 ? aliases[0].order_id as string : undefined,ambiguous:aliases.length>1};
  }
  async function build(client: PoolClient, r: any, t: WiseTransfer, account: any, explicitOrderId?: string, lock=false) {
    const db = drizzle(client), reference = normalizeWiseOrderReference(t.details?.reference), amount = euroCents(t.targetValue);
    const candidates = reference && amount !== null ? (await client.query(`SELECT order_id FROM orders WHERE (order_id=$1 OR external_order_reference=$1) AND total=$2::numeric/100 AND status='offen' AND paid_at IS NULL AND shipped_at IS NULL AND delivered_at IS NULL AND cancelled_at IS NULL AND bunq_payment_id IS NULL AND bunq_matched_at IS NULL ORDER BY order_id LIMIT 20`,[reference,amount])).rows : [];
    const ids = candidates.map((c:any)=>c.order_id);
    // Default selection requires unique exact reference, not just a coincident amount.
    const referenceRows = reference ? (await client.query('SELECT order_id FROM orders WHERE order_id=$1 OR external_order_reference=$1 ORDER BY order_id LIMIT 2',[reference])).rows : [];
    const explicit=explicitOrderId!==undefined ? await explicitSelection(client,explicitOrderId) : null;
    const selectedId = explicit ? explicit.id : (referenceRows.length===1 && ids.includes(referenceRows[0].order_id) ? referenceRows[0].order_id : undefined);
    const selectedRows = selectedId ? await (lock ? db.select().from(orders).where(eq(orders.orderId,selectedId)).for('update') : db.select().from(orders).where(eq(orders.orderId,selectedId))) : [];
    const selected = selectedRows[0] ?? null;
    const all = await Promise.all(ids.map(async(id:string)=>(await db.select().from(orders).where(eq(orders.orderId,id)))[0]));
    let blocked: string | null = null;
    if (r.action) blocked='ALREADY_RESOLVED';
    else if (r.decision==='applied') blocked='APPLIED_READ_ONLY';
    else if (r.evidence?.source==='wise_activity') blocked='SOURCE_ACTIVITY_DETAILS_MISSING';
    else if (t.id !== Number(r.transfer_id)) blocked='TRANSFER_ID_MISMATCH';
    else if (hash(immutable(t)) !== hash(immutable(r.evidence))) blocked='EVIDENCE_CHANGED';
    else if (/evidence_changed/.test(r.review_reason ?? '')) blocked='EVIDENCE_CHANGED';
    else {
      // Replacing only reference for guard evaluation does not replace retained evidence.
      const guard = wiseTransferReviewReason({...t,details:{...t.details,reference:'369-1'}},account,options.now());
      if (guard) blocked='SOURCE_' + guard.toUpperCase();
    }
    const baseline = (await client.query('SELECT * FROM wise_transfer_baseline WHERE profile_id=$1 AND balance_id=$2 AND transfer_id=$3',[S.profileId,S.balanceId,t.id])).rows[0];
    if (!blocked && baseline && hash(immutable(baseline.evidence))!==hash(immutable(t))) blocked='EVIDENCE_CHANGED';
    if (!blocked && explicit?.ambiguous) blocked='ORDER_REFERENCE_AMBIGUOUS';
    if (!blocked && !selected) blocked=explicitOrderId ? 'ORDER_NOT_FOUND' : 'ORDER_SELECTION_REQUIRED';
    if (!blocked && selected) {
      const applied = (await client.query("SELECT transfer_id FROM wise_payment_ledger WHERE order_id=$1 AND decision='applied'",[selected.orderId])).rows[0];
      if (applied) blocked='ORDER_ALREADY_HAS_PAYMENT';
      else if (selected.paidAt || selected.status!=='offen' || selected.shippedAt || selected.deliveredAt || selected.cancelledAt || selected.bunqPaymentId || selected.bunqMatchedAt) blocked='ORDER_NOT_OPEN';
      else if (amount===null || amount<=0 || euroCents(selected.total)!==amount) blocked='EXACT_AMOUNT_MISMATCH';
      else if (!['de','en','it'].includes(selected.communicationLanguage) || !['369research','peps4pets'].includes(selected.storeKey) || (selected.storeKey==='peps4pets'&&!selected.externalOrderReference)) blocked='ORDER_COMMUNICATION_UNSUPPORTED';
    }
    const fingerprint = hash({ledger:r,transfer:t,account,selected,candidates:all,baseline});
    const preview: WiseReviewPreview = {review:item(r),candidates:all.filter(Boolean).map(reviewOrder),selectedOrder:selected ? reviewOrder(selected) : null,fingerprint,canConfirm:!blocked,blockingReason:blocked ? 'WISE_REVIEW_'+blocked : null};
    return {preview,selected};
  }
  async function fresh(transferId: number, row: any) {
    // An activity alone cannot pay even an explicitly selected order. A fresh
    // matching snapshot only enables dismissal after an operator review.
    if (row.review_reason===activityGap && row.evidence?.source==='wise_activity') {
      const when = new Date(row.evidence.created).getTime();
      const credits=await options.source.activities?.(new Date(when-60000),new Date(Math.min(+options.now(),when+60000)));
      const credit=credits?.find(c=>c.id===transferId);
      if (!credit || hash({...credit,source:'wise_activity'})!==hash(row.evidence)) return fail('EVIDENCE_CHANGED');
      return {t:row.evidence as WiseTransfer,account:null};
    }
    if (!Number.isSafeInteger(transferId) || transferId<=0) fail('INPUT_INVALID');
    try { return {t:await options.source.transfer(transferId),account:await options.source.account(S.accountId)}; }
    catch { return fail('SOURCE_UNAVAILABLE'); }
  }
  async function reviewPreview(input: {transferId: number; orderId?: string}): Promise<WiseReviewPreview> {
    if (!Number.isSafeInteger(input.transferId) || input.transferId<=0 || (input.orderId!==undefined && (typeof input.orderId!=='string' || !input.orderId.trim() || input.orderId.length>32))) fail('INPUT_INVALID');
    return options.withSession(async client => {
      const r=await load(client,input.transferId), {t,account}=await fresh(input.transferId,r);
      return (await build(client,r,t,account,input.orderId)).preview;
    });
  }
  async function reviewDecide(input: WiseReviewDecideInput, actor: string): Promise<WiseReviewDecision> {
    if (!actor || actor.length>100 || !['confirm','reject','reassign'].includes(input.action) || !/^[a-f0-9]{64}$/.test(input.expectedFingerprint) || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(input.idempotencyKey) || !input.reason.trim() || input.reason.length>500 || (input.action==='reject'&&input.orderId!==undefined) || (input.action==='reassign'&&!input.orderId)) fail('INPUT_INVALID');
    return options.withSession(async client => {
      const requestPayload={transferId:input.transferId,action:input.action,orderId:input.orderId??null,expectedFingerprint:input.expectedFingerprint,idempotencyKey:input.idempotencyKey.toLowerCase(),reason:input.reason};
      // Recovery confirms an immutable historical result, never reapplies it.
      // Later dispatch, worker updates or a Wise outage must not hide a committed result.
      const previous=(await client.query('SELECT * FROM wise_payment_review_resolutions WHERE idempotency_key=$1',[input.idempotencyKey])).rows[0];
      if (previous) {
        if (previous.actor_username!==actor || canonical(previous.request_payload)!==canonical(requestPayload)) fail('IDEMPOTENCY_CONFLICT');
        return {transferId:input.transferId,action:previous.action,orderId:previous.chosen_order_id,decidedAt:iso(previous.decided_at)!,replayed:true};
      }
      // First-time decisions still fetch fresh evidence before any transaction/order lock.
      const {t,account}=await fresh(input.transferId,await load(client,input.transferId));
      await client.query('BEGIN');
      try {
        await client.query("SET LOCAL lock_timeout='1000ms'; SET LOCAL statement_timeout='5000ms'; SET LOCAL synchronous_commit=on");
        const r=await load(client,input.transferId,true);
        if (r.action) fail('ALREADY_RESOLVED');
        if (r.decision==='applied') fail('APPLIED_READ_ONLY');
        const {preview,selected}=await build(client,r,t,account,input.action==='reject'?undefined:input.orderId,true);
        if (preview.fingerprint!==input.expectedFingerprint) fail('STALE_FINGERPRINT');
        if (input.action!=='reject' && !preview.canConfirm) throw Error(preview.blockingReason!);
        const at=options.now(), orderId=input.action==='reject' ? null : selected!.orderId;
        if (orderId) {
          const o=selected!;
          {
            const tx=drizzle(client);
            await transitionOrderStatusInTransaction(tx,{orderId,status:'bezahlt',observedPaidAt:at});
            await queueOrderTask(tx,orderId,'payment_receipt');
            const receipt={orderId,customerFirstName:o.firstName,customerEmail:o.email,communicationLanguage:o.communicationLanguage,storeKey:o.storeKey,externalOrderReference:o.externalOrderReference,amountCents:euroCents(o.total)};
            await tx.execute(sql`UPDATE wise_payment_ledger SET decision='applied',review_reason='manual_review_confirmed',order_id=${orderId},matched_order_total_cents=${euroCents(o.total)},receipt_snapshot=${JSON.stringify(receipt)}::jsonb,confirmed_observed_at=${at},latest_evidence=${JSON.stringify(t)}::jsonb,latest_status=${t.status} WHERE profile_id=${S.profileId} AND balance_id=${S.balanceId} AND transfer_id=${input.transferId}`);
          }
        } else {
          await client.query("UPDATE wise_payment_ledger SET review_reason='manual_review_rejected' WHERE profile_id=$1 AND balance_id=$2 AND transfer_id=$3",[S.profileId,S.balanceId,input.transferId]);
        }
        const postOrder=selected ? (await drizzle(client).select().from(orders).where(eq(orders.orderId,selected.orderId)))[0] : null;
        const postLedger=(await client.query('SELECT * FROM wise_payment_ledger WHERE profile_id=$1 AND balance_id=$2 AND transfer_id=$3',[S.profileId,S.balanceId,input.transferId])).rows[0];
        await client.query(`INSERT INTO wise_payment_review_resolutions(profile_id,balance_id,transfer_id,idempotency_key,actor_username,previous_reason,chosen_order_id,action,decided_at,reason,evidence_fingerprint,original_evidence,original_evidence_sha256,decision_evidence,request_payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14::jsonb,$15::jsonb)`,[S.profileId,S.balanceId,input.transferId,input.idempotencyKey,actor,r.review_reason??'',orderId,input.action,at,input.reason,input.expectedFingerprint,JSON.stringify(r.evidence),r.evidence_sha256,JSON.stringify({transfer:t,account,postOrder,postLedger}),JSON.stringify(requestPayload)]);
        await client.query('COMMIT');
        return {transferId:input.transferId,action:input.action,orderId,decidedAt:at.toISOString(),replayed:false};
      } catch(error) { await client.query('ROLLBACK').catch(()=>{}); throw error; }
    });
  }
  return {reviewList,reviewOrders,reviewPreview,reviewDecide};
}
