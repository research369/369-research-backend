import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PgDhlReturnsStore } from "./dhlReturnsStore.js";
import { DhlReturnsService, DhlReturnsError, parseReturnOutcome } from "./dhlReturnsService.js";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { orders, customers, customerCommunications } from "../drizzle/schema.js";
import { deleteOrderAtomically } from "./orderStockReturnService.js";
import { testPdf, testPng } from "./dhlReturnsTestFixtures.js";

// Explicit opt-in. Never uses DATABASE_URL, and refuses any nonlocal test database.
const url = process.env.DHL_RETURNS_TEST_DATABASE_URL;
const local = url ? new URL(url) : null;
if (local && (!['127.0.0.1','localhost'].includes(local.hostname) || local.pathname !== '/manus_dhl_returns_20261209')) throw Error('DHL returns tests require isolated local DB');
const sender = { name1: "PG Test Kunde", addressStreet: "Teststraße", addressHouse: "4", postalCode: "10115", city: "Berlin", country: "DEU" };
const location = { receiverId: "PG-RETURN-DE", senderCountry: "DEU", billingNumber: "33333333330701", name: "PG Retoure" };
async function fixture() {
  const schema = `dhl_returns_test_${randomUUID().replace(/-/g,'')}`;
  const admin = new pg.Pool({connectionString:url});
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({connectionString:url,options:`-c search_path=${schema}`,max:10});
  await pool.query(`CREATE TABLE customers(id INTEGER PRIMARY KEY,name TEXT NOT NULL);
    CREATE TABLE orders(order_id VARCHAR(32) UNIQUE NOT NULL,customer_id INTEGER,status TEXT,tracking_number TEXT,total NUMERIC,stock_marker INTEGER);
    INSERT INTO customers VALUES(41,'PG Test Kunde'),(42,'Anderer Kunde');
    INSERT INTO orders VALUES('INTERNAL-41',41,'abgeschlossen','ORIGINAL-SHIPPING',100,7),('OTHER-42',42,'bezahlt',NULL,50,9),('LEGACY-NULL',NULL,'offen',NULL,10,2);`);
  const migration = await readFile(new URL('../drizzle/migrations/0045_dhl_returns.sql',import.meta.url),'utf8');
  await pool.query(migration); await pool.query(migration); // idempotent migration
  const provider = async()=>pool;
  const store = new PgDhlReturnsStore(provider,async()=>{});
  let calls=0;let gate:Promise<void>|null=null;let unknown=false;let crash=false;
  const api = { locations:async()=>[location], create:async()=>{calls++;if(gate)await gate;if(crash)throw Error('mock crash');return unknown?parseReturnOutcome(0,null,'DEU'):{outcome:'created' as const,trackingNumber:'999990000001',retoureId:'RET999990000001',internationalShipmentNo:null,pdf:testPdf,qr:testPng,error:null};} };
  const service = new DhlReturnsService(store,api);
  return {pool,store,service,api,calls:()=>calls,setGate:(v:Promise<void>|null)=>gate=v,setUnknown:()=>unknown=true,
    input:(extra:object={})=>({requestId:randomUUID(),customerId:41,receiverId:location.receiverId,sender,...extra}),
    cleanup:async()=>{await pool.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}};
}
async function code(p:Promise<unknown>,expected:string){await assert.rejects(p,(e:unknown)=>e instanceof DhlReturnsError&&e.code===expected);}
test('real PG: concurrent draft UUIDs produce one durable row, mismatch rolls back; customer/order identity exact',{skip:!url},async()=>{
 const f=await fixture();try{
  const input=f.input({orderId:'INTERNAL-41'});const rows=await Promise.all(Array.from({length:8},()=>f.service.draft(input,'admin')));
  assert.equal(new Set(rows.map(r=>r.id)).size,1);assert.equal((await f.pool.query('SELECT COUNT(*) FROM dhl_returns')).rows[0].count,'1');
  await code(f.service.draft({...input,note:'changed'},'admin'),'IDEMPOTENCY_CONFLICT');
  await code(f.service.draft(f.input({customerId:999}),'admin'),'CUSTOMER_NOT_FOUND');
  await code(f.service.draft(f.input({orderId:'OTHER-42'}),'admin'),'CUSTOMER_ORDER_MISMATCH');
  await code(f.service.draft(f.input({orderId:'LEGACY-NULL'}),'admin'),'CUSTOMER_ORDER_MISMATCH');
  await code(f.service.draft(f.input({orderId:'MISSING'}),'admin'),'ORDER_NOT_FOUND');
  const optional=await f.service.draft(f.input(),'admin');assert.equal(optional.orderId,null);
  assert.equal(f.calls(),0);
 }finally{await f.cleanup();}
});
test('real PG: parallel return lock, committed pre-POST reservation, stable replay and protected persistent bytes',{skip:!url},async()=>{
 const f=await fixture();try{
  const before=(await f.pool.query('SELECT * FROM orders ORDER BY order_id')).rows;
  const r=await f.service.draft(f.input({orderId:'INTERNAL-41'}),'admin');const key={requestId:randomUUID()};
  let unlock!:()=>void;f.setGate(new Promise<void>(v=>unlock=v));const first=f.service.label(r.id,key,'admin');
  for(let i=0;i<100&&f.calls()===0;i++)await new Promise(v=>setTimeout(v,10));assert.equal(f.calls(),1);
  const committed=await f.pool.query('SELECT state,payload_hash,request_payload FROM dhl_return_operations WHERE return_id=$1',[r.id]);assert.equal(committed.rows[0].state,'pending');assert.equal(committed.rows[0].payload_hash.length,64);
  const competing=await Promise.all(Array.from({length:5},()=>new DhlReturnsService(new PgDhlReturnsStore(async()=>f.pool,async()=>{}),f.api).label(r.id,{requestId:randomUUID()},'admin')));
  assert.ok(competing.every(v=>v.body.code==='OUTCOME_UNKNOWN'));assert.equal(f.calls(),1);unlock();const success=await first;
  assert.equal(success.body.return?.status,'created');assert.deepEqual(await f.service.label(r.id,key,'admin'),success);
  assert.deepEqual(await f.store.document(r.id,'pdf'),testPdf);assert.deepEqual(await f.store.document(r.id,'qr'),testPng);
  const listed=await f.service.list();assert.equal(listed[0].hasPdf,true);assert.equal(listed[0].hasQr,true);assert.doesNotMatch(JSON.stringify(listed),/"b64"|MOCK ONLY/);
  assert.deepEqual((await f.pool.query('SELECT * FROM orders ORDER BY order_id')).rows,before);
 }finally{await f.cleanup();}
});
test('real PG: global label UUID cannot book a second return; SQL rollback preserves draft',{skip:!url},async()=>{
 const f=await fixture();try{
  const one=await f.service.draft(f.input(),'admin');const two=await f.service.draft(f.input(),'admin');const key={requestId:randomUUID()};
  await f.service.label(one.id,key,'admin');await code(f.service.label(two.id,key,'admin'),'IDEMPOTENCY_CONFLICT');
  assert.equal((await f.service.get(two.id)).status,'draft');assert.equal(f.calls(),1);
  await assert.rejects(f.store.withReturn(two.id,async s=>{s.record.status='creating';await s.saveRecord(s.record);throw Error('transaction aborted');}),/transaction aborted/);
  assert.equal((await f.service.get(two.id)).status,'draft');
 }finally{await f.cleanup();}
});
test('real PG: unknown outcome and crash pending marker never expires or permits second POST',{skip:!url},async()=>{
 const f=await fixture();try{
  const one=await f.service.draft(f.input(),'admin');f.setUnknown();const key={requestId:randomUUID()};
  assert.equal((await f.service.label(one.id,key,'admin')).body.code,'OUTCOME_UNKNOWN');
  const restarted=new DhlReturnsService(new PgDhlReturnsStore(async()=>f.pool,async()=>{}),f.api);
  await restarted.label(one.id,key,'admin');await restarted.label(one.id,{requestId:randomUUID()},'admin');assert.equal(f.calls(),1);
  const two=await f.service.draft(f.input(),'admin');const crashKey=randomUUID();
  await f.store.withReturn(two.id,async s=>{s.record.status='creating';await s.saveRecord(s.record);await s.saveOperation({requestId:crashKey,returnId:two.id,payloadHash:'a'.repeat(64),requestPayload:{receiverId:location.receiverId,shipper:sender},receiverSnapshot:location,state:'pending',result:null,actor:'admin'});});
  await f.pool.query("UPDATE dhl_return_operations SET created_at=NOW()-INTERVAL '100 days' WHERE request_id=$1",[crashKey]);
  assert.equal((await restarted.label(two.id,{requestId:randomUUID()},'admin')).body.code,'OUTCOME_UNKNOWN');assert.equal(f.calls(),1);
 }finally{await f.cleanup();}
});
test('real PG: finalization failure after DHL booking rolls back atomically and retains original durable guard',{skip:!url},async()=>{
 const f=await fixture();try{
  const r=await f.service.draft(f.input(),'admin');
  await f.pool.query(`CREATE FUNCTION reject_return_finalization() RETURNS TRIGGER LANGUAGE plpgsql AS $$ BEGIN IF NEW.status='created' THEN RAISE EXCEPTION 'mock DB disk failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER fail_finalization BEFORE UPDATE ON dhl_returns FOR EACH ROW EXECUTE FUNCTION reject_return_finalization();`);
  await code(f.service.label(r.id,{requestId:randomUUID()},'admin'),'OUTCOME_UNKNOWN');
  assert.equal((await f.service.get(r.id)).status,'creating');assert.equal((await f.pool.query('SELECT state FROM dhl_return_operations WHERE return_id=$1',[r.id])).rows[0].state,'pending');
  await f.service.label(r.id,{requestId:randomUUID()},'admin');assert.equal(f.calls(),1);
 }finally{await f.cleanup();}
});
test('isolated schema migration and router integration never add business-startup blocking',{skip:false},async()=>{
 const sql=await readFile(new URL('../drizzle/migrations/0045_dhl_returns.sql',import.meta.url),'utf8');const index=await readFile(new URL('./index.ts',import.meta.url),'utf8');
 assert.doesNotMatch(sql.replace(/^--.*$/gm,''),/UPDATE orders|ALTER TABLE orders|DELETE FROM|DROP TABLE|stock_history|payments/);assert.match(sql,/state IN \('pending','unknown','succeeded'\)/);
 assert.match(index,/app.use\(dhlReturnsRouter\)/);assert.doesNotMatch(index,/ensureDhlReturnsSchema|isDhlReturnsSchemaReady/);
 const store=new PgDhlReturnsStore(async()=>null,async()=>{throw Error('no permission');});await code(store.list(),'RETURNS_UNAVAILABLE');
});

test('real PG: lost draft response is recovered by UUID after service restart; missing lookup stays null and never books',{skip:!url},async()=>{
 const f=await fixture();try{
  const input=f.input();const draft=await f.service.draft(input,'admin');
  const restarted=new DhlReturnsService(new PgDhlReturnsStore(async()=>f.pool,async()=>{}),f.api);
  assert.deepEqual(await restarted.byRequest(input.requestId.toUpperCase()),draft);
  assert.equal(await restarted.byRequest(randomUUID()),null);
  assert.equal((await f.pool.query('SELECT COUNT(*) FROM dhl_returns')).rows[0].count,'1');
  assert.equal((await f.pool.query('SELECT COUNT(*) FROM dhl_return_operations')).rows[0].count,'0');assert.equal(f.calls(),0);
 }finally{await f.cleanup();}
});
test('real PG: returns never block existing order/customer deletion; historical identity and documents survive',{skip:!url},async()=>{
 const f=await fixture();try{
  // Run the real existing no-restock deletion service against mapped order columns.
  const existing=new Set(['order_id','customer_id','status','tracking_number','total','stock_marker']);
  for(const column of getTableConfig(orders).columns){
   const type=column.enumValues?.length?'TEXT':column.getSQLType();
   if(!existing.has(column.name))await f.pool.query(`ALTER TABLE orders ADD COLUMN "${column.name}" ${type}`);
  }
  await f.pool.query(`CREATE TABLE order_items(id SERIAL PRIMARY KEY,order_id VARCHAR(32));
    CREATE TABLE priority_order_actions(order_id TEXT,action TEXT,reason TEXT,actor TEXT,stock_units INTEGER);
    CREATE TABLE partner_transactions(order_id TEXT);CREATE TABLE kwk_ledger(order_id TEXT);CREATE TABLE kwk_referrals(order_id TEXT);
    CREATE TABLE invoices(order_number TEXT);
    CREATE TABLE customer_communications(id SERIAL PRIMARY KEY,customer_id INTEGER);
    INSERT INTO customer_communications(customer_id) VALUES(41);
    INSERT INTO order_items(order_id) VALUES('INTERNAL-41');
    UPDATE orders SET status='offen',tracking_number=NULL WHERE order_id='INTERNAL-41';`);
  const db=drizzle(f.pool);
  const input=f.input({orderId:'INTERNAL-41'});const draft=await f.service.draft(input,'admin');
  await f.service.label(draft.id,{requestId:randomUUID()},'admin');
  const before=await f.service.get(draft.id);
  assert.deepEqual(await deleteOrderAtomically(db,'INTERNAL-41',false,'admin'),{success:true,restoredStock:0});
  assert.equal((await f.pool.query("SELECT COUNT(*) FROM order_items WHERE order_id='INTERNAL-41'")).rows[0].count,'0');
  assert.deepEqual(await deleteOrderAtomically(db,'INTERNAL-41',false,'admin'),{success:true,restoredStock:0,alreadyDeleted:true});
  assert.deepEqual(await f.service.get(draft.id),{...before,orderId:null});
  // Exact existing customerRouter.delete statements; no global DB/provider override.
  await db.delete(customerCommunications).where(eq(customerCommunications.customerId,41));
  await db.delete(customers).where(eq(customers.id,41));
  const historic=await f.service.get(draft.id);assert.deepEqual(historic,{...before,orderId:null});
  assert.equal(historic.customerId,41);assert.equal(historic.customerName,'PG Test Kunde');assert.deepEqual(historic.sender,sender);
  assert.deepEqual(await f.store.document(draft.id,'pdf'),testPdf);assert.deepEqual(await f.store.document(draft.id,'qr'),testPng);
  assert.deepEqual(await f.service.byRequest(input.requestId),historic);
  await code(f.service.draft(f.input(),'admin'),'CUSTOMER_NOT_FOUND');assert.equal(f.calls(),1);
 }finally{await f.cleanup();}
});
