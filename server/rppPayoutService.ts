import {createHash} from 'node:crypto';
import type {RppCreditPool} from './rppCreditService.js';
export const RPP_PAYOUT_POLICY='RPP_EXTERNAL_TRANSFER_OWNER_CONFIRMED_2026-12-05_V1';
export type RppPayoutInput={requestId:string;partnerId:string;tenantId:string;brandId:string;amountCents:number;paidOn:string;bankReference:string;ownerActorHash:string};
export function normalizedPayoutReference(value:string){return value.normalize('NFC').trim().replace(/\s+/gu,' ').toUpperCase();}
export function validPayoutDate(value:string,now=new Date()){
 if(!/^\d{4}-\d{2}-\d{2}$/.test(value)||!Number.isFinite(Date.parse(value+'T12:00:00Z'))||new Date(value+'T12:00:00Z').toISOString().slice(0,10)!==value)return false;
 const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Berlin',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);return value<=today;
}
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export async function confirmRppExternalPayout(pool:RppCreditPool,input:RppPayoutInput){
 if(!Number.isSafeInteger(input.amountCents)||input.amountCents<=0||input.amountCents>1_000_000_000_000||!validPayoutDate(input.paidOn)||input.bankReference!==normalizedPayoutReference(input.bankReference)||input.bankReference.length<3||input.bankReference.length>120||/[\p{C}]/u.test(input.bankReference)||!/^[a-f0-9]{64}$/.test(input.ownerActorHash))throw Error('RPP_PAYOUT_INPUT_INVALID');
 const payloadHash=digest([input.requestId,input.partnerId,input.tenantId,input.brandId,input.amountCents,input.paidOn,input.bankReference,input.ownerActorHash]),referenceHash=createHash('sha256').update(input.bankReference).digest('hex');
 const c=await pool.connect();try{
  await c.query('BEGIN');await c.query("SET LOCAL lock_timeout='2s'");await c.query("SET LOCAL statement_timeout='5s'");
  await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',['rpp-external-payout:'+input.requestId]);
  const previous=await c.query('SELECT payload_hash,result FROM rpp_external_payout_receipts WHERE request_id=$1',[input.requestId]);
  if(previous.rows.length){if(previous.rows[0].payload_hash!==payloadHash)throw Error('RPP_PAYOUT_CONFLICT');await c.query('COMMIT');return previous.rows[0].result;}
  // Existing immutable RPP receiver identity only. Creator/KWK partner rows,
  // balances and banking profiles are never reused or changed here.
  const partner=await c.query('SELECT partner_contact_id FROM rpp_partner_codes WHERE partner_contact_id=$1 FOR SHARE',[input.partnerId]);
  if(partner.rows.length!==1)throw Error('RPP_PAYOUT_PARTNER_UNKNOWN');
  await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',['rpp-payout-reference:'+input.tenantId+':'+input.brandId+':'+referenceHash]);
  if((await c.query('SELECT 1 FROM rpp_external_payout_receipts WHERE tenant_key=$1 AND brand_key=$2 AND reference_hash=$3',[input.tenantId,input.brandId,referenceHash])).rows.length)throw Error('RPP_PAYOUT_CONFLICT');
  const result={v:1,state:'CONFIRMED',source:'WAWI_OWNER_CONFIRMED_EXTERNAL_TRANSFER',receiptId:input.requestId,requestId:input.requestId,partnerId:input.partnerId,tenantId:input.tenantId,brandId:input.brandId,amountCents:input.amountCents,paidOn:input.paidOn,referenceHash,policyId:RPP_PAYOUT_POLICY};
  await c.query(`INSERT INTO rpp_external_payout_receipts(request_id,partner_contact_id,tenant_key,brand_key,amount_cents,paid_on,bank_reference,reference_hash,owner_actor_hash,payload_hash,result)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,[input.requestId,input.partnerId,input.tenantId,input.brandId,input.amountCents,input.paidOn,input.bankReference,referenceHash,input.ownerActorHash,payloadHash,JSON.stringify(result)]);
  await c.query('COMMIT');return result;
 }catch(error){await c.query('ROLLBACK').catch(()=>{});throw error;}finally{c.release();}
}
export async function readRppExternalPayout(pool:RppCreditPool,input:{requestId:string;partnerId:string;tenantId:string;brandId:string}){
 const c=await pool.connect();try{const r=await c.query('SELECT result FROM rpp_external_payout_receipts WHERE request_id=$1 AND partner_contact_id=$2 AND tenant_key=$3 AND brand_key=$4',[input.requestId,input.partnerId,input.tenantId,input.brandId]);return r.rows.length?{v:1,status:'ok',receipt:r.rows[0].result}:{v:1,status:'not_found'};}finally{c.release();}
}
