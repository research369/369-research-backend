import {createHash} from 'node:crypto';
import {calculateCommissionBase} from './partnerCreditService.js';
import {isCustomerPartnerBenefitBlocked} from './customerPartnerBenefitBlock.js';

export type RppCreditClient={query:(sql:string,args?:any[])=>Promise<{rows:any[]}>;release:()=>void};
export type RppCreditPool={connect:()=>Promise<RppCreditClient>};
export type RppCreditRequest={requestId:string;partnerId:string;customerId:string;orderId:string;amountCents:number;orderRevision:string};
export const RPP_CREDIT_POLICY='RPP_GOODS_AFTER_DISCOUNTS_NO_SHIPPING_MANUAL_SPENT_RETURNS_2026-12-04_V1';
function cents(value:unknown):number{
 const text=String(value??0);if(!/^(?:0|[1-9]\d{0,10})(?:\.\d{1,2})?$/.test(text))throw Error('RPP_INVALID_ORDER_AMOUNT');
 const [whole,fraction='']=text.split('.'),n=BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0'));
 if(n>1_000_000_000_000n)throw Error('RPP_INVALID_ORDER_AMOUNT');return Number(n);
}
const decimal=(n:number)=>(BigInt(n)/100n).toString()+'.'+(BigInt(n)%100n).toString().padStart(2,'0');
const SELECT=`SELECT order_id,store_key,customer_id,email,phone,status,paid_at,shipped_at,cancelled_at,updated_at,
 subtotal,discount,shipping,total,credit_used,kwk_credit_used,rpp_credit_used_cents,
 partner_source_id,partner_code,partner_number,kwk_credit_owner_id,discount_breakdown FROM orders WHERE order_id=$1 AND store_key='369research'`;
function facts(o:any){
 const subtotal=cents(o.subtotal),discount=cents(o.discount),shipping=cents(o.shipping),total=cents(o.total);
 const rpp=Number(o.rpp_credit_used_cents);if(!Number.isSafeInteger(rpp)||rpp<0||subtotal-discount+shipping!==total)throw Error('RPP_INVALID_ORDER_AMOUNT');
 const existing=cents(o.credit_used)+cents(o.kwk_credit_used);
 const goods=cents(calculateCommissionBase({subtotal:Number(o.subtotal),totalProductDiscount:Number(o.discount),creditUsed:(existing+rpp)/100}));
 const remainingGoods=goods-existing-rpp;
 if(remainingGoods<0||total<remainingGoods)throw Error('RPP_INVALID_ORDER_AMOUNT');
 const revision=createHash('sha256').update(JSON.stringify([o.order_id,o.store_key,String(o.customer_id),o.email,o.status,o.paid_at,o.shipped_at,o.cancelled_at,o.updated_at,subtotal,discount,shipping,total,existing,rpp])).digest('hex');
 return {remainingGoods,remainingDueCents:total,revision};
}
async function unavailable(c:RppCreditClient,o:any,partnerId:string){
 if(o.status!=='offen'||o.paid_at||o.shipped_at||o.cancelled_at)return 'ORDER_NOT_OPEN';
 if(!(await c.query('SELECT 1 FROM rpp_partner_codes WHERE partner_contact_id=$1 AND active',[partnerId])).rows.length)return 'PARTNER_INACTIVE';
 if(await isCustomerPartnerBenefitBlocked({email:o.email,phone:o.phone},c))return 'BENEFITS_BLOCKED';
 // Separate ledgers stay separate. Ambiguous historic/mixed ownership requires
 // review instead of altering existing KWK or Creator payment/commission rows.
 if(o.partner_source_id||o.partner_code||o.partner_number||o.kwk_credit_owner_id||cents(o.credit_used)||cents(o.kwk_credit_used))return 'LEGACY_FINANCIAL_REVIEW';
 if((await c.query("SELECT 1 FROM rpp_credit_return_reviews v JOIN rpp_credit_receipts r USING(request_id) WHERE r.partner_contact_id=$1 LIMIT 1",[partnerId])).rows.length)return 'CREDIT_MANUAL_REVIEW';
 return null;
}
export async function quoteRppCredit(pool:RppCreditPool,identity:{partnerId:string;email:string;orderId:string}){
 const c=await pool.connect();try{
  await c.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');await c.query("SET LOCAL statement_timeout='5s'");
  const customers=await c.query('SELECT id FROM customers WHERE lower(trim(email))=lower($1)',[identity.email]);
  if(customers.rows.length!==1){await c.query('COMMIT');return {v:1,status:'not_eligible' as const};}
  const found=await c.query(SELECT,[identity.orderId]);const o=found.rows[0];
  if(!o||String(o.customer_id)!==String(customers.rows[0].id)||o.email?.trim().toLowerCase()!==identity.email.trim().toLowerCase()||await unavailable(c,o,identity.partnerId)){await c.query('COMMIT');return {v:1,status:'not_eligible' as const};}
  const f=facts(o);await c.query('COMMIT');return {v:1,status:'ok' as const,storeId:'369research',orderId:o.order_id,customerId:String(o.customer_id),goodsRemainingCents:f.remainingGoods,remainingDueCents:f.remainingDueCents,orderRevision:f.revision,policyId:RPP_CREDIT_POLICY};
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
export async function applyRppCredit(pool:RppCreditPool,r:RppCreditRequest){
 if(!Number.isSafeInteger(r.amountCents)||r.amountCents<=0||r.amountCents>1_000_000_000_000||!/^[1-9]\d*$/.test(r.customerId)||!/^[0-9a-f]{64}$/.test(r.orderRevision))throw Error('RPP_INVALID_CREDIT_REQUEST');
 const c=await pool.connect();try{
  await c.query('BEGIN');await c.query("SET LOCAL lock_timeout='2s'");await c.query("SET LOCAL statement_timeout='5s'");
  await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',['rpp-credit:'+r.requestId]);
  const previous=await c.query('SELECT * FROM rpp_credit_receipts WHERE request_id=$1',[r.requestId]);
  if(previous.rows.length){const p=previous.rows[0];if(p.partner_contact_id!==r.partnerId||String(p.customer_id)!==r.customerId||p.order_id!==r.orderId||Number(p.amount_cents)!==r.amountCents||p.order_revision!==r.orderRevision)throw Error('RPP_CREDIT_IDENTITY_CONFLICT');await c.query('COMMIT');return p.result;}
  const found=await c.query(SELECT+' FOR UPDATE',[r.orderId]),o=found.rows[0];
  let reason=!o||String(o.customer_id)!==r.customerId?'ORDER_NOT_ELIGIBLE':await unavailable(c,o,r.partnerId);
  const f=!reason?facts(o):null;
  if(!reason&&f!.revision!==r.orderRevision)reason='ORDER_CHANGED';
  if(!reason&&r.amountCents>f!.remainingGoods)reason='EXCEEDS_GOODS';
  const state=reason?'REJECTED':'APPLIED';
  const result={v:1,requestId:r.requestId,partnerId:r.partnerId,storeId:'369research',orderId:r.orderId,customerId:r.customerId,amountCents:r.amountCents,remainingDueCents:state==='APPLIED'?f!.remainingDueCents-r.amountCents:0,receiptId:r.requestId,state,reason:reason??'APPLIED',policyId:RPP_CREDIT_POLICY};
  // Persist rejection as well: an ambiguous transport retry cannot later turn
  // a refunded reservation into an applied payment with the same request ID.
  await c.query('INSERT INTO rpp_credit_receipts(request_id,partner_contact_id,customer_id,store_key,order_id,amount_cents,order_revision,state,result) VALUES($1,$2,$3,\'369research\',$4,$5,$6,$7,$8::jsonb)',[r.requestId,r.partnerId,r.customerId,r.orderId,r.amountCents,r.orderRevision,state,JSON.stringify(result)]);
  if(state==='APPLIED'){
   const nextDiscount=cents(o.discount)+r.amountCents,nextTotal=f!.remainingDueCents-r.amountCents;
   const breakdown=Array.isArray(o.discount_breakdown)?o.discount_breakdown:[];
   await c.query(`UPDATE orders SET discount=$2,total=$3,rpp_credit_used_cents=rpp_credit_used_cents+$4,
    discount_breakdown=$5::jsonb,status=CASE WHEN $3::numeric=0 THEN 'bezahlt' ELSE status END,
    paid_at=CASE WHEN $3::numeric=0 THEN clock_timestamp() ELSE paid_at END,updated_at=clock_timestamp() WHERE order_id=$1`,
    [r.orderId,decimal(nextDiscount),decimal(nextTotal),r.amountCents,JSON.stringify([...breakdown,{source:'rpp_credit',amount:r.amountCents/100,label:'RPP-Shopguthaben'}])]);
  }
  await c.query('COMMIT');return result;
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
export async function readRppCreditReceipt(pool:RppCreditPool,r:{requestId:string;partnerId:string}){
 const c=await pool.connect();try{
  const row=await c.query(`SELECT r.result,EXISTS(SELECT 1 FROM rpp_credit_return_reviews v WHERE v.request_id=r.request_id) AS review_required
   FROM rpp_credit_receipts r WHERE r.request_id=$1 AND r.partner_contact_id=$2`,[r.requestId,r.partnerId]);
  return row.rows.length?{v:1,status:'ok',receipt:row.rows[0].result,reviewRequired:row.rows[0].review_required}:{v:1,status:'not_found'};
 }finally{c.release();}
}
