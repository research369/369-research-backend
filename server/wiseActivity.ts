import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { ENV } from './env.js';
import { euroCents, parseWiseCreated, WISE_PAYMENT_SCOPE as S, type WisePaymentSource, type WiseTransfer } from './wisePaymentSource.js';

export type ActivityCredit = { id: number; cents: number; created: string; payer: string };
export const activityGap = 'activity_missing_transfer';
export type WiseAlert = (key: string, outage: boolean) => Promise<void>;

// Activity amounts are presentation strings. They are hints, never authorization.
// In particular resource.id, not the opaque activity id, identifies a transfer.
export function readActivity(a: any): ActivityCredit | null {
  if (a?.type !== 'TRANSFER' || a.status !== 'COMPLETED') return null;
  const amount = String(a.primaryAmount ?? '').trim();
  if (/^(?:<negative>|-|[\d,.\s]+\s+[A-Z]{3}$)/.test(amount)) return null;
  const match = /^<positive>\+\s*([\d.,\s]+?)\s+([A-Z]{3})<\/positive>$/.exec(amount);
  if (!match) throw Error('wise_activity_format');
  if (match[2] !== 'EUR') return null;
  const number = match[1].replace(/\s/g,'');
  const cents = euroCents(/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(number) ? number.replaceAll(',','') : number);
  const created = parseWiseCreated(a.createdOn);
  const id = Number(a.resource?.id);
  if (!created || !cents || a.resource?.type !== 'TRANSFER' || !Number.isSafeInteger(id) ||
      id < 1 || String(id) !== String(a.resource.id)) throw Error('wise_activity_format');
  return { id, cents, created:created.toISOString(),
    payer:String(a.title ?? '').replace(/<[^>]*>/g,'').replace(/[\p{Cc}\p{Cf}]/gu,'').trim().slice(0,100) };
}

// Fail a malformed row visibly but preserve other complete, independent IDs.
// Ambiguous duplicate IDs, missing pages or a wrong interval invalidate the scan.
class PartialActivities extends Error {
  constructor(readonly credits: ActivityCredit[]) { super('wise_activity_format'); }
}

export async function listActivityCredits(get:(path:string)=>Promise<any>, since:Date, until:Date) {
  const result = new Map<number,ActivityCredit>(), seen = new Set<string>();
  let partial=false;
  const params = new URLSearchParams({ since:since.toISOString(), until:until.toISOString(), size:'100' });
  for (let i=0;i<10;i++) {
    const page = await get('/profiles/'+S.profileId+'/activities?'+params);
    if (!Array.isArray(page?.activities) || page.activities.length>100) throw Error('wise_activity_format');
    for (const raw of page.activities) {
      let credit: ActivityCredit|null;
      try { credit=readActivity(raw); }
      catch { partial=true; continue; }
      if (!credit) continue;
      const created=Date.parse(credit.created);
      if (created<+since || created>+until) throw Error('wise_activity_range');
      const old=result.get(credit.id);
      if (old && (old.cents!==credit.cents || old.created!==credit.created)) throw Error('wise_activity_conflict');
      result.set(credit.id,credit);
    }
    if (page.cursor == null || page.cursor==='') {
      if (partial) throw new PartialActivities([...result.values()]);
      return [...result.values()];
    }
    if (typeof page.cursor!=='string' || seen.has(page.cursor)) break;
    seen.add(page.cursor);
    params.set('nextCursor',page.cursor);
  }
  throw Error('wise_activity_incomplete');
}

// No customer, order or bank details leave the dashboard.
export async function sendWiseAlert(key:string,outage:boolean) {
  if (!ENV.resendApiKey) throw Error('wise_alert_unavailable');
  const res=await fetch('https://api.resend.com/emails',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(4500),
    headers:{Authorization:'Bearer '+ENV.resendApiKey,'Content-Type':'application/json','Idempotency-Key':'wise-watch-'+key},
    body:JSON.stringify({from:'369 Research Shop <noreply@coreversand.de>',
      to:[process.env.WISE_OPERATOR_ALERT_EMAIL || '369peptides@gmail.com'],
      subject:outage?'Wise-Abgleich prüfen':'Wise-Eingang in der WaWi prüfen',
      text:(outage?'Der Wise-Abgleich konnte wiederholt nicht vollständig ausgeführt werden.':
        'Zu einem Wise-Eingang fehlt eine eindeutige Zuordnung. Bitte prüfe die Überweisungsnummer und den Verwendungszweck in Wise.')+
        '\n\nhttps://www.369research.eu/wawi/wise-pruefung'})
  });
  if (!res.ok) throw Error('wise_alert_failed');
}

export async function recordGap(client:PoolClient, credit:ActivityCredit, at:Date) {
  const evidence=JSON.stringify({source:'wise_activity',...credit});
  const hash=createHash('sha256').update(evidence).digest('hex');
  await client.query(`INSERT INTO wise_payment_ledger
    (profile_id,balance_id,transfer_id,amount_cents,currency,transfer_created_at,first_observed_at,
     decision,review_reason,evidence,evidence_sha256,latest_evidence,latest_status)
    VALUES($1,$2,$3,$4,'EUR',$5,$6,'review',$7,$8::jsonb,$9,$8::jsonb,'COMPLETED')
    ON CONFLICT(profile_id,balance_id,transfer_id) DO NOTHING`,
    [S.profileId,S.balanceId,credit.id,credit.cents,credit.created,at,activityGap,evidence,hash]);
}

export function sameCredit(t:WiseTransfer, credit:ActivityCredit) {
  return t.id===credit.id && t.business===S.profileId && t.targetCurrency==='EUR'
    && euroCents(t.targetValue)===credit.cents && t.targetAccount===S.accountId;
}

// Call under the existing single-writer Wise lock. A failed transfer lookup
// never discards the activity. Later full details still use normal admission.
export async function scanActivityCredits(client:PoolClient, source:WisePaymentSource, at:Date,
    cutoff:Date, lookbackDays:number, seen:Map<number,WiseTransfer>, observe:(t:WiseTransfer)=>Promise<void>) {
  if (!source.activities) return;
  const start=new Date(Math.max(+cutoff,+at-lookbackDays*86400000));
  let credits:ActivityCredit[], partial=false;
  try { credits=await source.activities(start,at); }
  catch(e) {
    if (!(e instanceof PartialActivities)) throw e;
    credits=e.credits;
    partial=true;
  }
  const known=await client.query(`SELECT t.id,l.decision,l.review_reason,c.last_detail_at,
      b.transfer_id IS NOT NULL AS baseline
    FROM unnest($1::bigint[]) AS t(id)
    LEFT JOIN wise_payment_ledger l ON l.transfer_id=t.id AND l.profile_id=$2 AND l.balance_id=$3
    LEFT JOIN wise_transfer_baseline b ON b.transfer_id=t.id AND b.profile_id=$2 AND b.balance_id=$3
    LEFT JOIN wise_activity_checks c ON c.transfer_id=t.id`,
    [credits.map(c=>c.id),S.profileId,S.balanceId]);
  const rows=new Map(known.rows.map(r=>[Number(r.id),r]));
  let attempts=0;
  let error=false;
  for (const credit of credits) {
    const row=rows.get(credit.id);
    if (!row || row.baseline || +new Date(credit.created)<+cutoff) continue;
    if (row.decision==='review' && row.review_reason!=='manual_review_rejected') {
      await client.query('INSERT INTO wise_activity_checks(transfer_id) VALUES($1) ON CONFLICT DO NOTHING',[credit.id]);
    }
    if (seen.has(credit.id) || (row.decision && row.review_reason!==activityGap)) continue;
    if (!row.decision) await recordGap(client,credit,at);
    if (row.last_detail_at && +at-Number(row.last_detail_at)<15*60000) continue;
    if (++attempts>4) continue;
    await client.query(`INSERT INTO wise_activity_checks(transfer_id,last_detail_at) VALUES($1,$2)
      ON CONFLICT(transfer_id) DO UPDATE SET last_detail_at=EXCLUDED.last_detail_at`,[credit.id,at]);
    let detail:WiseTransfer;
    try { detail=await source.transfer(credit.id); }
    catch (e) {
      // Wise-to-Wise credits may be visible only on the receiving activity feed.
      if (!(e instanceof Error && e.message==='wise_auth_denied')) error=true;
      continue;
    }
    if (!sameCredit(detail,credit)) { error=true;continue; }
    await observe(detail);
  }
  if (partial) throw Error('wise_activity_format');
  if (error) throw Error('wise_activity_detail_failed');
  await client.query('UPDATE wise_activity_monitor SET last_success_at=$1,last_credit_count=$2 WHERE singleton',[at,credits.length]);
}

export async function notifyWiseReviews(client:PoolClient, at:Date, alert:WiseAlert) {
  // Avoid mailing old queue entries on rollout. Retry failed alerts with the
  // same provider key; a closed item is never selected for a later retry.
  const due=await client.query(`SELECT c.transfer_id FROM wise_activity_checks c
    JOIN wise_payment_ledger l USING(transfer_id) CROSS JOIN wise_activity_monitor m
    WHERE l.decision='review' AND l.review_reason IS DISTINCT FROM 'manual_review_rejected'
      AND l.first_observed_at>=m.started_at AND l.transfer_created_at>=m.started_at
      AND c.notified_at IS NULL
      AND (c.alert_attempt_at IS NULL OR c.alert_attempt_at < $1::timestamptz-interval '5 minutes')
    ORDER BY l.first_observed_at LIMIT 3`,[at]);
  let failed=false;
  for (const row of due.rows) {
    await client.query('UPDATE wise_activity_checks SET alert_attempt_at=$1 WHERE transfer_id=$2',[at,row.transfer_id]);
    try { await alert('review-'+row.transfer_id,false); }
    catch { failed=true; continue; }
    await client.query('UPDATE wise_activity_checks SET notified_at=$1 WHERE transfer_id=$2',[at,row.transfer_id]);
  }
  if (failed) throw Error('wise_alert_failed');
}

export async function recordWiseFailure(client:PoolClient,at:Date,alert?:WiseAlert) {
  const {rows:[row]}=await client.query(`UPDATE wise_activity_monitor SET failure_since=coalesce(failure_since,$1)
    WHERE singleton RETURNING failure_since,last_alert_at`,[at]);
  if (alert && row && +at-Number(row.failure_since)>=5*60000 && !row.last_alert_at) {
    await alert('outage-'+Number(row.failure_since),true);
    await client.query('UPDATE wise_activity_monitor SET last_alert_at=$1 WHERE singleton',[at]);
  }
}
