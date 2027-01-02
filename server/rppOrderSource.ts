import {createHash} from 'node:crypto';
import jwt from 'jsonwebtoken';
import {z} from 'zod';
import {calculateCommissionBase} from './partnerCreditService.js';

export const RPP_ORDER_SOURCE_AUDIENCE='369-wawi-rpp-order-source-v1';
const claimsSchema=z.object({iss:z.literal('369-rpp'),aud:z.literal(RPP_ORDER_SOURCE_AUDIENCE),sub:z.literal('rpp-order-sync-v1'),store_key:z.literal('369research'),order_id:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),iat:z.number().int().positive(),exp:z.number().int().positive()}).strict();
type Claims=z.infer<typeof claimsSchema>;
export function verifyRppOrderSourceAssertion(token:string,secret:string,now=Math.floor(Date.now()/1000)):Claims|null{
 try{
  const parsed=claimsSchema.safeParse(jwt.verify(token,secret,{algorithms:['HS256'],issuer:'369-rpp',audience:RPP_ORDER_SOURCE_AUDIENCE,clockTimestamp:now}));
  if(!parsed.success)return null;
  const c=parsed.data;if(c.iat>now+15||c.exp<=c.iat||c.exp-c.iat>60||c.exp<=now||now-c.iat>60)return null;return c;
 }catch{return null;}
}
type Pool={connect:()=>Promise<{query:(sql:string,args?:any[])=>Promise<{rows:any[]}>;release:()=>void}>};
function cents(value:unknown):number{
 const text=typeof value==='number'&&Number.isFinite(value)?String(value):value;
 if(typeof text!=='string'||!/^(?:0|[1-9]\d{0,10})(?:\.\d{1,2})?$/.test(text))throw Error('Invalid WaWi amount');
 const [whole,fraction='']=text.split('.'),n=BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0'));
 if(n>1_000_000_000_000n)throw Error('WaWi amount exceeds limit');return Number(n);
}
const timestamp=(value:unknown)=>value===null?null:value instanceof Date&&Number.isFinite(value.getTime())?value.toISOString():(()=>{throw Error('Invalid WaWi timestamp');})();
/** Read the existing WaWi order and its existing server-side accounting basis.
 * No invoice access, current article tax lookup, commission write or KWK change.
 * Attribution describes the source program; it never converts a legacy partner
 * into an RPP recipient or invents a referral chain.
 */
export async function readRppOrderSource(pool:Pool,claims:Claims){
 const c=await pool.connect();
 try{
  await c.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await c.query("SET LOCAL statement_timeout='5000ms'");
  const read=await c.query(`SELECT o.order_id,o.store_key,o.customer_id,o.order_date,o.status,o.paid_at,o.shipped_at,o.cancelled_at,o.updated_at,
   o.subtotal,o.discount,o.shipping,o.total,o.credit_used,o.kwk_credit_used,COALESCE((to_jsonb(o)->>'rpp_credit_used_cents')::bigint,0)::text AS rpp_credit_used_cents,o.partner_source_id,o.partner_code_id_snapshot,o.partner_program_snapshot,
   rr.partner_contact_id::text AS rpp_partner_contact_id,rr.referral_code_snapshot AS rpp_referral_code,
   rr.first_order_id AS rpp_first_order_id
   FROM orders o
   LEFT JOIN rpp_customer_referrals rr ON rr.store_key=o.store_key AND rr.customer_id=o.customer_id
     AND o.id >= (SELECT first_order.id FROM orders first_order WHERE first_order.order_id=rr.first_order_id AND first_order.store_key=rr.store_key)
   WHERE o.order_id=$1 AND o.store_key=$2`,[claims.order_id,claims.store_key]);
  if(read.rows.length!==1){await c.query('COMMIT');return {v:1,status:'not_found' as const};}
  const o=read.rows[0];
  const subtotalCents=cents(o.subtotal),discountCents=cents(o.discount),shippingCents=cents(o.shipping),totalCents=cents(o.total),partnerCreditCents=cents(o.credit_used??'0'),kwkCreditCents=cents(o.kwk_credit_used??'0');
  if(subtotalCents-discountCents+shippingCents!==totalCents)throw Error('Inconsistent WaWi order');
  // This is the SAME basis helper used by current partner/credit settlement.
  // Portal code does not perform its own discount/VAT/invoice calculation.
  const rppCreditCents=Number(o.rpp_credit_used_cents??'0');if(!Number.isSafeInteger(rppCreditCents)||rppCreditCents<0||rppCreditCents>1_000_000_000_000)throw Error('Invalid RPP credit tender');
  const basisCents=cents(calculateCommissionBase({subtotal:Number(o.subtotal),totalProductDiscount:Number(o.discount),creditUsed:(partnerCreditCents+kwkCreditCents+rppCreditCents)/100}));
  const order={orderId:o.order_id,storeId:o.store_key,customerId:o.customer_id===null?null:String(o.customer_id),occurredAt:timestamp(o.order_date),paidAt:timestamp(o.paid_at),shippedAt:timestamp(o.shipped_at),cancelledAt:timestamp(o.cancelled_at),updatedAt:timestamp(o.updated_at),status:o.status,basisCents,basisSource:'WAWI_COMMISSION_BASE_V1',shippingCents,creditTenderCents:partnerCreditCents+kwkCreditCents+rppCreditCents,
   attribution:{programKey:o.partner_program_snapshot??null,partnerSourceId:o.partner_source_id===null?null:String(o.partner_source_id),codeIdSnapshot:o.partner_code_id_snapshot===null?null:String(o.partner_code_id_snapshot),
    rppPartnerContactId:o.rpp_partner_contact_id??null,rppReferralCode:o.rpp_referral_code??null,
    rppFirstOrder:o.rpp_first_order_id===null?null:o.rpp_first_order_id===o.order_id}};
  const revision=createHash('sha256').update(JSON.stringify(order)).digest('hex');
  await c.query('COMMIT');return {v:1,status:'ok' as const,source:'WAWI_SERVER' as const,currency:'EUR' as const,revision,order};
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}
