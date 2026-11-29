// NOT wired to WaWi or checkout. Trusted, explicit nonproduction candidate.
import { createHmac, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const S='rpp_commission_outbox_v1';
const ID=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const fail=code=>{throw Object.assign(new Error(code),{code});};
function id(x) { if(typeof x!=='string'||!ID.test(x)) fail('INVALID_ID'); return x; }
function instant(x) { if(typeof x!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(x)||x.slice(0,4)<'0001'||x.slice(0,4)>'9998'||!Number.isFinite(Date.parse(x))||new Date(x).toISOString()!==x) fail('INVALID_INSTANT'); return x; }
function shape(x,keys) { if(!x||typeof x!=='object'||Array.isArray(x)||Object.getPrototypeOf(x)!==Object.prototype||!isDeepStrictEqual(Object.keys(x).sort(),[...keys].sort())) fail('INVALID_FIELDS'); }
function amount(x,max=1_000_000_000_000) { if(!Number.isSafeInteger(x)||Object.is(x,-0)||x<0||x>max) fail('INVALID_CENTS'); }

// Mirrors ingress v1's wire contract. This validates structure, NOT truth of facts.
export function parseCommissionBody(body) {
  if(!Buffer.isBuffer(body)||body.length<2||body.length>32768) fail('INVALID_BODY');
  let text,v;
  try { text=new TextDecoder('utf-8',{fatal:true}).decode(body); v=JSON.parse(text); } catch { fail('INVALID_JSON'); }
  if(JSON.stringify(v)!==text) fail('NONCANONICAL_JSON');
  shape(v,['version','eventId','type','storeId','orderId','occurredAt','data']);
  if(v.version!==1) fail('UNSUPPORTED_VERSION');
  id(v.eventId); id(v.storeId); id(v.orderId); instant(v.occurredAt);
  const d=v.data;
  switch(v.type) {
    case 'order.created':
      shape(d,['currency','productGrossCents','productDiscountCents','shippingCents','creditTenderCents','buyerRef','voucherInvolved','promotions']);
      if(d.currency!=='EUR'||d.voucherInvolved!==false) fail('UNSUPPORTED_ORDER');
      for(const x of [d.productGrossCents,d.productDiscountCents,d.shippingCents,d.creditTenderCents]) amount(x);
      id(d.buyerRef);
      if(d.productDiscountCents>d.productGrossCents||d.creditTenderCents>d.productGrossCents-d.productDiscountCents+d.shippingCents) fail('INVALID_TOTALS');
      if(!Array.isArray(d.promotions)||d.promotions.length>20) fail('INVALID_PROMOTIONS');
      for(const p of d.promotions) {
        shape(p,['id','kind','rateBps','startsAt','endsAt','applied']); id(p.id);
        if(p.kind!=='company'||!Number.isInteger(p.rateBps)||p.rateBps<0||p.rateBps>10000||typeof p.applied!=='boolean') fail('INVALID_PROMOTION');
        instant(p.startsAt); instant(p.endsAt); if(p.startsAt>=p.endsAt) fail('INVALID_PROMOTION');
      }
      break;
    case 'payment.confirmed':
      shape(d,['confirmation','paymentId','totalPaidCents']); id(d.paymentId); amount(d.totalPaidCents,2_000_000_000_000);
      if(d.confirmation!=='complete') fail('UNSUPPORTED_PARTIAL_MILESTONE'); break;
    case 'shipment.confirmed':
      shape(d,['confirmation','shipmentId']); id(d.shipmentId);
      if(d.confirmation!=='complete') fail('UNSUPPORTED_PARTIAL_MILESTONE'); break;
    case 'refund.confirmed':
      shape(d,['refundId','productRefundCents']); id(d.refundId); amount(d.productRefundCents); if(!d.productRefundCents) fail('INVALID_REFUND'); break;
    case 'order.cancelled':
      shape(d,['cancellationId','remainingProductCents']); id(d.cancellationId); amount(d.remainingProductCents); break;
    default: fail('UNSUPPORTED_EVENT');
  }
  return {v,text};
}
function scopeConfig(scope,source) {
  if(!scope||typeof scope!=='object') fail('INVALID_CONFIG');
  return [id(scope.tenantId),id(scope.brandId),id(source)];
}
export function signature(secret,scope,source,timestamp,body) {
  const sc=scopeConfig(scope,source); instant(timestamp);
  if(!Buffer.isBuffer(secret)||secret.length<32||!Buffer.isBuffer(body)) fail('INVALID_CONFIG');
  return createHmac('sha256',secret).update(JSON.stringify(['rpp-commission-ingress-v1',...sc,timestamp])+'\n').update(body).digest('hex');
}

/** The caller MUST supply the same active READ COMMITTED transaction as the
 * authoritative domain change, under its locks. No I/O or transaction control.
 * Facts must be independently established; an HTTP request is NOT evidence. */
export async function enqueueCommissionInTransaction(client,{enabled=false,scope,source,stores,body}={}) {
  if(enabled!==true) fail('OUTBOX_DISABLED');
  if(!client||typeof client.query!=='function'||!Array.isArray(stores)||!stores.length) fail('INVALID_CONFIG');
  const sc=scopeConfig(scope,source), {v,text}=parseCommissionBody(body);
  if(!stores.map(id).includes(v.storeId)) fail('UNAUTHORIZED_STORE');
  // SAVEPOINT is rejected by PostgreSQL outside an explicit transaction block.
  // This catches accidental autocommit use before any outbox insert.
  await client.query('SAVEPOINT rpp_outbox_transaction_guard');
  await client.query('RELEASE SAVEPOINT rpp_outbox_transaction_guard');
  // Event lock before order lock makes even conflicting concurrent IDs deterministic.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify(['rpp-outbox-event-v1',...sc,v.eventId])]);
  const existing=await client.query(`SELECT body FROM ${S}.events WHERE tenant_id=$1 AND brand_id=$2 AND source=$3 AND event_id=$4`,[...sc,v.eventId]);
  if(existing.rowCount) { if(existing.rows[0].body!==text) fail('EVENT_CONFLICT'); return {created:false}; }
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify(['rpp-outbox-order-v1',...sc,v.storeId,v.orderId])]);
  const last=await client.query(`SELECT event_type,occurred_at FROM ${S}.events WHERE tenant_id=$1 AND brand_id=$2 AND source=$3 AND store_id=$4 AND order_id=$5 ORDER BY seq DESC LIMIT 1`,[...sc,v.storeId,v.orderId]);
  if(!last.rowCount && v.type!=='order.created') fail('ORDER_EVENT_REQUIRED_FIRST');
  if(last.rowCount && (v.type==='order.created'||v.occurredAt<=new Date(last.rows[0].occurred_at).toISOString())) fail('ORDERING_UNPROVEN');
  await client.query(`INSERT INTO ${S}.events(tenant_id,brand_id,source,event_id,store_id,order_id,event_type,occurred_at,body) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[...sc,v.eventId,v.storeId,v.orderId,v.type,v.occurredAt,text]);
  return {created:true};
}

async function transaction(pool,fn) {
  const c=await pool.connect(); let phase='begin',discard=false;
  const onError=()=>{discard=true;}; c.on('error',onError);
  try {
    const begin=await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    if(begin.command!=='BEGIN'||discard) fail('BEGIN_UNCONFIRMED');
    phase='work'; const value=await fn(c);
    if(discard) fail('CONNECTION_UNSAFE');
    phase='commit'; const end=await c.query('COMMIT');
    if(end.command!=='COMMIT'||discard) fail('COMMIT_UNCONFIRMED');
    phase='done'; return value;
  } catch(e) {
    if(phase==='work') {
      let confirmed=false;
      try {const r=await c.query('ROLLBACK'); confirmed=r.command==='ROLLBACK';} catch {discard=true;}
      if(!confirmed) {discard=true; fail('TRANSACTION_ROLLBACK_UNCONFIRMED');}
      if(typeof e?.code==='string' && /^(08[A-Z0-9]{3}|57P0[123]|ECONN[A-Z]+|EPIPE|ETIMEDOUT|ENET[A-Z]+|EHOST[A-Z]+|ERR_STREAM_[A-Z_]+)$/.test(e.code)) discard=true;
    }
    else if(phase!=='done') discard=true;
    if(phase==='commit') fail('TRANSACTION_COMMIT_UNKNOWN');
    throw e;
  } finally {c.removeListener('error',onError); c.release(discard?new Error('discard connection'):undefined);}
}

async function responseJson(res) {
  const reader=res.body?.getReader(); if(!reader) throw Error('EMPTY_ACK');
  let n=0; const parts=[];
  try { for(;;){const x=await reader.read(); if(x.done) break; n+=x.value.length; if(n>1024) throw Error('ACK_TOO_LARGE'); parts.push(Buffer.from(x.value));} }
  finally { await reader.cancel().catch(()=>{}); }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

/** Finite one-shot pump; caller controls process lifetime and monitoring. Only
 * the earliest not-acknowledged event per order is eligible, including quarantine. */
export function createOutboxDispatcher({enabled=false,pool,scope,source,stores,secret,url,allowLoopbackTest=false,clock=()=>new Date().toISOString(),leaseMs=30000,timeoutMs=5000,fetchImpl=fetch}={}) {
  if(enabled!==true) fail('DISPATCH_DISABLED');
  const sc=scopeConfig(scope,source);
  if(!pool||typeof pool.connect!=='function'||!Array.isArray(stores)||!stores.length||!Buffer.isBuffer(secret)||secret.length<32||typeof clock!=='function'||typeof fetchImpl!=='function'||!Number.isInteger(leaseMs)||leaseMs<1000||leaseMs>300000||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>=leaseMs) fail('INVALID_CONFIG');
  const allowed=stores.map(id),key=Buffer.from(secret); let endpoint;
  try { endpoint=new URL(url); } catch { fail('INVALID_ENDPOINT'); }
  if(endpoint.username||endpoint.password||endpoint.search||endpoint.hash||endpoint.pathname!=='/internal/commission/v1/events'||!(endpoint.protocol==='https:' || (allowLoopbackTest===true&&endpoint.protocol==='http:'&&['127.0.0.1','[::1]'].includes(endpoint.hostname)))) fail('INVALID_ENDPOINT');
  async function claim() {
    return transaction(pool,async c=>{
      const token=randomUUID();
      const r=await c.query(`WITH candidate AS (
        SELECT e.seq FROM ${S}.events e
        WHERE e.tenant_id=$1 AND e.brand_id=$2 AND e.source=$3 AND e.store_id=ANY($4::text[])
          AND e.delivered_at IS NULL AND e.quarantined_at IS NULL AND e.next_attempt_at<=clock_timestamp()
          AND (e.lease_until IS NULL OR e.lease_until<=clock_timestamp())
          AND NOT EXISTS (SELECT 1 FROM ${S}.events prior WHERE prior.tenant_id=e.tenant_id AND prior.brand_id=e.brand_id AND prior.source=e.source AND prior.store_id=e.store_id AND prior.order_id=e.order_id AND prior.seq<e.seq AND prior.delivered_at IS NULL)
        ORDER BY e.seq FOR UPDATE OF e SKIP LOCKED LIMIT 1)
        UPDATE ${S}.events e SET lease_token=$5,lease_until=clock_timestamp()+($6::integer*interval '1 millisecond'),attempts=e.attempts+1
        FROM candidate WHERE e.seq=candidate.seq RETURNING e.seq,e.event_id,e.body,e.attempts`,[...sc,allowed,token,leaseMs]);
      return r.rowCount?{...r.rows[0],token}:null;
    });
  }
  async function finish(row,state,code) {
    return transaction(pool,async c=>{
      const r=await c.query(`UPDATE ${S}.events SET lease_token=NULL,lease_until=NULL,
        delivered_at=CASE WHEN $3='delivered' THEN clock_timestamp() ELSE NULL END,
        quarantined_at=CASE WHEN $3='quarantine' THEN clock_timestamp() ELSE NULL END,
        last_error_code=$4,
        next_attempt_at=CASE WHEN $3='retry' THEN clock_timestamp()+(LEAST(300,POWER(2,LEAST(attempts,8))) * interval '1 second') ELSE next_attempt_at END
        WHERE seq=$1 AND lease_token=$2 AND delivered_at IS NULL AND quarantined_at IS NULL RETURNING seq`,[row.seq,row.token,state,code]);
      return r.rowCount===1;
    });
  }
  async function dispatchOnce() {
    const row=await claim(); if(!row) return {state:'idle'};
    const body=Buffer.from(row.body,'utf8'), timestamp=instant(clock());
    let state='retry',code='NETWORK_OR_ACK';
    try {
      const res=await fetchImpl(endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(timeoutMs),headers:{'content-type':'application/json','x-rpp-timestamp':timestamp,'x-rpp-signature':signature(key,{tenantId:sc[0],brandId:sc[1]},sc[2],timestamp,body)},body});
      if(res.status===202) {
        const ack=await responseJson(res);
        if(ack && ack.accepted===true && typeof ack.replay==='boolean') {state='delivered'; code=null;}
      } else if(res.status>=400&&res.status<500&&![408,425,429].includes(res.status)) {state='quarantine'; code=`HTTP_${res.status}`;}
      else code=`HTTP_${res.status}`;
    } catch { /* Indeterminate result: identical body and event ID are retried. */ }
    const recorded=await finish(row,state,code);
    return {state:recorded?state:'lease_lost',eventId:row.event_id,attempts:row.attempts};
  }
  return Object.freeze({dispatchOnce});
}
