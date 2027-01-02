import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import express from 'express';
import jwt from 'jsonwebtoken';
import {once} from 'node:events';
import {createRppCreditRouter,RPP_CREDIT_AUDIENCE} from './rppCreditRouter.js';
import {applyRppCredit,quoteRppCredit,readRppCreditReceipt} from './rppCreditService.js';
import {readRppOrderSource} from './rppOrderSource.js';
if(!process.env.RPP_CREDIT_TEST_SOCKET?.startsWith('/tmp/rpp-credit-test-'))throw Error('Use isolated credit runner');
const pool=new pg.Pool({host:process.env.RPP_CREDIT_TEST_SOCKET,port:Number(process.env.RPP_CREDIT_TEST_PORT),user:'ubuntu',database:'rpp_credit_test',max:6});
const partner='11111111-1111-4111-8111-111111111111';
test('isolated WaWi RPP tender uses immutable terminal receipts and existing server basis',async t=>{
 t.after(()=>pool.end());
 await pool.query(`CREATE TABLE customers(id integer PRIMARY KEY,email text);
  CREATE TABLE rpp_partner_codes(partner_contact_id uuid PRIMARY KEY,active boolean NOT NULL);
  CREATE TABLE partner_benefit_blocks(partner_id integer,customer_email text,customer_phone text);
  CREATE TABLE rpp_customer_referrals(store_key text,customer_id integer,partner_contact_id uuid,referral_code_snapshot text,first_order_id text);
  CREATE TABLE orders(id serial UNIQUE NOT NULL,order_id text PRIMARY KEY,store_key text NOT NULL,customer_id integer,email text,phone text,status text NOT NULL DEFAULT 'offen',
   paid_at timestamptz,shipped_at timestamptz,cancelled_at timestamptz,updated_at timestamptz DEFAULT clock_timestamp(),order_date timestamptz DEFAULT clock_timestamp(),
   subtotal numeric(12,2) NOT NULL DEFAULT 100,discount numeric(12,2) NOT NULL DEFAULT 10,shipping numeric(12,2) NOT NULL DEFAULT 8,total numeric(12,2) NOT NULL DEFAULT 98,
   credit_used numeric(12,2) NOT NULL DEFAULT 0,kwk_credit_used numeric(12,2) NOT NULL DEFAULT 0,
   partner_source_id integer,partner_code text,partner_number text,kwk_credit_owner_id integer,discount_breakdown jsonb NOT NULL DEFAULT '[]',
   partner_code_id_snapshot integer,partner_program_snapshot text);
  INSERT INTO customers VALUES(42,'synthetic@example.invalid'),(43,'other@example.invalid');
  INSERT INTO rpp_partner_codes VALUES('${partner}',true);`);
 await pool.query(await readFile(new URL('../drizzle/migrations/rpp_0043_credit_tender.sql',import.meta.url),'utf8'));
 const seed=async(id:string)=>{await pool.query("INSERT INTO orders(order_id,store_key,customer_id,email) VALUES($1,'369research',42,'synthetic@example.invalid')",[id]);};
 const quote=async(orderId:string)=>{const q=await quoteRppCredit(pool as any,{partnerId:partner,email:'synthetic@example.invalid',orderId});assert.equal(q.status,'ok');if(q.status!=='ok')throw Error('No quote');return q;};
 const request=async(orderId:string,amountCents=3000)=>({requestId:randomUUID(),partnerId:partner,customerId:'42',orderId,amountCents,orderRevision:(await quote(orderId)).orderRevision});
 await t.test('credit reduces remaining due, excludes shipping and never reduces commission basis twice',async()=>{
  await seed('ordinary');const r=await request('ordinary');const result=await applyRppCredit(pool as any,r);
  assert.equal(result.state,'APPLIED');assert.equal(result.remainingDueCents,6800);
  assert.deepEqual(await applyRppCredit(pool as any,r),result);
  const o=(await pool.query("SELECT discount,total,rpp_credit_used_cents FROM orders WHERE order_id='ordinary'")).rows[0];
  assert.deepEqual(o,{discount:'40.00',total:'68.00',rpp_credit_used_cents:'3000'});
  const source:any=await readRppOrderSource(pool as any,{order_id:'ordinary',store_key:'369research'} as any);
  assert.equal(source.order.basisCents,9000);assert.equal(source.order.creditTenderCents,3000);
  await assert.rejects(applyRppCredit(pool as any,{...r,amountCents:2000}),/IDENTITY_CONFLICT/);
 });
 await t.test('race on one order permits only one unchanged quote',async()=>{
  await seed('race');const a=await request('race',6000),b={...a,requestId:randomUUID()};
  const results=await Promise.all([applyRppCredit(pool as any,a),applyRppCredit(pool as any,b)]);
  assert.deepEqual(results.map(r=>r.state).sort(),['APPLIED','REJECTED']);
  assert.equal((await pool.query("SELECT rpp_credit_used_cents FROM orders WHERE order_id='race'")).rows[0].rpp_credit_used_cents,'6000');
 });
 await t.test('shipping cannot be funded; free shipping permits exactly full goods payment',async()=>{
  await seed('shipping');const denied=await request('shipping',9800);
  assert.equal((await applyRppCredit(pool as any,denied)).reason,'EXCEEDS_GOODS');
  await pool.query("UPDATE orders SET subtotal=200,total=198 WHERE order_id='shipping'");
  assert.equal((await applyRppCredit(pool as any,denied)).state,'REJECTED','durable rejection remains terminal after order edit');
  await seed('goods');const r=await request('goods',9000);assert.equal((await applyRppCredit(pool as any,r)).remainingDueCents,800);
  assert.equal((await pool.query("SELECT status FROM orders WHERE order_id='goods'")).rows[0].status,'offen');
  await seed('free');await pool.query("UPDATE orders SET shipping=0,total=90 WHERE order_id='free'");
  assert.equal((await applyRppCredit(pool as any,await request('free',9000))).remainingDueCents,0);
  const o=(await pool.query("SELECT status,paid_at IS NOT NULL AS paid FROM orders WHERE order_id='free'")).rows[0];assert.deepEqual(o,{status:'bezahlt',paid:true});
 });
 await t.test('ownership, customer blocks and existing programs fail closed without modifying their ledgers',async()=>{
  await seed('foreign');assert.equal((await quoteRppCredit(pool as any,{partnerId:partner,email:'other@example.invalid',orderId:'foreign'})).status,'not_eligible');
  const foreign=await request('foreign');assert.equal((await applyRppCredit(pool as any,{...foreign,customerId:'43'})).state,'REJECTED');
  await seed('legacy');await pool.query("UPDATE orders SET partner_source_id=9 WHERE order_id='legacy'");
  assert.equal((await quoteRppCredit(pool as any,{partnerId:partner,email:'synthetic@example.invalid',orderId:'legacy'})).status,'not_eligible');
  await seed('blocked');const blocked=await request('blocked');await pool.query("INSERT INTO partner_benefit_blocks VALUES(1,'synthetic@example.invalid',NULL)");
  assert.equal((await applyRppCredit(pool as any,blocked)).reason,'BENEFITS_BLOCKED');await pool.query('DELETE FROM partner_benefit_blocks');
  await assert.rejects(applyRppCredit(pool as any,{...foreign,amountCents:0.1}),/INVALID_CREDIT/);
 });
 await t.test('cancellation after redemption creates review and never rewrites payment evidence',async()=>{
  const r=(await pool.query("SELECT request_id FROM rpp_credit_receipts WHERE order_id='ordinary'")).rows[0];
  await pool.query("UPDATE orders SET status='storniert',cancelled_at=clock_timestamp() WHERE order_id='ordinary'");
  const result:any=await readRppCreditReceipt(pool as any,{requestId:r.request_id,partnerId:partner});
  assert.equal(result.reviewRequired,true);assert.equal(result.receipt.state,'APPLIED');
  await assert.rejects(pool.query("UPDATE orders SET discount=0,total=108 WHERE order_id='ordinary'"),/REVIEW_REQUIRED/);
  await assert.rejects(pool.query("UPDATE rpp_credit_receipts SET state='REJECTED'"),/append-only/);
  await assert.rejects(pool.query("UPDATE orders SET rpp_credit_used_cents=1 WHERE order_id='foreign'"),/EVIDENCE_REQUIRED/);
 });
 await t.test('HTTP route requires server bearer, exact assertion audience and operation, no browser IDs',async()=>{
  const bearer='a'.repeat(64),signing='b'.repeat(64),env={RPP_CREDIT_REDEMPTION:'on',RPP_WAWI_READ_SECRET:bearer,RPP_WAWI_ASSERTION_SECRET:signing};
  const app=express();app.use(express.json({limit:'6kb'}));app.use('/credit',createRppCreditRouter({env,getPool:async()=>pool as any,ensureSchema:async()=>{}}));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address();if(!address||typeof address==='string')throw Error('Missing fixture address');
  const url=`http://127.0.0.1:${address.port}/credit/quote`,now=Math.floor(Date.now()/1000),claims={iss:'369-rpp',aud:RPP_CREDIT_AUDIENCE,sub:'rpp-credit-v1',store_key:'369research',partner_id:partner,iat:now,exp:now+60,op:'quote',email:'synthetic@example.invalid',email_verified_at:now-1,order_id:'foreign'};
  const post=(payload:any,headers:any={})=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+bearer,...headers},body:JSON.stringify(payload)});
  const body={assertion:jwt.sign(claims,signing,{algorithm:'HS256'})};
  try{
   assert.equal((await post(body,{Authorization:'Bearer wrong'})).status,401);
   assert.equal((await post(body,{Origin:'https://shop.example.invalid'})).status,403);
   assert.equal((await post({...body,customerId:'42'})).status,401);
   assert.equal((await post({assertion:jwt.sign({...claims,aud:'369-wawi-rpp-read'},signing)})).status,401);
   assert.equal((await post(body)).status,200);
   env.RPP_CREDIT_REDEMPTION='off';assert.equal((await post(body)).status,503);
  }finally{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));}
 });
});
