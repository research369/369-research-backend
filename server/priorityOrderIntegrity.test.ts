import assert from 'node:assert/strict';
import test,{before,after,beforeEach,mock} from 'node:test';
import pg from 'pg';
import {readFile} from 'node:fs/promises';
import {sql} from 'drizzle-orm';
import {ENV} from './env.js';
import {getDb,getPool,closeDb} from './db.js';
import {orderRouter} from './orderRouter.js';
import {ensurePackWorkspace} from './packWorkspace.js';
import {ensureGoodieSchema} from './goodieSchema.js';
import {ensureAdminChangeLogSchema} from './adminChangeLogService.js';
import {ensureCustomerOrderBlockSchema} from './customerOrderBlockService.js';
import {ensurePriorityOrderIntegritySchema,checkoutFingerprint,runOrderTask,queueOrderTask} from './priorityOrderIntegrity.js';
import {lockOrder,returnOrderStock,deleteOrderAtomically} from './orderStockReturnService.js';
import {orders,articles,stockHistory,orderItems} from '../drizzle/schema.js';
import {eq} from 'drizzle-orm';
import { createKwkToken, createKwkDemoToken } from './kwkAuth.js';
import { syncKwkAccountCache, redeemCredit } from './kwkService.js';
import { ensureAccountSecuritySchema } from './accountSecuritySchema.js';
import { ensurePermissionsSchema } from './permissionsSchema.js';
import { ensurePartnerFinancialSchema } from './partnerFinancialSchema.js';
import { ensureCustomerDataChangeSchema, resolveCheckoutCustomerDataChange, createCustomerDataChangeConfirmation } from './customerDataChangeService.js';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { createExternalAgentRouter } from './externalAgentRouter.js';
import { createExternalAgent } from './externalAgentService.js';
import { ensureExternalAgentSchema } from './externalAgentSchema.js';
import { markPaidManuallyAction } from './manualPaidMarkService.js';
// ONLY dedicated reserved local PostgreSQL; no env URL, HTTP or provider keys.
const local = 'postgresql://priority_local@127.0.0.1:56439/postgres';
let pool:any, db:any, external=0;
function caller() {return orderRouter.createCaller({req:{headers:{}},res:{},user:{id:1,username:'local-admin',role:'admin'}} as any);}
function input(extra:any={}) {return {
  orderSource:'shop',sendOrderConfirmation:false,checkoutIdempotencyKey:'a'.repeat(64),
  items:[{name:'Synthetic',dosage:'10 mg',shopProductId:'synthetic',price:20,quantity:1,type:'peptide'}],
  customer:{firstName:'Synthetic',lastName:'Owner',email:'synthetic@example.test',phone:'+41790000000',street:'Local',houseNumber:'1',zip:'8000',city:'Local',country:'CH'},
  subtotal:20,discount:0,discountCode:null,shipping:18,shippingCountry:'ch',total:38,paymentMethod:'SEPA',date:'2026-11-06',...extra,
} as any;}
before(async()=>{
  assert.equal(process.env.DATABASE_URL,'');
  mock.method(globalThis,'fetch',async()=>{external++;throw Error('NETWORK_FORBIDDEN');});
  await closeDb(); ENV.databaseUrl=local; ENV.resendApiKey='';ENV.bunqApiKey='';ENV.dhlApiKey='';ENV.dhlTrackingApiKey='';ENV.forgeApiKey='';
  pool=await getPool();db=await getDb();
  await pool.query(`CREATE TABLE IF NOT EXISTS substitution_config(id integer primary key,enabled boolean);
    INSERT INTO substitution_config VALUES(1,false) ON CONFLICT DO NOTHING;
    CREATE SEQUENCE IF NOT EXISTS priority_test_order_seq;
    CREATE OR REPLACE FUNCTION next_order_id() RETURNS text LANGUAGE sql AS $$ SELECT 'TEST-' || nextval('priority_test_order_seq')::text $$;`);
  await ensurePackWorkspace();await ensureCustomerOrderBlockSchema();await ensureGoodieSchema();await ensureAdminChangeLogSchema();await ensurePriorityOrderIntegritySchema();
  await ensurePermissionsSchema();await ensureAccountSecuritySchema();await ensurePartnerFinancialSchema();
  await ensureCustomerDataChangeSchema();
  await ensurePriorityOrderIntegritySchema(); // idempotent migration repeat
});
beforeEach(async()=>{
 external=0;
 await pool.query(`DROP TRIGGER IF EXISTS priority_fail_item ON order_items;
   DROP TRIGGER IF EXISTS priority_fail_delete ON orders;
   DROP TRIGGER IF EXISTS priority_fail_kwk_cancel ON kwk_ledger;
   DROP TRIGGER IF EXISTS priority_fail_cache ON kwk_accounts;
   TRUNCATE customer_data_change_confirmations,customer_data_change_events,goodie_assignments,priority_stock_returns,priority_order_actions,priority_order_tasks,priority_checkout_receipts,stock_history,order_items,orders,customers,articles,partners,partner_programs,kwk_accounts,partner_transactions,kwk_ledger,kwk_referrals,invoices,shop_settings CASCADE;
   INSERT INTO articles(id,sku,name,shop_product_id,stock,is_active,shop_visible,category,selling_price,sale_price,variants)
   VALUES(9001,'SYNTHETIC-10MG','Synthetic (10 mg)','synthetic',10,1,1,'Peptide',20,0,'[]'),
   (9002,'SUBSTITUTED-5MG','Actual replacement (5 mg)','replacement',4,1,1,'Peptide',10,0,'[]'),
   (9003,'BAC-10ML','Actual BAC','bac-wasser',10,1,1,'Zubehör',5,0,'[]');
   INSERT INTO customers(id,customer_number,name,first_name,last_name,email,phone,street,house_number,zip,city,country)
   VALUES(9001,'999001','Synthetic Owner','Synthetic','Owner','synthetic@example.test','+41790000000','Local','1','8000','Local','CH');
   INSERT INTO kwk_accounts(id,kwk_number,referral_code,name,email,phone,password_hash)
   VALUES(1,'KWK-1','KWK-1','Synthetic KWK','kwk1@example.test','1','unused'),(2,'KWK-2','KWK-2','Synthetic KWK 2','kwk2@example.test','2','unused');
   INSERT INTO shop_settings(key,value) VALUES('address_validation_enabled','false');`);
});
after(async()=>{await closeDb();ENV.databaseUrl='';mock.restoreAll();});
async function count(table:string) {return Number((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n);}
async function stock(id=9001) {return (await pool.query('SELECT stock FROM articles WHERE id=$1',[id])).rows[0].stock;}
async function seedOrder(orderId='RETURN',extra:any={}) {
 await db.insert(orders).values({orderId,firstName:'Synthetic',lastName:'Owner',email:'synthetic@example.test',phone:'',street:'Local',houseNumber:'1',zip:'8000',city:'Local',country:'CH',subtotal:'20',discount:'0',shipping:'18',shippingCountry:'ch',total:'38',paymentMethod:'SEPA',status:'offen',orderDate:new Date(),...extra});
 await db.insert(orderItems).values({orderId,name:'Original requested variant',type:'peptide',price:'20',quantity:1});
}
async function movement(orderId:string,articleId:number,change:number,type='verkauf') {
 const before=await stock(articleId);await pool.query('UPDATE articles SET stock=stock+$1 WHERE id=$2',[change,articleId]);
 const row=await pool.query('INSERT INTO stock_history(article_id,change_type,quantity_before,quantity_change,quantity_after,order_id) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',[articleId,type,before,change,before+change,orderId]);return row.rows[0].id;
}
test('packing manifest uses the booked physical stock ID and quantity',async()=>{
 const order=await caller().create(input());
 const result=await pool.query(`SELECT m.article_id,m.units FROM pack_line_articles m
   JOIN order_items i ON i.id=m.item_id WHERE i.order_id=$1`,[order.orderId]);
 assert.deepEqual(result.rows,[{article_id:9001,units:1}]);
});
test('admin can add a cartridge preparation for an exact vial without a separate stock deduction', async () => {
  const { orderId } = await caller().create(input());
  const [existing] = (await pool.query('SELECT id,name,dosage,variant,type,article_id,price,quantity FROM order_items WHERE order_id=$1', [orderId])).rows;
  const edit = {
    orderId, adminAmendment: true, subtotal: 30, discount: 0, shipping: 18, total: 48,
    items: [
      { ...existing, variant: existing.variant ?? undefined, price: Number(existing.price), articleId: existing.article_id },
      { name: 'Actual replacement (5 mg)', dosage: '5 mg', type: 'peptide', price: 10, quantity: 1, articleId: 9002, packAsCartridge: true },
    ],
  };
  await assert.rejects(caller().update({
    ...edit, items: [edit.items[0], { ...edit.items[1], name: 'Actual BAC', articleId: 9003 }],
  }), /ORDER_PACK_CARTRIDGE_VIAL_REQUIRED/);
  await assert.rejects(caller().update({
    ...edit, items: [edit.items[0], { ...edit.items[1], dosage: '30 mg' }],
  }), /ORDER_PACK_CARTRIDGE_VIAL_REQUIRED/);
  assert.equal(await stock(9003), 10);
  await caller().update(edit);
  assert.equal(await stock(9001), 9);
  assert.equal(await stock(9002), 3);
  assert.deepEqual((await pool.query(
    'SELECT article_id,quantity,is_plug_play FROM order_items WHERE order_id=$1 AND article_id=9002', [orderId],
  )).rows, [{article_id:9002, quantity:1, is_plug_play:true}]);
  assert.equal(await count('stock_history'), 2);
  assert.equal(external, 0);
});
test('actual router: identical-key concurrent requests commit one receipt/order/stock movement',async()=>{
 const [a,b]=await Promise.all([caller().create(input()),caller().create(input())]);
 assert.equal(a.orderId,b.orderId);assert.equal(await count('orders'),1);assert.equal(await count('priority_checkout_receipts'),1);assert.equal(await count('stock_history'),1);assert.equal(await stock(),9);assert.equal(external,0);
 const c=await caller().create(input({date:'2026-11-07'}));assert.equal(c.orderId,a.orderId);assert.equal(await stock(),9);
});
test('actual router: different payload with same key conflicts and exposes no status PII',async()=>{
 const a=await caller().create(input());
 await assert.rejects(caller().create(input({items:[{...input().items[0],quantity:2}],subtotal:40,total:58})),/CHECKOUT_INTENT_CONFLICT/);
 const parsed={storeKey:'369research',communicationLanguage:'de',...input(),customer:{deliveryType:'home',...input().customer}};
 const status=await caller().checkoutStatus({checkoutIdempotencyKey:input().checkoutIdempotencyKey,payloadFingerprint:checkoutFingerprint(parsed)});
 assert.deepEqual(status,{state:'committed',orderId:a.orderId});
 assert.deepEqual(await caller().checkoutStatus({checkoutIdempotencyKey:input().checkoutIdempotencyKey,payloadFingerprint:'b'.repeat(64)}),{state:'not_found'});
 assert.equal(await count('orders'),1);
});
test('actual router: item insert failure rolls back receipt, order and stock; same key remains retryable',async()=>{
 await pool.query(`CREATE OR REPLACE FUNCTION priority_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'LOCAL_INJECTED'; END $$;
 CREATE TRIGGER priority_fail_item BEFORE INSERT ON order_items FOR EACH ROW EXECUTE FUNCTION priority_fail();`);
 await assert.rejects(caller().create(input()),/Failed query|LOCAL_INJECTED/);
 assert.equal(await count('orders'),0);assert.equal(await count('priority_checkout_receipts'),0);assert.equal(await stock(),10);assert.equal(await count('stock_history'),0);
 await pool.query('DROP TRIGGER priority_fail_item ON order_items');await caller().create(input());assert.equal(await stock(),9);
});
test('actual router: CRM failure after commit returns success and durable repair task, replay no retry',async()=>{
 const original=pool.query.bind(pool); const intercept=mock.method(pool,'query',async(q:any,v?:any)=>{
   if(typeof q==='string' && /SELECT total, status, order_date/.test(q)) throw Error('LOCAL_CRM_FAILURE');return original(q,v);
 });
 const a=await caller().create(input());intercept.mock.restore();
 assert.equal(a.success,true);assert.equal(await count('orders'),1);
 assert.equal((await pool.query("SELECT state FROM priority_order_tasks WHERE order_id=$1 AND task='customer_metrics'",[a.orderId])).rows[0].state,'repair_required');
 await caller().create(input());assert.equal(await stock(),9);
});
test('actual task: payment instruction failure never rejects commit, mail unknown never auto-retries',async()=>{
 await db.transaction(async(tx:any)=>{await queueOrderTask(tx,'TASK','payment_instructions');await queueOrderTask(tx,'TASK','order_confirmation');});
 assert.equal(await runOrderTask(db,'TASK','payment_instructions',async()=>{throw Error('LOCAL_CONFIG_FAILURE');}),null);
 let sends=0;await runOrderTask(db,'TASK','order_confirmation',async()=>{sends++;throw Error('LOCAL_UNKNOWN');},true);
 await runOrderTask(db,'TASK','order_confirmation',async()=>{sends++;},true);assert.equal(sends,1);
 assert.equal((await pool.query("SELECT state FROM priority_order_tasks WHERE order_id='TASK' AND task='order_confirmation'")).rows[0].state,'unknown');
});
test('actual router: negative/fractional quantity rejected; duplicate demand rolls back instead of partial sale',async()=>{
 await assert.rejects(caller().create(input({items:[{...input().items[0],quantity:-1}]})));
 await assert.rejects(caller().create(input({items:[{...input().items[0],quantity:0.5}]})));
 await pool.query('UPDATE articles SET stock=1 WHERE id=9001');
 // Current shared-stock planning rejects the second line before stock movement.
 // Keep the rollback assertions; expect the actual public shortage response.
 await assert.rejects(caller().create(input({items:[input().items[0],input().items[0]],subtotal:40,total:58})),/Folgende Artikel sind nicht mehr verfügbar: Synthetic \(10 mg\) \(Bestand: 0\)\. Bitte entferne sie aus dem Warenkorb\./);
 assert.equal(await count('orders'),0);assert.equal(await stock(),1);assert.equal(await count('stock_history'),0);
});
test('actual public router: client accessory type cannot bypass catalog peptide inventory',async()=>{
 await caller().create(input({items:[{...input().items[0],type:'accessory'}]}));assert.equal(await stock(),9);
});
test('actual router: legacy no-key remains callable',async()=>{
 await caller().create(input({checkoutIdempotencyKey:undefined}));assert.equal(await count('orders'),1);
});
test('actual router: cancellation returns exact replacement and BAC movements once under race',async()=>{
 await seedOrder();const a=await movement('RETURN',9002,-2);const b=await movement('RETURN',9003,-1);
 // Negative local correction is not a sale and must never be returned.
 await movement('RETURN',9001,-3,'korrektur');
 const [x,y]=await Promise.all([caller().cancel({orderId:'RETURN',restock:true,reason:'Local explicit cancellation'}),caller().cancel({orderId:'RETURN',restock:true,reason:'Local explicit cancellation'})]);
 assert.equal(x.restoredStock+y.restoredStock,3);assert.equal(await stock(9002),4);assert.equal(await stock(9003),10);assert.equal(await stock(),7);
 assert.equal(await count('priority_stock_returns'),2);assert.deepEqual((await pool.query('SELECT original_movement_id FROM priority_stock_returns ORDER BY original_movement_id')).rows.map((r:any)=>r.original_movement_id),[a,b]);
 assert.equal(x.financialRepairRequired,false);assert.equal(y.financialRepairRequired,false);assert.equal(await count('priority_order_tasks'),0);
});
test('actual service: later error rolls status/stock/return mappings back together',async()=>{
  await seedOrder();await movement('RETURN',9002,-2);
 await assert.rejects(db.transaction(async(tx:any)=>{const o=await lockOrder(tx,'RETURN');await returnOrderStock(tx,o,'Local rollback','Admin');await tx.update(orders).set({status:'storniert'}).where(eq(orders.orderId,'RETURN'));throw Error('LOCAL_LATE_ERROR');}),/LOCAL_LATE_ERROR/);
 assert.equal(await stock(9002),2);assert.equal(await count('priority_stock_returns'),0);assert.equal((await pool.query("SELECT status FROM orders WHERE order_id='RETURN'")).rows[0].status,'offen');
});
test('actual router: unproven history and unlinked prior positive return fail closed',async()=>{
 await seedOrder();await assert.rejects(caller().cancel({orderId:'RETURN',restock:true,reason:'Local explicit cancellation'}),/ORDER_STOCK_HISTORY_REVIEW_REQUIRED/);
 await movement('RETURN',9002,-2);await movement('RETURN',9002,1,'retoure');
 await assert.rejects(caller().cancel({orderId:'RETURN',restock:true,reason:'Local explicit cancellation'}),/ORDER_STOCK_HISTORY_REVIEW_REQUIRED/);assert.equal(await count('priority_stock_returns'),0);
});
test('actual router: shipped cancellation no-restock allowed but automatic return/delete blocked',async()=>{
 await seedOrder('SHIPPED',{status:'versendet',shippedAt:new Date()});await movement('SHIPPED',9002,-1);
 await assert.rejects(caller().cancel({orderId:'SHIPPED',restock:true,reason:'Local explicit cancellation'}),/MANUAL_REVIEW/);
 await caller().cancel({orderId:'SHIPPED',restock:false,reason:'Local explicit cancellation'});
 await assert.rejects(caller().delete({orderId:'SHIPPED'}),/MANUAL_REVIEW/);assert.equal(await stock(9002),3);
});
test('actual router: delete financial/invoice-linked orders blocked without losing items',async()=>{
 await seedOrder('PAID',{status:'bezahlt',paidAt:new Date()});await assert.rejects(caller().deleteNoRestock({orderId:'PAID'}),/FINANCIAL_CORRECTION_REVIEW/);
 assert.equal(await count('order_items'),1);
 await seedOrder('INVOICE');await pool.query("INSERT INTO invoices(invoice_number,order_number,date,date_iso,total_gross,html) VALUES('LOCAL-INVOICE','INVOICE','06.11.2026','2026-11-06',38,'local')");
 await assert.rejects(caller().delete({orderId:'INVOICE'}),/FINANCIAL_CORRECTION_REVIEW/);assert.equal(await count('order_items'),2);
});
test('actual router: delete restock fails atomically if final header deletion fails; retry one return/audit',async()=>{
 await seedOrder();await movement('RETURN',9002,-2);
 await pool.query('CREATE TRIGGER priority_fail_delete BEFORE DELETE ON orders FOR EACH ROW EXECUTE FUNCTION priority_fail()');
 await assert.rejects(caller().delete({orderId:'RETURN'}),/Failed query|LOCAL_INJECTED/);
 assert.equal(await stock(9002),2);assert.equal(await count('order_items'),1);assert.equal(await count('priority_stock_returns'),0);
 await pool.query('DROP TRIGGER priority_fail_delete ON orders');const a=await caller().delete({orderId:'RETURN'});const b=await caller().delete({orderId:'RETURN'});
 assert.equal(a.restoredStock,2);assert.equal(b.alreadyDeleted,true);assert.equal(await stock(9002),4);assert.equal(await count('orders'),0);assert.equal(await count('priority_stock_returns'),1);
});
test('actual router: no-restock delete also rolls back item removal when header fails',async()=>{
 await seedOrder();await pool.query('CREATE TRIGGER priority_fail_delete BEFORE DELETE ON orders FOR EACH ROW EXECUTE FUNCTION priority_fail()');
 await assert.rejects(caller().deleteNoRestock({orderId:'RETURN'}));assert.equal(await count('order_items'),1);
});
test('actual router: edit item failure rolls financial header and positions back also when paid; paid edit succeeds after failure clears',async()=>{
 await seedOrder();await pool.query(`CREATE TRIGGER priority_fail_item BEFORE INSERT OR UPDATE ON order_items FOR EACH ROW EXECUTE FUNCTION priority_fail()`);
 await assert.rejects(caller().update({orderId:'RETURN',items:[{name:'Original requested variant',type:'peptide',price:30,quantity:1}],subtotal:30,discount:0,shipping:18,total:48}));
 assert.equal((await pool.query("SELECT total FROM orders WHERE order_id='RETURN'")).rows[0].total,'38.00');assert.equal(await count('order_items'),1);
 await pool.query("UPDATE orders SET paid_at=now() WHERE order_id='RETURN'");
 await assert.rejects(caller().update({orderId:'RETURN',items:[{name:'Original requested variant',type:'peptide',price:30,quantity:1}],subtotal:30,discount:0,shipping:18,total:48}),/Failed query|LOCAL_INJECTED/);
 assert.equal((await pool.query("SELECT total FROM orders WHERE order_id='RETURN'")).rows[0].total,'38.00');assert.equal(await count('priority_order_actions'),0);
 await pool.query('DROP TRIGGER priority_fail_item ON order_items');
 assert.equal((await caller().update({orderId:'RETURN',items:[{name:'Original requested variant',type:'peptide',price:30,quantity:1}],subtotal:30,discount:0,shipping:18,total:48})).success,true);
 assert.equal((await pool.query("SELECT total FROM orders WHERE order_id='RETURN'")).rows[0].total,'48.00');assert.equal(await count('priority_order_actions'),1);
});

test('actual router: positive local correction never becomes an automatic second return',async()=>{
 await seedOrder();await movement('RETURN',9002,-2);await movement('RETURN',9002,1,'korrektur');
 await assert.rejects(caller().cancel({orderId:'RETURN',restock:true,reason:'Local explicit cancellation'}),/ORDER_STOCK_HISTORY_REVIEW_REQUIRED/);assert.equal(await count('priority_stock_returns'),0);
});
test('actual router: status-only cancellation does not silently restock and persists financial repair',async()=>{
  await seedOrder();await movement('RETURN',9002,-2);
  const r=await caller().updateStatus({orderId:'RETURN',status:'storniert'});
  assert.equal(r.success,true);assert.equal(r.financialRepairRequired,false);assert.equal(await count('priority_order_tasks'),0);assert.equal(await stock(9002),2);assert.equal(await count('priority_stock_returns'),0);
});
test('actual router: successful explicit article edit includes removed positions in same-tx stock plan',async()=>{
  await seedOrder();await db.update(orderItems).set({articleId:9002}).where(eq(orderItems.orderId,'RETURN'));
 await movement('RETURN',9002,-1);
 const id=(await pool.query("SELECT id FROM order_items WHERE order_id='RETURN'")).rows[0].id;
 await caller().update({orderId:'RETURN',items:[{name:'New explicit inventory item',type:'peptide',price:20,quantity:2,articleId:9001}],subtotal:40,discount:0,shipping:18,total:58});
 assert.equal(await stock(9002),4);assert.equal(await stock(),8);assert.equal(await count('priority_stock_returns'),1);
 await caller().cancel({orderId:'RETURN',restock:true,reason:'Local cancel after edit'});assert.equal(await stock(),10);assert.equal(await stock(9002),4);assert.equal(await count('priority_stock_returns'),2);
});

test('actual router: cancellation with original returns cannot reopen and reship without review',async()=>{
 await seedOrder();await movement('RETURN',9002,-1);await caller().cancel({orderId:'RETURN',restock:true,reason:'Local deliberate cancel'});
 await assert.rejects(caller().updateStatus({orderId:'RETURN',status:'offen'}),/REOPEN_REVIEW_REQUIRED/);assert.equal(await stock(9002),4);
});
test('actual router: repeated explicit item edits recognize already returned originals',async()=>{
 await seedOrder();await db.update(orderItems).set({articleId:9002}).where(eq(orderItems.orderId,'RETURN'));await movement('RETURN',9002,-1);
 for(const quantity of [2,3]) await caller().update({orderId:'RETURN',items:[{name:'New explicit inventory item',type:'peptide',price:20,quantity,articleId:9001}],subtotal:20*quantity,discount:0,shipping:18,total:20*quantity+18});
 assert.equal(await stock(9002),4);assert.equal(await stock(),7);
 await caller().cancel({orderId:'RETURN',restock:true,reason:'Local cancellation after two edits'});assert.equal(await stock(),10);
});

test('actual finance adapter: second ledger failure rolls back first ledger and status with caller transaction',async()=>{
 const {reverseOrderFinancesInTransaction}=await import('./priorityOrderFinancialAdapter.js');
 await seedOrder('FINANCE');
 await assert.rejects(db.transaction(async(tx:any)=>{
  await lockOrder(tx,'FINANCE');await tx.update(orders).set({status:'storniert'}).where(eq(orders.orderId,'FINANCE'));
  await reverseOrderFinancesInTransaction(tx,'FINANCE',{
   partner:async(_id,client)=>{await client.query("INSERT INTO priority_order_tasks(order_id,task,state) VALUES($1,'fake_partner','done')",['FINANCE']);},
   kwk:async()=>{throw Error('LOCAL_SECOND_LEDGER_FAILURE');},
  });
 }),/LOCAL_SECOND_LEDGER_FAILURE/);
 assert.equal((await pool.query("SELECT status FROM orders WHERE order_id='FINANCE'")).rows[0].status,'offen');
 assert.equal(await count('priority_order_tasks'),0);
});
test('actual finance adapter: shared adapter writes and order status commit together on success',async()=>{
 const {reverseOrderFinancesInTransaction}=await import('./priorityOrderFinancialAdapter.js');await seedOrder('FINANCE');
 const r=await db.transaction(async(tx:any)=>{
  await lockOrder(tx,'FINANCE');await tx.update(orders).set({status:'storniert'}).where(eq(orders.orderId,'FINANCE'));
  return reverseOrderFinancesInTransaction(tx,'FINANCE',{
   partner:async(_id,client)=>{await client.query("INSERT INTO priority_order_tasks(order_id,task,state) VALUES($1,'fake_partner','done')",['FINANCE']);},
   kwk:async(_id,client)=>{await client.query("INSERT INTO priority_order_tasks(order_id,task,state) VALUES($1,'fake_kwk','done')",['FINANCE']);},
  });
 });assert.equal(r.repairRequired,false);assert.equal(await count('priority_order_tasks'),2);assert.equal((await pool.query("SELECT status FROM orders WHERE order_id='FINANCE'")).rows[0].status,'storniert');
});

async function seedFinancialCancellation() {
  await seedOrder('INTEGRATED',{partnerSourceId:9,partnerNumber:'OWN9',creditUsed:'10',kwkCreditOwnerId:1});
  await movement('INTEGRATED',9002,-2);
  await pool.query(`INSERT INTO partners(id,name,email,code,partner_number,credit_balance) VALUES(9,'Synthetic partner','partner@example.test','TEST','OWN9',90);
    INSERT INTO partner_transactions(partner_id,order_id,type,amount,balance_after,status) VALUES(9,'INTEGRATED','einloesung',-10,90,'normal');
    INSERT INTO kwk_ledger(kwk_id,order_id,type,amount,status) VALUES
      (1,NULL,'manual_correction',50,'confirmed'),(1,'INTEGRATED','redeemed',-12,'confirmed'),
      (2,NULL,'manual_correction',50,'confirmed'),(2,'INTEGRATED','credit_released',9,'confirmed');
    INSERT INTO kwk_referrals(kwk_id,order_id) VALUES(2,'INTEGRATED');`);
  await syncKwkAccountCache(1,pool);await syncKwkAccountCache(2,pool);
}
async function integratedState() {
  return {
    order:(await pool.query("SELECT status,cancelled_at FROM orders WHERE order_id='INTEGRATED'")).rows[0],
    partner:(await pool.query('SELECT credit_balance FROM partners WHERE id=9')).rows[0],
    entries:(await pool.query('SELECT id,status,amount FROM partner_transactions ORDER BY id')).rows,
    ledger:(await pool.query('SELECT id,kwk_id,type,status,amount FROM kwk_ledger ORDER BY id')).rows,
    caches:(await pool.query('SELECT id,credit_available,credit_pending,credit_redeemed FROM kwk_accounts ORDER BY id')).rows,
    referral:(await pool.query('SELECT status FROM kwk_referrals')).rows,
    stock:await stock(9002),history:await count('stock_history'),returns:await count('priority_stock_returns'),actions:await count('priority_order_actions'),
  };
}
test('ACTUAL Order.cancel: second real KWK ledger failure rolls Partner, order, stock and caches back; positive retry/racing replay commits once',async()=>{
  await seedFinancialCancellation();const before=await integratedState();
  await pool.query(`CREATE OR REPLACE FUNCTION priority_cancel_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.type='cancelled' THEN RAISE EXCEPTION 'LOCAL_REAL_KWK_FAILURE'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER priority_fail_kwk_cancel BEFORE INSERT ON kwk_ledger FOR EACH ROW EXECUTE FUNCTION priority_cancel_fail();`);
  await assert.rejects(caller().cancel({orderId:'INTEGRATED',restock:true,reason:'Local integrated rollback'}),e=>/LOCAL_REAL_KWK_FAILURE|Failed query/.test(String(e)));
  assert.deepEqual(await integratedState(),before);assert.equal(external,0);
  await pool.query('DROP TRIGGER priority_fail_kwk_cancel ON kwk_ledger');
  const results=await Promise.all([caller().cancel({orderId:'INTEGRATED',restock:true,reason:'Local integrated retry'}),caller().cancel({orderId:'INTEGRATED',restock:true,reason:'Local integrated retry'})]);
  assert.equal(results.reduce((s,r)=>s+r.restoredStock,0),2);assert(results.every(r=>r.financialRepairRequired===false));
  const committed=await integratedState();assert.equal(committed.order.status,'storniert');assert(committed.order.cancelled_at);
  assert.equal(committed.partner.credit_balance,'100.00');assert.deepEqual(committed.entries.map((r:any)=>r.status),['storniert']);
  assert.deepEqual(committed.caches.map((r:any)=>r.credit_available),['50.00','50.00']);
  assert.equal(committed.ledger.filter((r:any)=>r.type==='cancelled').length,2);assert.equal(committed.stock,4);assert.equal(committed.returns,1);
  await caller().cancel({orderId:'INTEGRATED',restock:true,reason:'Local integrated replay'});
  assert.deepEqual(await integratedState(),committed);assert.equal(external,0);
});
test('ACTUAL Order.cancel: cache failure after Partner and KWK writes rolls all state back',async()=>{
  await seedFinancialCancellation();const before=await integratedState();
  await pool.query(`CREATE OR REPLACE FUNCTION priority_cache_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'LOCAL_REAL_CACHE_FAILURE'; END $$;
    CREATE TRIGGER priority_fail_cache BEFORE UPDATE ON kwk_accounts FOR EACH ROW EXECUTE FUNCTION priority_cache_fail();`);
  await assert.rejects(caller().cancel({orderId:'INTEGRATED',restock:true,reason:'Local integrated cache rollback'}),e=>/LOCAL_REAL_CACHE_FAILURE|Failed query/.test(String(e)));
  assert.deepEqual(await integratedState(),before);assert.equal(external,0);
});
async function seedCheckoutCredit() {
  await pool.query("INSERT INTO kwk_ledger(kwk_id,type,amount,status) VALUES(1,'manual_correction',50,'confirmed')");
  await syncKwkAccountCache(1,pool);
}
const kwkInput=(extra:any={})=>input({kwkCreditUsed:10,kwkCreditKwkId:2,kwkCreditToken:createKwkToken(1),...extra});
test('ACTUAL checkout: productive auth ignores browser owner; owner/debit/cache commit together and receipt replay no double debit',async()=>{
  await seedCheckoutCredit();const [a,b]=await Promise.all([caller().create(kwkInput()),caller().create(kwkInput())]);
  assert.equal(a.orderId,b.orderId);assert.equal(await count('orders'),1);
  const o=(await pool.query('SELECT kwk_credit_owner_id,kwk_credit_requested,kwk_credit_used FROM orders')).rows[0];
  assert.deepEqual(o,{kwk_credit_owner_id:1,kwk_credit_requested:'10.00',kwk_credit_used:'10.00'});
  assert.equal((await pool.query("SELECT count(*)::int n FROM kwk_ledger WHERE type='redeemed'")).rows[0].n,1);
  assert.equal((await pool.query('SELECT credit_available FROM kwk_accounts WHERE id=1')).rows[0].credit_available,'40.00');
  assert.equal(await stock(),9);await caller().create(kwkInput());assert.equal(await stock(),9);assert.equal(external,0);
});
test('ACTUAL checkout: post-debit item failure rolls owner/order/receipt/debit/cache and stock back',async()=>{
  await seedCheckoutCredit();
  await pool.query('CREATE TRIGGER priority_fail_item BEFORE INSERT ON order_items FOR EACH ROW EXECUTE FUNCTION priority_fail()');
  await assert.rejects(caller().create(kwkInput()),/Failed query|LOCAL_INJECTED/);
  assert.equal(await count('orders'),0);assert.equal(await count('priority_checkout_receipts'),0);assert.equal(await stock(),10);assert.equal(await count('stock_history'),0);
  assert.equal((await pool.query("SELECT count(*)::int n FROM kwk_ledger WHERE type='redeemed'")).rows[0].n,0);
  assert.equal((await pool.query('SELECT credit_available FROM kwk_accounts WHERE id=1')).rows[0].credit_available,'50.00');
});
test('ACTUAL checkout: demo/revoked/deactivated sessions denied before any order or stock writes',async()=>{
  await seedCheckoutCredit();
  await assert.rejects(caller().create(kwkInput({kwkCreditToken:createKwkDemoToken(1)})),/AUTHENTIFIZIERUNG/);
  await pool.query('UPDATE kwk_accounts SET session_version=1 WHERE id=1');
  await assert.rejects(caller().create(kwkInput()),/AUTHENTIFIZIERUNG/);
  await pool.query("UPDATE kwk_accounts SET session_version=0,status='deaktiviert' WHERE id=1");
  await assert.rejects(caller().create(kwkInput()),/AUTHENTIFIZIERUNG/);
  assert.equal(await count('orders'),0);assert.equal(await stock(),10);assert.equal(await count('stock_history'),0);assert.equal(external,0);
});
test('ACTUAL checkout: revocation after initial auth is rechecked after owner lock and rolls transaction back',async()=>{
  await seedCheckoutCredit();const original=db.transaction.bind(db);let revoked=false;
  const intercept=mock.method(db,'transaction',async(...args:any[])=>{
    if(!revoked){revoked=true;await pool.query('UPDATE kwk_accounts SET session_version=session_version+1 WHERE id=1');}
    return original(...args);
  });
  try {await assert.rejects(caller().create(kwkInput()),/SESSION_WIDERRUFEN/);} finally {intercept.mock.restore();}
  assert(revoked);assert.equal(await count('orders'),0);assert.equal(await stock(),10);assert.equal(await count('stock_history'),0);
  assert.equal((await pool.query('SELECT credit_available FROM kwk_accounts WHERE id=1')).rows[0].credit_available,'50.00');
});
test('ACTUAL preview: trusted synthetic KWK preview cannot write owner/order/ledger/stock',async()=>{
  await seedCheckoutCredit();const preview=orderRouter.createCaller({req:{headers:{}},res:{},user:null,operationsPreview:{kwkCreditAccountId:1}} as any);
  const r=await preview.create(input({kwkCreditUsed:10}));assert('operationsPreview' in r);
  assert.equal(await count('orders'),0);assert.equal(await count('stock_history'),0);assert.equal(await stock(),10);
  assert.equal((await pool.query('SELECT credit_available FROM kwk_accounts WHERE id=1')).rows[0].credit_available,'50.00');
  assert.equal((await pool.query("SELECT count(*)::int n FROM kwk_ledger WHERE type='redeemed'")).rows[0].n,0);assert.equal(external,0);
});
test('ACTUAL legacy redeem wrapper: NULL owner fails closed without retroclaim or debit',async()=>{
  await seedCheckoutCredit();await seedOrder('LEGACY',{kwkCreditRequested:'10',kwkCreditUsed:'10',discount:'10'});
  await assert.rejects(redeemCredit(1,'LEGACY',10),/OWNER_REQUIRED/);
  assert.equal((await pool.query("SELECT kwk_credit_owner_id FROM orders WHERE order_id='LEGACY'")).rows[0].kwk_credit_owner_id,null);
  assert.equal((await pool.query("SELECT count(*)::int n FROM kwk_ledger WHERE type='redeemed'")).rows[0].n,0);
});

test('ACTUAL checkout retry: renewed customer confirmation returns existing receipt once; changed address still conflicts',async()=>{
  const customer={...input().customer,street:'New Local'};
  async function confirmation() {
    const rows=(await pool.query('SELECT id,name,first_name AS "firstName",last_name AS "lastName",email,phone,street,house_number AS "houseNumber",zip,city,country FROM customers WHERE id=9001')).rows;
    const resolution=resolveCheckoutCustomerDataChange(rows,customer);assert.equal(resolution.kind,'matched');
    if(resolution.kind!=='matched')throw Error('LOCAL_RESOLUTION_REQUIRED');assert(resolution.requiresConfirmation);
    return (await createCustomerDataChangeConfirmation(db,resolution)).confirmationToken;
  }
  await assert.rejects(caller().create(input({customer})),/CUSTOMER_DATA_CHANGE_RECONFIRMATION_REQUIRED/);
  assert.equal(await count('orders'),0);assert.equal(await stock(),10);
  const first=await confirmation();const a=await caller().create(input({customer,customerDataChangeConfirmationToken:first}));
  assert.equal((await pool.query('SELECT street FROM customers WHERE id=9001')).rows[0].street,'Local');
  const second=await confirmation();assert.notEqual(second,first);
  const b=await caller().create(input({customer,customerDataChangeConfirmationToken:second}));assert.equal(b.orderId,a.orderId);
  assert.equal(await count('orders'),1);assert.equal(await count('priority_checkout_receipts'),1);assert.equal(await count('stock_history'),1);assert.equal(await count('customer_data_change_events'),1);assert.equal(await stock(),9);
  await assert.rejects(caller().create(input({customer:{...customer,street:'Another Local'},customerDataChangeConfirmationToken:second})),/CHECKOUT_INTENT_CONFLICT/);
  assert.equal(await count('orders'),1);assert.equal(await stock(),9);assert.equal(external,0);
});

// General order.edit regression coverage: actual route and disposable PostgreSQL.
const editPayload=async(orderId:string,extra:any={})=>{
 const o=(await pool.query('SELECT * FROM orders WHERE order_id=$1',[orderId])).rows[0];
 const rows=(await pool.query('SELECT * FROM order_items WHERE order_id=$1 ORDER BY id',[orderId])).rows;
 return {orderId,items:rows.map((i:any)=>({id:i.id,name:i.name,dosage:i.dosage || undefined,variant:i.variant || undefined,type:i.type,price:Number(i.price),quantity:i.quantity,articleId:i.article_id || undefined})),subtotal:Number(o.subtotal),discount:Number(o.discount),discountCode:o.discount_code,discountBreakdown:o.discount_breakdown || [],shipping:Number(o.shipping),total:Number(o.total),...extra};
};
const editSnapshot=async()=>{
 await new Promise(resolve=>setTimeout(resolve,30)); // settle existing fire-and-forget audit
 const state:any={};
 for(const table of ['orders','order_items','articles','stock_history','priority_stock_returns','priority_order_actions','priority_order_tasks','partner_transactions','kwk_ledger','kwk_referrals','invoices','admin_change_events'])state[table]=(await pool.query(`SELECT * FROM ${table} ORDER BY 1`)).rows;
 return state;
};
const conflict=(key:string)=>(error:any)=>error.code==='CONFLICT' && error.message.includes(key);
test('ACTUAL order.update: paid/partner/KWK/invoice/shipped/cancelled no-ops preserve every row, ID, flag, timestamp and audit count',async()=>{
 await pool.query("INSERT INTO partners(id,name,email,code,partner_number) VALUES(9,'Synthetic','p@example.test','P9','OWN9')");
 for(const [id,extra] of [['PAID-NOOP',{status:'bezahlt',paidAt:new Date()}],['PARTNER-NOOP',{partnerSourceId:9,partnerCode:'P9',partnerCommission:'2',creditUsed:'3'}],['KWK-NOOP',{kwkCreditOwnerId:1,kwkCreditUsed:'4',kwkCreditRequested:'4'}],['INVOICE-NOOP',{}],['SHIPPED-NOOP',{status:'versendet',shippedAt:new Date()}],['CANCELLED-NOOP',{status:'storniert',cancelledAt:new Date()}]] as any){
  await seedOrder(id,extra);await movement(id,9002,-1);await pool.query('UPDATE order_items SET is_nasal_spray=true,is_nasal_diy_set=true,is_plug_play=true WHERE order_id=$1',[id]);
 }
 await pool.query("INSERT INTO partner_transactions(partner_id,order_id,type,amount,balance_after,status) VALUES(9,'PARTNER-NOOP','provision',2,2,'storniert'); INSERT INTO kwk_ledger(kwk_id,order_id,type,amount,status) VALUES(1,'KWK-NOOP','redeemed',-4,'confirmed'); INSERT INTO invoices(invoice_number,order_number,date,date_iso,total_gross,html) VALUES('NOOP-INVOICE','INVOICE-NOOP','20.11.2026','2026-11-20',38,'local')");
 const before=await editSnapshot();
 for(const id of ['PAID-NOOP','PARTNER-NOOP','KWK-NOOP','INVOICE-NOOP','SHIPPED-NOOP','CANCELLED-NOOP'])assert.deepEqual(await caller().update(await editPayload(id)),{success:true,unchanged:true});
 assert.deepEqual(await editSnapshot(),before);assert.equal(external,0);
});
test('ACTUAL order.update: legacy missing IDs, item and breakdown reordering, omitted breakdown and subcent normalization are no-op; IDs bind actual rows',async()=>{
 await seedOrder('NORMALIZE',{status:'bezahlt',paidAt:new Date(),subtotal:'40',total:'58',discountCode:'CODE',discountBreakdown:[{source:'manual_global_amount',label:'first',amount:0},{source:'unattributed',label:'second',amount:0}]});
 await db.insert(orderItems).values({orderId:'NORMALIZE',name:'Second',type:'peptide',price:'20',quantity:1,isPlugPlay:true});
 const p=await editPayload('NORMALIZE');const before=await editSnapshot();
 assert((await caller().update({...p,items:[...p.items].reverse(),discountBreakdown:[...p.discountBreakdown].reverse(),subtotal:40.0001,total:58.0001})).unchanged);
 assert((await caller().update({...p,items:p.items.map(({id,...item}:any)=>item),discountBreakdown:undefined})).unchanged);
 assert.deepEqual(await editSnapshot(),before);
 const swapped=p.items.map((item:any,index:number)=>({...item,id:p.items[1-index].id}));
 await assert.rejects(caller().update({...p,items:swapped}),conflict('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED'));
 await assert.rejects(caller().update({...p,items:[{...p.items[0],id:999999},p.items[1]]}),conflict('ORDER_ITEM_ID_CONFLICT'));
 await assert.rejects(caller().update({...p,items:p.items.map((item:any)=>({...item,id:p.items[0].id}))}),conflict('ORDER_ITEM_ID_CONFLICT'));
 await assert.rejects(caller().update({...p,items:[{...p.items[0],dosage:'changed'},p.items[1]]}),conflict('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED'));
 assert.deepEqual(await editSnapshot(),before);
});
test('ACTUAL order.update: all amounts finite/nonnegative before no-op or stock writes, no one-cent tolerance; valid zero and decimal arithmetic',async()=>{
 await seedOrder('AMOUNTS');await pool.query("UPDATE order_items SET article_id=9002 WHERE order_id='AMOUNTS'");await movement('AMOUNTS',9002,-1);
 const p=await editPayload('AMOUNTS');const before=await editSnapshot();
 for(const patch of [{total:38.01},{subtotal:20.01,total:38.01},{total:NaN},{subtotal:Infinity},{shipping:Infinity},{discount:-1},{items:[{...p.items[0],price:-1}]},{items:[{...p.items[0],price:Infinity}]},{items:[{...p.items[0],quantity:2}],subtotal:40,discount:0,shipping:18,total:58.01},{discountBreakdown:[{source:'unattributed',label:'bad',amount:Infinity}]}])await assert.rejects(caller().update({...p,...patch}),(e:any)=>e.code==='BAD_REQUEST');
 assert.deepEqual(await editSnapshot(),before);
 const zero=await caller().update({...p,discount:20,shipping:0,total:0});assert.equal(zero.unchanged,false);
 assert.equal((await pool.query("SELECT total FROM orders WHERE order_id='AMOUNTS'")).rows[0].total,'0.00');
 await seedOrder('DECIMAL',{subtotal:'0.30',shipping:'0.00',total:'0.30'});await pool.query("UPDATE order_items SET price=0.1,quantity=3 WHERE order_id='DECIMAL'");
 const decimal=await editPayload('DECIMAL');assert((await caller().update({...decimal,subtotal:0.1*3,total:0.1*3})).unchanged);
});
test('ACTUAL order.update: unpaid unbooked metadata allows base-neutral edits; canonical snapshot commission sync, legacy missing terms explained, credit intent preserved',async()=>{
 await seedOrder('PARTNER-EDIT',{partnerSourceId:9,partnerCode:'P9',partnerCommission:'2',partnerProgramSnapshot:'partner',partnerCommissionPolicySnapshot:'each_paid_code_order',partnerCommissionPercentSnapshot:'10',partnerCommissionBaseSnapshot:'20'});
 let p=await editPayload('PARTNER-EDIT');await caller().update({...p,shipping:19,total:39});
 p=await editPayload('PARTNER-EDIT');await caller().update({...p,items:[{...p.items[0],price:30}],subtotal:30,total:49});
 const o=(await pool.query("SELECT partner_commission,partner_commission_base_snapshot,partner_discount,partner_code FROM orders WHERE order_id='PARTNER-EDIT'")).rows[0];
 assert.deepEqual(o,{partner_commission:'3.00',partner_commission_base_snapshot:'30.00',partner_discount:'0.00',partner_code:'P9'});assert.equal(await count('partner_transactions'),0);
 await seedOrder('LEGACY-EDIT',{partnerSourceId:9,partnerCode:'P9',partnerCommission:'2'});p=await editPayload('LEGACY-EDIT');
 await caller().update({...p,shipping:19,total:39});
 await assert.rejects(caller().update({...p,items:[{...p.items[0],price:30}],subtotal:30,total:48}),conflict('ORDER_PARTNER_TERMS_EDIT_REVIEW_REQUIRED'));
 await seedOrder('KWK-INTENT',{kwkCreditRequested:'3',kwkCreditUsed:'0',kwkCreditOwnerId:1});p=await editPayload('KWK-INTENT');await caller().update({...p,shipping:19,total:39});
 await assert.rejects(caller().update({...p,discount:3,total:35}),conflict('ORDER_CREDIT_INTENT_EDIT_REVIEW_REQUIRED'));
 for(const key of ['creditUsed','kwkCreditUsed']){const id=`UNCLEAR-${key}`;await seedOrder(id,{[key]:'3'});p=await editPayload(id);await assert.rejects(caller().update({...p,shipping:19,total:39}),conflict('ORDER_CREDIT_INTENT_EDIT_REVIEW_REQUIRED'));}
});
test('ACTUAL order.update: real partner/KWK/referral/external invoice and shipped/cancelled remain protected; paid/bank markers permit normal edits',async()=>{
 await pool.query("INSERT INTO partners(id,name,email,code,partner_number) VALUES(9,'Synthetic','p@example.test','P9','OWN9')");
 for(const [id,extra] of [['PAID-EDIT',{status:'bezahlt',paidAt:new Date()}],['BANK-EDIT',{bunqPaymentId:'local'}],['MATCH-EDIT',{bunqMatchedAt:new Date()}],['LEDGER-EDIT',{}],['KWK-EDIT',{}],['REFERRAL-EDIT',{}],['INVOICE-EDIT',{externalOrderReference:'EXTERNAL'}],['SHIP-EDIT',{status:'versendet',shippedAt:new Date()}],['CANCEL-EDIT',{status:'storniert'}]] as any)await seedOrder(id,extra);
 await pool.query("INSERT INTO partner_transactions(partner_id,order_id,type,amount,balance_after,status) VALUES(9,'LEDGER-EDIT','provision',0,0,'storniert'); INSERT INTO kwk_ledger(kwk_id,order_id,type,amount,status) VALUES(1,'KWK-EDIT','redeemed',0,'confirmed'); INSERT INTO kwk_referrals(kwk_id,order_id) VALUES(1,'REFERRAL-EDIT'); INSERT INTO invoices(invoice_number,order_number,date,date_iso,total_gross,html) VALUES('EDIT-INVOICE','EXTERNAL','20.11.2026','2026-11-20',0,'local')");
 const before=await editSnapshot();for(const id of ['LEDGER-EDIT','KWK-EDIT','REFERRAL-EDIT','SHIP-EDIT','CANCEL-EDIT'])await assert.rejects(caller().update(await editPayload(id,{shipping:19,total:39})),(e:any)=>e.code==='CONFLICT' && /Korrektur|Prüfung|korrigiert/.test(e.message));
 assert.deepEqual(await editSnapshot(),before);
 for(const id of ['PAID-EDIT','BANK-EDIT','MATCH-EDIT','INVOICE-EDIT'])assert.equal((await caller().update(await editPayload(id,{shipping:19,total:39}))).unchanged,false);
});
test('ACTUAL order.update: successful ordinary monetary edit keeps item IDs and all flags; replacement-stock rollback is atomic',async()=>{
 await seedOrder('STABLE');await pool.query("UPDATE order_items SET article_id=9002,is_nasal_spray=true,is_nasal_diy_set=true,is_plug_play=true WHERE order_id='STABLE'");await movement('STABLE',9002,-1);
 const p=await editPayload('STABLE');const old=(await pool.query("SELECT * FROM order_items WHERE order_id='STABLE'")).rows[0];
 await caller().update({...p,items:[{...p.items[0],price:30}],subtotal:30,total:48});
 const changed=(await pool.query("SELECT * FROM order_items WHERE order_id='STABLE'")).rows[0];assert.deepEqual({...changed,price:old.price},old);assert.equal(await count('stock_history'),1);
 await pool.query('CREATE TRIGGER priority_fail_item BEFORE INSERT OR UPDATE ON order_items FOR EACH ROW EXECUTE FUNCTION priority_fail()');const before=await editSnapshot();
 await assert.rejects(caller().update({...p,items:[{...p.items[0],articleId:9001,quantity:2}],subtotal:40,total:58}),/LOCAL_INJECTED|Failed query/);
 assert.deepEqual(await editSnapshot(),before);assert.equal(external,0);
});

test('interactive admin saves the pen and physical vial increases with a shortage and keeps booked KWK and invoice history',async()=>{
  const orderId='ADMIN-AMENDMENT';
  await seedOrder(orderId,{status:'bezahlt',paidAt:new Date(),subtotal:'288',discount:'28.80',shipping:'7',total:'266.20',
    discountBreakdown:[{source:'kwk_referral',label:'Neukundenrabatt',amount:28.8,percentage:10}]});
  await db.insert(articles).values({id:180,sku:'TEST-PEN',name:'Peptidpen mit Case',shopProductId:'forscherpen',stock:158,isActive:1,sellingPrice:'49'});
  await pool.query(`
    UPDATE articles SET stock=2 WHERE id=9001;
    UPDATE order_items SET name='Synthetic P&P option',dosage='20 mg',quantity=2,price=95,is_plug_play=true WHERE order_id='ADMIN-AMENDMENT';
    INSERT INTO order_items(order_id,name,type,price,quantity) VALUES('ADMIN-AMENDMENT','Peptidpen mit Case dazu','accessory',49,2);
    INSERT INTO pack_line_articles(item_id,article_id,units,source_hash)
    SELECT i.id,9001,2,md5(jsonb_build_array(i.name,i.variant,i.dosage,i.type,i.quantity,i.article_id,i.is_plug_play,i.is_nasal_diy_set,i.is_nasal_spray)::text)
    FROM order_items i WHERE i.order_id='ADMIN-AMENDMENT' AND i.is_plug_play;
    INSERT INTO kwk_referrals(kwk_id,order_id,commission_amount,status) VALUES(1,'ADMIN-AMENDMENT',25.92,'confirmed');
    INSERT INTO kwk_ledger(kwk_id,order_id,type,amount,status) VALUES
    (1,'ADMIN-AMENDMENT','pending_credit',25.92,'confirmed'),(1,'ADMIN-AMENDMENT','credit_released',25.92,'confirmed');
    INSERT INTO invoices(invoice_number,order_number,date,date_iso,total_gross,html)
    VALUES('ADMIN-AMENDMENT-A','ADMIN-AMENDMENT','20.11.2026','2026-11-20',266.20,'original invoice');
  `);
  await movement(orderId,9001,-2);
  const baseline=await editPayload(orderId);
  const amendment={...baseline,adminAmendment:true,
    items:baseline.items.map((row:any)=>({...row,quantity:3})),
    subtotal:432,discount:172.8,total:266.2,
    discountBreakdown:[{source:'manual_global_amount',label:'Manueller Gesamtrabatt',amount:172.8}]};
  await assert.rejects(caller().update({...amendment,adminAmendment:false}),conflict('ORDER_FINANCIAL_CORRECTION_REVIEW_REQUIRED'));
  const { getExternalAgentRegistry } = await import('./externalAgentRegistry.js');
  const agentUpdate = (await getExternalAgentRegistry()).get('order.update');
  assert.ok(agentUpdate);
  await assert.rejects(agentUpdate.invoke({ order: caller() } as any, amendment),conflict('ORDER_FINANCIAL_CORRECTION_REVIEW_REQUIRED'));
  const ledger=(await pool.query('SELECT * FROM kwk_ledger WHERE order_id=$1 ORDER BY id',[orderId])).rows;
  const ref=(await pool.query('SELECT * FROM kwk_referrals WHERE order_id=$1',[orderId])).rows;
  const invoice=(await pool.query('SELECT * FROM invoices WHERE order_number=$1',[orderId])).rows;
  const results=await Promise.all([caller().update(amendment),caller().update(amendment)]);
  assert.equal(results.filter(result=>result.unchanged).length,1);
  assert.deepEqual(results.find(result=>!result.unchanged)?.stockShortages,[{sku:'SYNTHETIC-10MG',quantity:1}]);
  assert.equal(await stock(9001),-1);
  assert.equal(await stock(180),155);
  const edited=await editPayload(orderId);
  assert.equal(edited.total,266.2);
  assert.deepEqual(edited.items.map((row:any)=>[row.articleId??null,row.quantity]),[[null,3],[180,3]]);
  assert.deepEqual(edited.discountBreakdown.map((row:any)=>[row.source,row.amount]),[['kwk_referral',28.8],['manual_global_amount',144]]);
  assert.equal((await pool.query(`
    SELECT m.units FROM pack_line_articles m JOIN order_items i ON i.id=m.item_id
    WHERE i.order_id=$1 AND m.article_id=9001 AND m.source_hash=md5(jsonb_build_array(i.name,i.variant,i.dosage,i.type,i.quantity,i.article_id,i.is_plug_play,i.is_nasal_diy_set,i.is_nasal_spray)::text)
    `,[orderId])).rows[0].units,3);
  assert.deepEqual((await pool.query('SELECT * FROM kwk_ledger WHERE order_id=$1 ORDER BY id',[orderId])).rows,ledger);
  assert.deepEqual((await pool.query('SELECT * FROM kwk_referrals WHERE order_id=$1',[orderId])).rows,ref);
  assert.deepEqual((await pool.query('SELECT * FROM invoices WHERE order_number=$1',[orderId])).rows,invoice);
  const { applyStockMovement } = await import('./stockMovementService.js');
  await db.transaction(async (tx:any) => {
    await assert.rejects(applyStockMovement(tx,{articleId:9001,sku:'SYNTHETIC-10MG',expectedStock:-1,change:-1,type:'verkauf',reason:'Strict sale',actor:'fixture'}),/invalid_stock/);
    await applyStockMovement(tx,{articleId:9001,sku:'SYNTHETIC-10MG',expectedStock:-1,change:1,type:'wareneingang',reason:'Receive pending unit',actor:'fixture'});
  });
  assert.equal(await stock(9001),0);
  await caller().update({ ...edited, adminAmendment:true, discount:171.8,total:267.2,discountBreakdown:undefined });
  assert.deepEqual((await editPayload(orderId)).discountBreakdown.map((row:any)=>[row.source,row.amount]),
    [['kwk_referral',28.8],['manual_global_amount',143]]);
  assert.equal(external,0);
});
test('ACTUAL order.update: concurrent note-only addNote and paid no-op never overwrite notes or financials; auth precedes no-op',async()=>{
 await seedOrder('NOTE-RACE',{status:'bezahlt',paidAt:new Date()});const p=await editPayload('NOTE-RACE');
 await Promise.all([caller().addNote({orderId:'NOTE-RACE',note:'Local synthetic note'}),caller().update(p)]);
 assert.equal((await pool.query("SELECT internal_note FROM orders WHERE order_id='NOTE-RACE'")).rows[0].internal_note,'Local synthetic note');
 for(const user of [null,{id:2,username:'p',role:'product_manager'},{id:3,username:'packing',role:'packing'},{id:4,username:'u',role:'user'}])await assert.rejects(orderRouter.createCaller({req:{headers:{}},res:{},user} as any).update(p),(e:any)=>e.code===(!user?'UNAUTHORIZED':'FORBIDDEN'));
});

test('ACTUAL order.update: duplicate identical legacy rows compare as a multiset; no-op never fires write triggers; one-cent true delta is never rounded away',async()=>{
 await seedOrder('DUPLICATE',{subtotal:'40',total:'58',status:'bezahlt',paidAt:new Date()});await db.insert(orderItems).values({orderId:'DUPLICATE',name:'Original requested variant',type:'peptide',price:'20',quantity:1,isPlugPlay:true});
 const p=await editPayload('DUPLICATE');const before=await editSnapshot();
 await pool.query('CREATE TRIGGER priority_fail_item BEFORE INSERT OR UPDATE OR DELETE ON order_items FOR EACH ROW EXECUTE FUNCTION priority_fail()');
 assert((await caller().update({...p,items:p.items.map(({id,...i}:any)=>i)})).unchanged);assert.deepEqual(await editSnapshot(),before);
 await assert.rejects(caller().update({...p,items:p.items.map((i:any)=>({...i,price:20.01})),subtotal:40.02,total:58.02}),/LOCAL_INJECTED|Failed query/);
 assert.deepEqual(await editSnapshot(),before);
});
test('ACTUAL order.update: unbooked metadata item edit with explicit ID preserves flags and ID with exact stock replacement; requested KWK base unchanged',async()=>{
 await seedOrder('METADATA-ITEM',{partnerSourceId:9,partnerCode:'P9',kwkCreditRequested:'3',kwkCreditOwnerId:1});
 await pool.query("UPDATE order_items SET article_id=9002,is_nasal_spray=true,is_nasal_diy_set=true,is_plug_play=true WHERE order_id='METADATA-ITEM'");await movement('METADATA-ITEM',9002,-1);
 const p=await editPayload('METADATA-ITEM');await caller().update({...p,items:[{...p.items[0],name:'Actual new article',articleId:9001,price:10,quantity:2}]});
 const i=(await pool.query("SELECT id,is_nasal_spray,is_nasal_diy_set,is_plug_play,article_id,quantity FROM order_items WHERE order_id='METADATA-ITEM'")).rows[0];
 assert.equal(i.id,p.items[0].id);assert.equal(i.is_nasal_spray,true);assert.equal(i.is_nasal_diy_set,true);assert.equal(i.is_plug_play,true);assert.equal(i.article_id,9001);assert.equal(i.quantity,2);
 assert.equal(await stock(9002),4);assert.equal(await stock(9001),8);assert.equal(await count('priority_stock_returns'),1);assert.equal(await count('partner_transactions'),0);assert.equal(await count('kwk_ledger'),0);
 assert.equal((await pool.query("SELECT kwk_credit_requested FROM orders WHERE order_id='METADATA-ITEM'")).rows[0].kwk_credit_requested,'3.00');
});
test('ACTUAL order.update: derived partner discount, explicit override and protected credit breakdown need granular review; zero paid true edit is permitted',async()=>{
 await seedOrder('DERIVED-DISCOUNT',{partnerSourceId:9,partnerCode:'P9',partnerDiscount:'2',partnerCommission:'2',partnerProgramSnapshot:'partner',partnerCommissionPolicySnapshot:'each_paid_code_order',partnerCommissionPercentSnapshot:'10',partnerCommissionBaseSnapshot:'20'});
 let p=await editPayload('DERIVED-DISCOUNT');await caller().update({...p,shipping:19,total:39});
 await assert.rejects(caller().update({...p,items:[{...p.items[0],price:30}],subtotal:30,total:48}),conflict('ORDER_PARTNER_TERMS_EDIT_REVIEW_REQUIRED'));
 await seedOrder('OVERRIDE',{partnerSourceId:9,partnerCode:'P9',partnerCommission:'2',partnerProgramSnapshot:'partner',partnerCommissionPolicySnapshot:'each_paid_code_order',partnerCommissionPercentSnapshot:'10',partnerCommissionBaseSnapshot:'20'});
 await pool.query("INSERT INTO partner_order_credit_overrides(order_id,amount,reason,is_active) VALUES('OVERRIDE',5,'Local explicit override',1)");p=await editPayload('OVERRIDE');
 await assert.rejects(caller().update({...p,items:[{...p.items[0],price:30}],subtotal:30,total:48}),conflict('ORDER_PARTNER_TERMS_EDIT_REVIEW_REQUIRED'));
 await seedOrder('BREAKDOWN-CREDIT',{discountBreakdown:[{source:'kwk_credit',label:'Intent',amount:0}]});p=await editPayload('BREAKDOWN-CREDIT');
 await assert.rejects(caller().update({...p,discountBreakdown:[]}),conflict('ORDER_CREDIT_INTENT_EDIT_REVIEW_REQUIRED'));
 await seedOrder('PAID-ZERO',{status:'bezahlt',paidAt:new Date(),discount:'20',shipping:'0',total:'0'});p=await editPayload('PAID-ZERO');assert((await caller().update(p)).unchanged);
 assert.equal((await caller().update({...p,discount:19,total:1})).unchanged,false);
});

async function seedPaidLegacyIncrement(id='PAID-INCREMENT') {
  await seedOrder(id,{status:'bezahlt',paidAt:new Date('2026-11-28T08:03:12.512Z'),bunqPaymentId:'original-payment',bunqMatchedAt:new Date('2026-11-28T08:03:12.512Z'),subtotal:'273',discount:'40.95',shipping:'8',total:'240.05',discountCode:'NEWNOV15',discountBreakdown:[{source:'promotion_code',code:'NEWNOV15',label:'Aktionscode: NEWNOV15',percentage:15,amount:40.95}]});
  await pool.query(`UPDATE articles SET name='3G-TRIPLE G / R3ta',sku='RETATRUTIDE-10MG',selling_price=70,variants='[{"label":"10 mg","sku":"RETATRUTIDE-10MG","inventoryArticleId":9001}]' WHERE id=9001`);
  await pool.query(`UPDATE order_items SET name='3G-TRIPLE G / R3ta (10 mg)',dosage='10 mg',variant='Bundle: Lean Bundle',price=70 WHERE order_id=$1`,[id]);
  await db.insert(orderItems).values([
    {orderId:id,name:'MOTS-c',dosage:'10 mg',type:'peptide',price:'29',quantity:3},
    {orderId:id,name:'Selank [Nasal-DIY-Set · ungemischt]',dosage:'10 mg',type:'peptide',price:'32',quantity:1,isNasalSpray:true,isNasalDiySet:true},
    {orderId:id,name:'BPC-157 (10 mg)',type:'peptide',price:'39',quantity:1},
    {orderId:id,name:'TB-500 (10 mg)',type:'peptide',price:'45',quantity:1},
    {orderId:id,name:'BAC Wasser 3ml (GRATIS)',variant:'3ml',type:'accessory',price:'0',quantity:3},
    {orderId:id,name:'DIY BAC',type:'accessory',price:'0',quantity:1,articleId:9003,isNasalDiySet:true},
    {orderId:id,name:'DIY bottle',type:'accessory',price:'0',quantity:1,isNasalDiySet:true},
    {orderId:id,name:'DIY syringe',type:'accessory',price:'0',quantity:1,isNasalDiySet:true},
  ]);
  await movement(id,9001,-1);await movement(id,9002,-3);await movement(id,9003,-1);
  const p=await editPayload(id);return {...p,items:p.items.map((i:any,index:number)=>({...i,articleId:i.articleId ?? null,...(index===0 ? {quantity:2} : {})})),subtotal:343,discount:51.45,total:299.55,discountBreakdown:p.discountBreakdown.map((e:any)=>({...e,amount:51.45}))};
}
test('ACTUAL order.update: paid legacy 3G increment and historical15% promo: only delta stock, exact row identity, every unchanged DIY/free row untouched; concurrent and retry no-op; cancellation once',async()=>{
  const p=await seedPaidLegacyIncrement();const before=await editSnapshot();
  const results=await Promise.all([caller().update(p),caller().update(p)]);
  assert.equal(results.filter(r=>r.unchanged).length,1);
  assert.equal(await stock(9001),8);assert.equal(await stock(9002),1);assert.equal(await stock(9003),9);
  const after=await editSnapshot();assert.equal(after.stock_history.length,before.stock_history.length+1);assert.deepEqual(after.stock_history.slice(0,before.stock_history.length),before.stock_history);assert.equal(after.priority_stock_returns.length,0);
  assert.deepEqual(after.order_items.slice(1),before.order_items.slice(1));assert.deepEqual({...after.order_items[0],quantity:1},before.order_items[0]);
  assert.equal(after.orders[0].subtotal,'343.00');assert.equal(after.orders[0].discount,'51.45');assert.equal(after.orders[0].total,'299.55');assert.deepEqual(after.orders[0].paid_at,before.orders[0].paid_at);assert.equal(after.orders[0].bunq_payment_id,before.orders[0].bunq_payment_id);assert.deepEqual(after.orders[0].bunq_matched_at,before.orders[0].bunq_matched_at);assert.equal(after.orders[0].status,'bezahlt');
  const audit=JSON.parse(after.priority_order_actions[0].reason);assert.equal(audit.before.total,'240.05');assert.equal(audit.after.total,'299.55');assert.equal(audit.totalDeltaCents,5950);assert.equal(audit.paymentOrRefundInitiated,false);assert.equal(audit.beforeDiscountBreakdown[0].percentage,15);assert.equal(audit.afterDiscountBreakdown[0].amount,51.45);
  assert.equal((await caller().update(p)).unchanged,true);assert.deepEqual(await editSnapshot(),after);assert.equal(external,0);
  const cancellations=await Promise.all([caller().cancel({orderId:p.orderId,restock:true,reason:'Synthetic explicit cancellation'}),caller().cancel({orderId:p.orderId,restock:true,reason:'Synthetic explicit cancellation'})]);
  assert.equal(await stock(9001),10);assert.equal(await stock(9002),4);assert.equal(await stock(9003),10);assert.equal(await count('priority_stock_returns'),4);
  await caller().cancel({orderId:p.orderId,restock:true,reason:'Synthetic explicit cancellation'});assert.equal(await stock(9001),10);assert.equal(await count('priority_stock_returns'),4);
});
test('ACTUAL order.update: paid legacy increment failure rolls stock/header/items/atomic audit back; safe retry moves only delta',async()=>{
  const p=await seedPaidLegacyIncrement('PAID-INCREMENT-ROLLBACK');
  await pool.query('CREATE TRIGGER priority_fail_item BEFORE UPDATE ON order_items FOR EACH ROW EXECUTE FUNCTION priority_fail()');const before=await editSnapshot();
  await assert.rejects(caller().update(p),/LOCAL_INJECTED|Failed query/);assert.deepEqual(await editSnapshot(),before);
  await pool.query('DROP TRIGGER priority_fail_item ON order_items');await caller().update(p);assert.equal(await stock(9001),8);assert.equal(await count('stock_history'),4);assert.equal(await count('priority_order_actions'),1);
});
test('ACTUAL order.update: paid legacy ambiguous variant, missing journal and compound increment fail without stock/header/audit writes',async()=>{
  const p=await seedPaidLegacyIncrement('PAID-LEGACY-UNPROVEN');
  await pool.query("UPDATE articles SET sku='RETATRUTIDE-5MG',variants='[]' WHERE id=9001");let before=await editSnapshot();await assert.rejects(caller().update(p),conflict('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED'));assert.deepEqual(await editSnapshot(),before);
  await pool.query("UPDATE articles SET name='3G-TRIPLE G / R3ta (10 mg)' WHERE id=9001; DELETE FROM stock_history WHERE order_id='PAID-LEGACY-UNPROVEN' AND article_id=9001");before=await editSnapshot();await assert.rejects(caller().update(p),conflict('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED'));assert.deepEqual(await editSnapshot(),before);
  await movement(p.orderId,9001,-1);await pool.query("UPDATE order_items SET is_nasal_diy_set=true WHERE order_id='PAID-LEGACY-UNPROVEN' AND name='3G-TRIPLE G / R3ta (10 mg)'");before=await editSnapshot();await assert.rejects(caller().update(p),conflict('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED'));assert.deepEqual(await editSnapshot(),before);
});

test('ACTUAL order.update: paid invoice remains immutable archive, amendment binds contents and original paid terms across later edits; audit failure rolls everything back',async()=>{
  const p=await seedPaidLegacyIncrement('PAID-INVOICE');
  await pool.query("INSERT INTO invoices(invoice_number,order_number,date,date_iso,total_gross,html) VALUES('ORIGINAL-INV','PAID-INVOICE','28.11.2026','2026-11-28',240.05,'<p>original immutable paid invoice</p>')");
  const originalInvoices=(await pool.query('SELECT * FROM invoices')).rows;
  await caller().update(p);assert.deepEqual((await pool.query('SELECT * FROM invoices')).rows,originalInvoices);
  let audits=(await pool.query("SELECT reason FROM priority_order_actions WHERE order_id='PAID-INVOICE' ORDER BY created_at")).rows.map((r:any)=>JSON.parse(r.reason));
  assert.equal(audits[0].originalInvoices[0].invoiceNumber,'ORIGINAL-INV');assert.equal(audits[0].originalInvoices[0].htmlSha256.length,64);assert.equal(audits[0].originalPaidOrderTotalSnapshot,'240.05');assert.equal(audits[0].unconfirmedTermsDeltaCents,5950);
  const next={...p,shipping:9,total:300.55};await caller().update(next);
  audits=(await pool.query("SELECT reason FROM priority_order_actions WHERE order_id='PAID-INVOICE' ORDER BY created_at")).rows.map((r:any)=>JSON.parse(r.reason));assert.equal(audits.length,2);assert.equal(audits[1].originalPaidOrderTotalSnapshot,'240.05');assert.equal(audits[1].unconfirmedTermsDeltaCents,6050);assert.equal(audits[1].paymentOrRefundInitiated,false);assert.deepEqual((await pool.query('SELECT * FROM invoices')).rows,originalInvoices);
  await pool.query('CREATE TRIGGER priority_fail_audit BEFORE INSERT ON priority_order_actions FOR EACH ROW EXECUTE FUNCTION priority_fail()');const before=await editSnapshot();
  try{await assert.rejects(caller().update({...next,shipping:10,total:301.55}),/LOCAL_INJECTED|Failed query/);assert.deepEqual(await editSnapshot(),before);}finally{await pool.query('DROP TRIGGER priority_fail_audit ON priority_order_actions');}
});

// Canonical manual-paid reopen without optional Wise schema/migrations.
test('normal admin updateStatus back to open repairs stray/manual assertion, preserves stock/prices/history and records actor once',async()=>{
 await seedOrder('REOPEN');await movement('REOPEN',9001,-1);
 const original=(await pool.query("SELECT * FROM orders WHERE order_id='REOPEN'")).rows[0],items=(await pool.query('SELECT * FROM order_items')).rows,history=(await pool.query('SELECT * FROM stock_history')).rows;
 const paid=await caller().updateStatus({orderId:'REOPEN',status:'bezahlt'});assert.equal(paid.emailSent,false);
 const savedPaid=(await pool.query("SELECT paid_at FROM orders WHERE order_id='REOPEN'")).rows[0].paid_at;
 const p=await caller().manualPaidReopenPreview({orderId:'REOPEN'});assert.equal(p.canReopen,true);assert.equal(p.installed.wise,false);assert.equal(p.financialTasks[0].state,'done');assert.equal(p.counts.kwkEntries,0);
 const reopened=await caller().updateStatus({orderId:'REOPEN',status:'offen'});assert.equal(reopened.emailSent,false);await caller().updateStatus({orderId:'REOPEN',status:'offen'});
 const order=(await pool.query("SELECT * FROM orders WHERE order_id='REOPEN'")).rows[0];assert.equal(order.paid_at,null);assert.equal(order.status,'offen');
 for(const key of ['total','subtotal','discount','shipping','credit_used','kwk_credit_used','partner_commission','packed_at','shipped_at','delivered_at','cancelled_at'])assert.deepEqual(order[key],original[key]);
 assert.deepEqual((await pool.query('SELECT * FROM order_items')).rows,items);assert.deepEqual((await pool.query('SELECT * FROM stock_history')).rows,history);assert.equal(await stock(),9);
 const audit=(await pool.query("SELECT * FROM priority_order_actions WHERE action LIKE 'reopen:%'")).rows;assert.equal(audit.length,1);assert.equal(audit[0].actor,'local-admin');assert.equal(JSON.parse(audit[0].reason).oldPaidAt,savedPaid.toISOString());assert.equal(external,0);
 assert.equal((await caller().manualPaidReopenPreview({orderId:'REOPEN'})).alreadyOpenUnpaid,true);
});
test('operations preview is read-only and exact admin mutation uses the same correction guard, not a status/payment/mail bypass',async()=>{
 await seedOrder('REOPEN',{status:'offen',paidAt:new Date('2026-12-05T01:16:47.608Z')});
 const before=await editSnapshot();await caller().manualPaidReopenPreview({orderId:'REOPEN'});assert.deepEqual(await editSnapshot(),before);
 const result=await caller().reopenManualPaid({orderId:'REOPEN',reason:'Synthetic mistaken manual payment'});assert.equal(result.emailSent,false);assert.equal(result.paymentOrRefundInitiated,false);
 const audit=(await pool.query("SELECT reason FROM priority_order_actions WHERE order_id='REOPEN'")).rows[0];assert.equal(JSON.parse(audit.reason).operatorReason,'Synthetic mistaken manual payment');
 const nonadmin=orderRouter.createCaller({req:{headers:{}},res:{},user:{id:3,username:'synthetic-pack',role:'packing'}} as any);
 await assert.rejects(nonadmin.manualPaidReopenPreview({orderId:'REOPEN'}));await assert.rejects(nonadmin.reopenManualPaid({orderId:'REOPEN',reason:'Synthetic denied'}));
 await assert.rejects(caller().reopenManualPaid({orderId:'REOPEN',reason:'Synthetic',status:'bezahlt'} as any));assert.equal(external,0);
});
test('manual paid KWK release is additively compensated back to pending; repeated reopen/repaid releases net once without partner/redemption loss',async()=>{
 await seedOrder('REOPEN',{kwkCode:'KWK-2'});
 await pool.query("INSERT INTO kwk_referrals(kwk_id,order_id,commission_amount) VALUES(2,'REOPEN',5); INSERT INTO kwk_ledger(kwk_id,order_id,type,amount,status) VALUES(2,'REOPEN','pending_credit',5,'pending')");
 await caller().updateStatus({orderId:'REOPEN',status:'bezahlt'});
 const originals=(await pool.query("SELECT * FROM kwk_ledger WHERE order_id='REOPEN' ORDER BY id")).rows;assert.equal(originals.length,2);
 assert.equal((await pool.query('SELECT credit_available FROM kwk_accounts WHERE id=2')).rows[0].credit_available,'5.00');
 await caller().updateStatus({orderId:'REOPEN',status:'offen'});await caller().updateStatus({orderId:'REOPEN',status:'offen'});
 assert.deepEqual((await pool.query("SELECT * FROM kwk_ledger WHERE order_id='REOPEN' ORDER BY id LIMIT 2")).rows,originals);
 const balance=(await pool.query('SELECT credit_available,credit_pending FROM kwk_accounts WHERE id=2')).rows[0];assert.deepEqual(balance,{credit_available:'0.00',credit_pending:'5.00'});
 assert.equal((await pool.query("SELECT status FROM kwk_referrals WHERE order_id='REOPEN'")).rows[0].status,'pending');assert.equal(await count('partner_transactions'),0);
 await caller().updateStatus({orderId:'REOPEN',status:'bezahlt'});await caller().updateStatus({orderId:'REOPEN',status:'bezahlt'});
 assert.deepEqual((await pool.query('SELECT credit_available,credit_pending FROM kwk_accounts WHERE id=2')).rows[0],{credit_available:'5.00',credit_pending:'0.00'});
 await caller().updateStatus({orderId:'REOPEN',status:'offen'});await caller().updateStatus({orderId:'REOPEN',status:'bezahlt'});
 assert.equal((await pool.query('SELECT credit_available FROM kwk_accounts WHERE id=2')).rows[0].credit_available,'5.00');
 assert.equal((await pool.query("SELECT count(*)::int n FROM priority_order_actions WHERE order_id='REOPEN' AND action LIKE 'reopen:%'")).rows[0].n,2);assert.equal(external,0);
 // Subsequent real cancellation must compensate the net, not all old releases twice.
 await caller().updateStatus({orderId:'REOPEN',status:'storniert'});assert.equal((await pool.query('SELECT credit_available FROM kwk_accounts WHERE id=2')).rows[0].credit_available,'0.00');
});
test('pending-only KWK and checkout redemptions remain untouched; spent/ambiguous credit and genuine partner booking safely deny with no false open',async()=>{
 await seedOrder('PENDING');await pool.query("INSERT INTO kwk_ledger(kwk_id,order_id,type,amount,status) VALUES(2,'PENDING','pending_credit',5,'pending')");
 await pool.query("UPDATE orders SET status='bezahlt',paid_at=now() WHERE order_id='PENDING'");
 const pending=(await pool.query('SELECT * FROM kwk_ledger')).rows;await caller().updateStatus({orderId:'PENDING',status:'offen'});assert.deepEqual((await pool.query('SELECT * FROM kwk_ledger')).rows,pending);
 await seedOrder('SPENT');await pool.query("INSERT INTO kwk_ledger(kwk_id,order_id,type,amount,status) VALUES(2,'SPENT','pending_credit',5,'pending')");await caller().updateStatus({orderId:'SPENT',status:'bezahlt'});
 await pool.query("INSERT INTO kwk_ledger(kwk_id,order_id,type,amount,status) VALUES(2,'ANOTHER','redeemed',-5,'confirmed')");await syncKwkAccountCache(2,pool);
 const spent=await editSnapshot();const p=await caller().manualPaidReopenPreview({orderId:'SPENT'});assert.equal(p.canReopen,false);assert.match(p.blockingReason!,/KWK_CREDIT_ALREADY_SPENT/);
 await assert.rejects(caller().updateStatus({orderId:'SPENT',status:'offen'}),/KWK_CREDIT_ALREADY_SPENT/);assert.deepEqual(await editSnapshot(),spent);
 await seedOrder('REDEMPTION',{status:'bezahlt',paidAt:new Date(),creditUsed:'3',kwkCreditUsed:'2'});
 await pool.query("INSERT INTO partners(id,partner_number,name,code,credit_balance) VALUES(1,'SYNTHETIC','Synthetic','SYNTHETIC',7); INSERT INTO partner_transactions(partner_id,type,amount,balance_after,order_id,status) VALUES(1,'einloesung',-3,7,'REDEMPTION','normal'); INSERT INTO kwk_ledger(kwk_id,order_id,type,amount,status) VALUES(1,'REDEMPTION','redeemed',-2,'confirmed')");
 const redemptions=(await pool.query("SELECT * FROM partner_transactions WHERE order_id='REDEMPTION'")).rows,kwk=(await pool.query("SELECT * FROM kwk_ledger WHERE order_id='REDEMPTION'")).rows;
 await caller().updateStatus({orderId:'REDEMPTION',status:'offen'});assert.deepEqual((await pool.query("SELECT * FROM partner_transactions WHERE order_id='REDEMPTION'")).rows,redemptions);assert.deepEqual((await pool.query("SELECT * FROM kwk_ledger WHERE order_id='REDEMPTION'")).rows,kwk);
 await seedOrder('PARTNER',{status:'bezahlt',paidAt:new Date()});await pool.query("INSERT INTO partner_transactions(partner_id,type,amount,balance_after,order_id,status) VALUES(1,'provision',5,12,'PARTNER','normal')");const partner=await editSnapshot();await assert.rejects(caller().updateStatus({orderId:'PARTNER',status:'offen'}),/PARTNER_BOOKING_REVIEW_REQUIRED/);assert.deepEqual(await editSnapshot(),partner);assert.equal(external,0);
});

test('running financial task and ambiguous legacy KWK pending do not silently reopen or change financial history',async()=>{
 await seedOrder('RUNNING',{status:'bezahlt',paidAt:new Date()});await pool.query("INSERT INTO priority_order_tasks(order_id,task,state) VALUES('RUNNING','financial_status_bezahlt','running')");
 const running=await editSnapshot();await assert.rejects(caller().updateStatus({orderId:'RUNNING',status:'offen'}),/FINANCIAL_TASK_RUNNING_RETRY/);assert.deepEqual(await editSnapshot(),running);
 await seedOrder('AMBIGUOUS',{status:'bezahlt',paidAt:new Date()});await pool.query("INSERT INTO kwk_ledger(kwk_id,order_id,type,amount,status) VALUES(1,'AMBIGUOUS','pending_credit',5,'pending'),(2,'AMBIGUOUS','pending_credit',5,'pending')");
 const ambiguous=await editSnapshot();await assert.rejects(caller().updateStatus({orderId:'AMBIGUOUS',status:'offen'}),/KWK_OWNER_REVIEW_REQUIRED/);assert.deepEqual(await editSnapshot(),ambiguous);assert.equal(external,0);
});

// Successful status requests keep their pre-existing generic Admin access log.
// Only correction/business state must stay unchanged for ordinary unpaid flows.
const unpaidStatusSnapshot=async()=>{const {admin_change_events,...state}=await editSnapshot();return state;};
test('ordinary unpaid open -> packed -> open retains packedAt, NULL paidAt and existing tasks without a correction audit',async()=>{
 await seedOrder('UNPAID-PACKED');await movement('UNPAID-PACKED',9001,-1);
 await caller().updateStatus({orderId:'UNPAID-PACKED',status:'gepackt'});
 const before=await unpaidStatusSnapshot();assert(before.orders[0].packed_at);assert.equal(before.orders[0].paid_at,null);
 const result=await caller().updateStatus({orderId:'UNPAID-PACKED',status:'offen'});assert.equal(result.emailSent,false);
 before.orders[0].status='offen';assert.deepEqual(await unpaidStatusSnapshot(),before);
 // The ordinary already-open/unpaid request is idempotent too.
 await caller().updateStatus({orderId:'UNPAID-PACKED',status:'offen'});assert.deepEqual(await unpaidStatusSnapshot(),before);
 assert.equal(await count('priority_order_actions'),0);assert.equal(external,0);
});
test('ordinary unpaid open with fulfilment headers or archived label/photos stays unchanged on repeated open, with zero sends or financial side effects',async()=>{
 await pool.query(await readFile(new URL('../drizzle/migrations/0031_dhl_label_generations.sql',import.meta.url),'utf8'));
 // Reuse the real photo archive DDL, not its old packing_photo_data backfill.
 await pool.query((await readFile(new URL('../drizzle/migrations/0016_packing_photo_history.sql',import.meta.url),'utf8')).split('-- Das bislang einzige Packfoto')[0]);
 await seedOrder('UNPAID-HEADER',{packingPhotoAt:new Date('2026-12-04T12:00:00Z'),packingPhotoUrl:'local-photo',shippingLabelUrl:'local-label',shippingLabelContent:'original-label',trackingNumber:'LOCAL-TRACKING'});
 await seedOrder('UNPAID-ARCHIVE');
 await pool.query(`INSERT INTO dhl_label_generations(id,order_id,generation,state,recipient_snapshot,order_snapshot,reason,actor,label_content)
   VALUES('00000000-0000-4000-8000-000000000001','UNPAID-ARCHIVE',1,'active','{}','{}','Local original label','local-admin','original archived label');
   INSERT INTO packing_photo_history(order_id,photo_data,source) VALUES('UNPAID-ARCHIVE','original archived photo','initial');
   INSERT INTO priority_order_tasks(order_id,task,state) VALUES('UNPAID-HEADER','financial_status_gepackt','running'),('UNPAID-HEADER','payment_receipt','unknown');
   INSERT INTO partners(id,name,email,code,partner_number) VALUES(9,'Synthetic','partner@example.test','P9','OWN9');
   INSERT INTO partner_transactions(partner_id,order_id,type,amount,balance_after,status) VALUES(9,'UNPAID-HEADER','provision',5,5,'normal');
   INSERT INTO kwk_ledger(kwk_id,order_id,type,amount,status) VALUES(1,'UNPAID-HEADER','pending_credit',5,'pending'),(2,'UNPAID-HEADER','pending_credit',5,'pending');`);
 const before=await unpaidStatusSnapshot(),labels=(await pool.query('SELECT * FROM dhl_label_generations ORDER BY id')).rows,photos=(await pool.query('SELECT * FROM packing_photo_history ORDER BY id')).rows;
 for(const orderId of ['UNPAID-HEADER','UNPAID-ARCHIVE'])for(let n=0;n<2;n++)assert.equal((await caller().updateStatus({orderId,status:'offen'})).emailSent,false);
 assert.deepEqual(await unpaidStatusSnapshot(),before);assert.deepEqual((await pool.query('SELECT * FROM dhl_label_generations ORDER BY id')).rows,labels);assert.deepEqual((await pool.query('SELECT * FROM packing_photo_history ORDER BY id')).rows,photos);
 assert.equal(await count('priority_order_actions'),0);assert.equal(external,0);
});
test('explicit manual-paid endpoint denies packed/shipped/delivered/collected/cancelled source statuses even with NULL paidAt; internal scope flag is not public input',async()=>{
 for(const status of ['gepackt','versendet','zugestellt','abgeholt','storniert'])for(const paidAt of [null,new Date('2026-12-04T12:00:00Z')]){
  const orderId=`EXPLICIT-${status}-${paidAt?'PAID':'UNPAID'}`;await seedOrder(orderId,{status,paidAt});const before=await editSnapshot();
  await assert.rejects(caller().reopenManualPaid({orderId,reason:'Synthetic explicit correction only'}),/ORDER_MANUAL_PAID_REOPEN_FULFILMENT_REVIEW_REQUIRED/);
  assert.deepEqual(await editSnapshot(),before);
 }
 await seedOrder('EXPLICIT-STRICT');await assert.rejects(caller().reopenManualPaid({orderId:'EXPLICIT-STRICT',reason:'Synthetic correction',correctionOnly:false} as any));
 assert.equal(await count('priority_order_actions'),0);assert.equal(external,0);
});
test('manual-paid preview reports false for non-correction source statuses without writing, while ordinary unpaid open remains idempotent',async()=>{
 for(const status of ['gepackt','versendet','storniert'])for(const paidAt of [null,new Date('2026-12-04T12:00:00Z')]){
  const orderId=`PREVIEW-${status}-${paidAt?'PAID':'UNPAID'}`;await seedOrder(orderId,{status,paidAt});const before=await editSnapshot();
  const preview=await caller().manualPaidReopenPreview({orderId});assert.equal(preview.canReopen,false);assert.match(preview.blockingReason!,/ORDER_MANUAL_PAID_REOPEN_FULFILMENT_REVIEW_REQUIRED/);
  assert.deepEqual(await editSnapshot(),before);
 }
 await seedOrder('UNPAID-OPEN');const before=await unpaidStatusSnapshot();const preview=await caller().manualPaidReopenPreview({orderId:'UNPAID-OPEN'});assert.equal(preview.alreadyOpenUnpaid,true);assert.equal(preview.canReopen,true);
 for(let n=0;n<2;n++)assert.equal((await caller().updateStatus({orderId:'UNPAID-OPEN',status:'offen'})).emailSent,false);
 assert.deepEqual(await unpaidStatusSnapshot(),before);assert.equal(await count('priority_order_actions'),0);assert.equal(external,0);
});
test('bank markers and applied/resolved Wise evidence with missing paidAt remain protected in ordinary status, explicit correction and preview',async()=>{
 for(const [orderId,markers] of [['BANK-ID-NULL',{bunqPaymentId:'local-payment'}],['BANK-TIME-NULL',{bunqMatchedAt:new Date('2026-12-04T12:00:00Z')}]] as [string,any][]){
  await seedOrder(orderId,{status:'gepackt',paidAt:null,...markers});const before=await editSnapshot();
  await assert.rejects(caller().updateStatus({orderId,status:'offen'}),/BANK_PAYMENT_REVIEW_REQUIRED/);await assert.rejects(caller().reopenManualPaid({orderId,reason:'Synthetic bank evidence guard'}),/BANK_PAYMENT_REVIEW_REQUIRED/);
  const preview=await caller().manualPaidReopenPreview({orderId});assert.equal(preview.canReopen,false);assert.match(preview.blockingReason!,/BANK_PAYMENT_REVIEW_REQUIRED/);assert.deepEqual(await editSnapshot(),before);
 }
 // Existing lazy migrations in this same disposable Priority cluster, never a new port or provider.
 for(const migration of ['wise_0041_payment_reconciliation.sql','wise_0042_manual_review.sql'])await pool.query(await readFile(new URL('../drizzle/migrations/'+migration,import.meta.url),'utf8'));
 for(const orderId of ['WISE-APPLIED-NULL','WISE-RESOLVED-NULL'])await seedOrder(orderId,{status:'gepackt',paidAt:null});
 await pool.query(`INSERT INTO wise_payment_ledger(profile_id,balance_id,transfer_id,amount_cents,currency,first_observed_at,confirmed_observed_at,decision,order_id,matched_order_total_cents,receipt_snapshot,evidence,evidence_sha256,latest_evidence,latest_status)
   VALUES(82107617,146183881,910,3800,'EUR',now(),now(),'applied','WISE-APPLIED-NULL',3800,'{}','{}',repeat('a',64),'{}','outgoing_payment_sent'),
   (82107617,146183881,911,3800,'EUR',now(),NULL,'review','WISE-RESOLVED-NULL',NULL,NULL,'{}',repeat('b',64),'{}','outgoing_payment_sent');
   INSERT INTO wise_payment_review_resolutions(profile_id,balance_id,transfer_id,idempotency_key,actor_username,previous_reason,chosen_order_id,action,decided_at,reason,evidence_fingerprint,original_evidence,original_evidence_sha256,decision_evidence,request_payload)
   VALUES(82107617,146183881,911,'00000000-0000-4000-8000-000000000002','local-admin','synthetic review','WISE-RESOLVED-NULL','confirm',now(),'Synthetic original authorization',repeat('b',64),'{}',repeat('b',64),'{}','{}');`);
 const before=await editSnapshot(),ledger=(await pool.query('SELECT * FROM wise_payment_ledger ORDER BY transfer_id')).rows,resolutions=(await pool.query('SELECT * FROM wise_payment_review_resolutions ORDER BY transfer_id')).rows;
 for(const [orderId,reason] of [['WISE-APPLIED-NULL','WISE_APPLIED_PAYMENT_REVIEW_REQUIRED'],['WISE-RESOLVED-NULL','WISE_RESOLVED_PAYMENT_REVIEW_REQUIRED']]){
  await assert.rejects(caller().updateStatus({orderId,status:'offen'}),new RegExp(reason));await assert.rejects(caller().reopenManualPaid({orderId,reason:'Synthetic Wise evidence guard'}),new RegExp(reason));
  const preview=await caller().manualPaidReopenPreview({orderId});assert.equal(preview.canReopen,false);assert.match(preview.blockingReason!,new RegExp(reason));
 }
 assert.deepEqual(await editSnapshot(),before);assert.deepEqual((await pool.query('SELECT * FROM wise_payment_ledger ORDER BY transfer_id')).rows,ledger);assert.deepEqual((await pool.query('SELECT * FROM wise_payment_review_resolutions ORDER BY transfer_id')).rows,resolutions);
 assert.equal(await count('priority_order_actions'),0);assert.equal(external,0);
});

async function seedMultiBuy(expiresAt = '2099-01-01T00:00:00Z', enabled = true) {
  for (const [key, value] of [['promo_2for3_enabled',String(enabled)],['promo_2for3_expires_at',expiresAt],['promo_2for3_mode','all'],['promo_2for3_products','[]']])
    await pool.query('INSERT INTO shop_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value',[key,value]);
}
function multiBuyInput(extra:any={}) {
  const paid = {...input().items[0],quantity:2};
  return input({items:[paid,{...paid,price:0,quantity:1,isFreeGift:true,variant:'2f3 Gratis (10 mg)'}],subtotal:40,total:58,...extra});
}
test('MULTIBUY actual checkout rejects every code family before order, stock or wallet changes',async()=>{
  await seedMultiBuy();await seedCheckoutCredit();
  for (const field of ['discountCode','partnerCode','kwkCode','rppReferralCode'])
    await assert.rejects(caller().create(multiBuyInput({[field]:field === 'rppReferralCode' ? 'RPP-ABCD-EFGH-IJKL-MNOP' : 'ANYCODE'})),/MULTIBUY_CODES_NICHT_KOMBINIERBAR/);
  assert.equal(await count('orders'),0);assert.equal(await count('stock_history'),0);assert.equal(await stock(),10);
  assert.equal((await pool.query("SELECT count(*)::int n FROM kwk_ledger WHERE type='redeemed'")).rows[0].n,0);assert.equal(external,0);
});
test('MULTIBUY actual KWK wallet debit remains authorized, atomic and replay-safe with three physical units',async()=>{
  await seedMultiBuy();await seedCheckoutCredit();
  const body=multiBuyInput({kwkCreditUsed:10,kwkCreditToken:createKwkToken(1)});
  const result=await caller().create(body);
  const saved=(await pool.query('SELECT subtotal,discount,total,kwk_credit_used FROM orders')).rows[0];
  assert.deepEqual(saved,{subtotal:'40.00',discount:'10.00',total:'48.00',kwk_credit_used:'10.00'});
  assert.equal(await stock(),7);
  assert.equal((await pool.query('SELECT credit_available FROM kwk_accounts WHERE id=1')).rows[0].credit_available,'40.00');
  assert.equal((await caller().create(body)).orderId,result.orderId);
  assert.equal(await stock(),7);assert.equal(await count('orders'),1);
  assert.equal((await pool.query("SELECT count(*)::int n FROM kwk_ledger WHERE type='redeemed'")).rows[0].n,1);assert.equal(external,0);
});
test('MULTIBUY actual authenticated partner wallet preview keeps self-order identity and available credit',async()=>{
  await seedMultiBuy();
  await pool.query("INSERT INTO partner_programs(key,label,customer_discount_policy,commission_policy,settlement_method,allow_self_order_credit,active) VALUES('partner','Synthetic partner','each_valid_code_use','each_paid_code_order','shop_credit',true,true)");
  await pool.query("INSERT INTO partners(id,name,email,code,partner_number,program_key,credit_balance,customer_discount_percent,commission_percent,country) VALUES(31,'Synthetic Owner','synthetic@example.test','OWN31','OWN-31','partner',50,10,10,'CH')");
  const preview=orderRouter.createCaller({req:{headers:{}},res:{},user:null,operationsPreview:{partnerId:31}} as any);
  const result:any=await preview.create(multiBuyInput({partnerNumber:'OWN-31',creditUsed:10}));
  assert.equal(result.operationsPreview.subtotal,40);assert.equal(result.operationsPreview.total,44);
  assert.equal((await pool.query('SELECT credit_balance FROM partners WHERE id=31')).rows[0].credit_balance,'50.00');
  assert.equal(await count('orders'),0);assert.equal(await count('stock_history'),0);assert.equal(await stock(),10);assert.equal(external,0);
});
test('MULTIBUY expired generated gift does not block checkout or become a charged line',async()=>{
  await seedMultiBuy('2020-01-01T00:00:00Z',false);
  const result=await caller().create(multiBuyInput());
  assert.equal((await pool.query('SELECT total FROM orders WHERE order_id=$1',[result.orderId])).rows[0].total,'58.00');
  assert.equal((await pool.query('SELECT count(*)::int n FROM order_items WHERE order_id=$1',[result.orderId])).rows[0].n,1);
  assert.equal(await stock(),8);assert.equal(external,0);
});

test('TIRZE50 actual checkout substitutes two paid and one free unit using neutral master stock; replay is safe', async () => {
  await seedMultiBuy();
  await pool.query('UPDATE substitution_config SET enabled=true WHERE id=1');
  const definitions = [
    {label:'10 mg',sku:'LOCAL-T10',inventoryArticleId:136,price:49,isActive:true},
    {label:'20 mg',sku:'LOCAL-MASTER',inventoryArticleId:51,price:80,isActive:true},
    {label:'30 mg',sku:'LOCAL-T30',inventoryArticleId:183,price:105,isActive:true},
    {label:'50 mg',sku:'LOCAL-T50',inventoryArticleId:160,price:140,isActive:true},
  ];
  await pool.query(`INSERT INTO articles(id,sku,name,shop_product_id,stock,is_active,shop_visible,category,selling_price,variants)
    VALUES (51,'LOCAL-MASTER','Tirzepatide','tirzepatide',8,1,1,'Vials',80,$1),
           (136,'LOCAL-T10','Tirzepatide (10 mg)','tirzepatide',0,1,0,'Vials',49,NULL),
           (183,'LOCAL-T30','Tirzepatide (30 mg)','tirzepatide',4,1,0,'Vials',105,NULL),
           (160,'LOCAL-T50','Tirzepatide (50 mg)','tirzepatide',0,1,0,'Vials',140,NULL)`, [JSON.stringify(definitions)]);
  const paid = {name:'Tirzepatide',dosage:'50 mg',variant:'50 mg',shopProductId:'tirzepatide',price:140,quantity:2,type:'peptide'};
  const body = input({items:[paid,{...paid,variant:'2f3 Gratis (50 mg)',price:0,quantity:1,isFreeGift:true}],subtotal:280,total:298});
  const result = await caller().create(body);
  const saved = (await pool.query('SELECT subtotal,discount,total,internal_note FROM orders WHERE order_id=$1',[result.orderId])).rows[0];
  assert.deepEqual([saved.subtotal,saved.discount,saved.total],['280.00','0.00','298.00']);
  assert.match(saved.internal_note,/Smart Substitution/);
  assert.equal(await stock(183),1); assert.equal(await stock(51),5);
  assert.equal(await stock(136),0); assert.equal(await stock(160),0);
  const movements = (await pool.query('SELECT article_id,sum(quantity_change)::int change FROM stock_history WHERE order_id=$1 GROUP BY article_id ORDER BY article_id',[result.orderId])).rows;
  assert.deepEqual(movements,[{article_id:51,change:-3},{article_id:183,change:-3}]);
  const lines = (await pool.query("SELECT dosage,price,quantity FROM order_items WHERE order_id=$1 AND dosage='50 mg' ORDER BY price DESC",[result.orderId])).rows;
  assert.deepEqual(lines,[{dosage:'50 mg',price:'140.00',quantity:2},{dosage:'50 mg',price:'0.00',quantity:1}]);
  assert.equal((await caller().create(body)).orderId,result.orderId);
  assert.equal(await stock(183),1);assert.equal(await stock(51),5);assert.equal(await count('orders'),1);assert.equal(external,0);
});

// Unbooked legacy plain-accessory repair: real admin route, local synthetic data only.
async function seedUnbookedBac() {
  const orderId='369-11494';
  await seedOrder(orderId,{subtotal:'8',discount:'0',shipping:'8',shippingCountry:'de',total:'16'});
  await pool.query('DELETE FROM order_items WHERE order_id=$1',[orderId]);
  await db.insert(orderItems).values({id:3265,orderId,name:'Bac Wasser 3ml',variant:'5x 3ml – 15€',type:'accessory',price:'4',quantity:2,articleId:null,isNasalSpray:false,isNasalDiySet:false,isPlugPlay:false});
  await pool.query(`INSERT INTO articles(id,sku,name,stock,is_active,category,selling_price,variants)
    VALUES(171,'20AB3CD','BAC Wasser 3 ml',100,1,'Zubehör',7,'[]')`);
  const p=await editPayload(orderId);
  return {...p,items:[{...p.items[0],name:'BAC Wasser 3 ml',variant:undefined,articleId:171,quantity:15,price:2}],subtotal:30,discount:0,shipping:8,total:38};
}
test('BAC unbooked ACTUAL order.update: binds canonical article, keeps row ID, books full 15 not delta 13; concurrent/reloaded replay is no-op without returns or sends',async()=>{
  const p=await seedUnbookedBac();const before=await editSnapshot();
  assert.equal(before.order_items[0].id,3265);assert.equal(before.order_items[0].article_id,null);assert.equal(before.order_items[0].quantity,2);assert.equal(before.stock_history.length,0);
  const results=await Promise.all([caller().update(p),caller().update(p)]);
  assert.equal(results.filter(r=>r.unchanged).length,1);assert.equal(await stock(171),85);
  const after=await editSnapshot(),item=after.order_items[0],o=after.orders[0];
  assert.equal(item.id,3265);assert.equal(item.article_id,171);assert.equal(item.quantity,15);assert.equal(item.price,'2.00');assert.equal(item.name,'BAC Wasser 3 ml');assert.equal(item.variant,null);assert.equal(item.type,'accessory');
  for(const flag of ['is_nasal_spray','is_nasal_diy_set','is_plug_play'])assert.equal(item[flag],false);
  assert.deepEqual([o.subtotal,o.discount,o.shipping,o.total],['30.00','0.00','8.00','38.00']);
  for(const field of ['status','paid_at','shipped_at','payment_method','shipping_country','email'])assert.deepEqual(o[field],before.orders[0][field]);
  assert.equal(after.stock_history.length,1);const h=after.stock_history[0];
  assert.deepEqual([h.article_id,h.quantity_before,h.quantity_change,h.quantity_after,h.change_type,h.order_id,h.user_name],[171,100,-15,85,'verkauf',p.orderId,'local-admin']);
  assert.equal(after.priority_stock_returns.length,0);assert.equal(after.priority_order_actions.length,1);assert.equal(after.priority_order_actions[0].stock_units,15);
  const audit=JSON.parse(after.priority_order_actions[0].reason);assert.equal(audit.beforeItems[0].shape.articleId,null);assert.equal(audit.afterItems[0].shape.articleId,171);assert.equal(audit.paymentOrRefundInitiated,false);
  assert.equal((await caller().update(await editPayload(p.orderId))).unchanged,true);assert.equal((await caller().update(p)).unchanged,true);assert.deepEqual(await editSnapshot(),after);
  assert.deepEqual(after.priority_order_tasks,before.priority_order_tasks);assert.deepEqual(after.partner_transactions,before.partner_transactions);assert.deepEqual(after.kwk_ledger,before.kwk_ledger);assert.deepEqual(after.invoices,before.invoices);
  assert.equal(after.articles.find((a:any)=>a.id===171).selling_price,'7.00');assert.equal(external,0);
});
test('BAC unbooked ACTUAL order.update: UI null article ID and legacy pack text resolve whitespace/NFKC-only exact canonical name; reload persists ID and replays once',async()=>{
  const p=await seedUnbookedBac();p.items=[{...p.items[0],name:'Bac Wasser3ml',variant:'5x 3ml – 15€',articleId:null}];
  assert.equal((await caller().update(p as any)).unchanged,false);assert.equal(await stock(171),85);
  const item=(await pool.query('SELECT * FROM order_items WHERE order_id=$1',[p.orderId])).rows[0];
  assert.equal(item.id,3265);assert.equal(item.article_id,171);assert.equal(item.name,'Bac Wasser3ml');assert.equal(item.variant,'5x 3ml – 15€');assert.equal(item.quantity,15);assert.equal(item.price,'2.00');
  const audit=JSON.parse((await pool.query('SELECT reason FROM priority_order_actions WHERE order_id=$1',[p.orderId])).rows[0].reason);assert.equal(audit.afterItems[0].shape.articleId,171);
  const after=await editSnapshot();assert.equal((await caller().update(await editPayload(p.orderId))).unchanged,true);assert.deepEqual(await editSnapshot(),after);assert.equal(await count('stock_history'),1);assert.equal(await count('priority_stock_returns'),0);assert.equal(external,0);
});
test('BAC unbooked ACTUAL order.update: NFKC and Unicode whitespace normalize, but never fuzzy alias/dosage matching',async()=>{
  const p=await seedUnbookedBac();p.items=[{...p.items[0],name:'ＢＡＣ\u00a0Wasser\t3\u2003ml',articleId:null}];
  await caller().update(p as any);assert.equal(await stock(171),85);assert.equal((await pool.query('SELECT article_id FROM order_items WHERE id=3265')).rows[0].article_id,171);assert.equal(external,0);
});
test('BAC unbooked ACTUAL order.update: missing/inactive/mismatched target and dosage/name changes reject with complete rollback',async()=>{
  const p=await seedUnbookedBac();
  for(const patch of [{articleId:999999},{articleId:9003},{name:'BAC Wasser 10 ml'},{name:'BAC Wasser 3 ml (GRATIS)',articleId:null},{name:'BAC Water 3 ml',articleId:null},{articleId:null,name:'BAC Wasser 3.0 ml'}]){
    const before=await editSnapshot();await assert.rejects(caller().update({...p,items:[{...p.items[0],...patch}]} as any),conflict('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED'));assert.deepEqual(await editSnapshot(),before);
  }
  await pool.query('UPDATE articles SET is_active=0 WHERE id=171');
  for(const articleId of [171,null]){const before=await editSnapshot();await assert.rejects(caller().update({...p,items:[{...p.items[0],articleId}]} as any),conflict('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED'));assert.deepEqual(await editSnapshot(),before);}
  assert.equal(await stock(171),100);assert.equal(external,0);
});
test('BAC unbooked ACTUAL order.update: multiple active normalized catalog candidates reject even explicit ID; inactive duplicate is not a candidate',async()=>{
  const p=await seedUnbookedBac();
  await pool.query(`INSERT INTO articles(id,sku,name,stock,is_active,category,selling_price) VALUES(172,'LOCAL-DUPLICATE','Bac Wasser3ml',100,1,'Zubehör',2)`);
  for(const articleId of [171,null]){const before=await editSnapshot();await assert.rejects(caller().update({...p,items:[{...p.items[0],articleId}]} as any),conflict('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED'));assert.deepEqual(await editSnapshot(),before);}
  await pool.query('UPDATE articles SET is_active=0 WHERE id=172');await caller().update(p);assert.equal(await stock(171),85);assert.equal(await stock(172),100);assert.equal(external,0);
});
test('BAC unbooked ACTUAL order.update: insufficient FULL demand and post-stock item failure roll header/item/stock/audit back; retry books 15 once',async()=>{
  const p=await seedUnbookedBac();await pool.query('UPDATE articles SET stock=14 WHERE id=171');
  let before=await editSnapshot();await assert.rejects(caller().update(p),conflict('invalid_stock'));assert.deepEqual(await editSnapshot(),before);
  await pool.query('UPDATE articles SET stock=100 WHERE id=171');await pool.query(`CREATE OR REPLACE FUNCTION priority_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'LOCAL_INJECTED'; END $$;
    CREATE TRIGGER priority_fail_item BEFORE UPDATE ON order_items FOR EACH ROW EXECUTE FUNCTION priority_fail()`);
  before=await editSnapshot();await assert.rejects(caller().update(p),/LOCAL_INJECTED|Failed query/);assert.deepEqual(await editSnapshot(),before);
  await pool.query('DROP TRIGGER priority_fail_item ON order_items');await caller().update(p);assert.equal(await stock(171),85);assert.equal(await count('stock_history'),1);assert.equal(await count('priority_order_actions'),1);assert.equal(await count('priority_stock_returns'),0);assert.equal(external,0);
});
test('BAC unbooked ACTUAL order.update: all old form flags and untracked peptide/mixed positions retain strict review guards',async()=>{
  const p=await seedUnbookedBac();
  for(const flag of ['is_nasal_spray','is_nasal_diy_set','is_plug_play']){
    await pool.query(`UPDATE order_items SET ${flag}=true WHERE id=3265`);const before=await editSnapshot();await assert.rejects(caller().update(p),conflict('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED'));assert.deepEqual(await editSnapshot(),before);await pool.query(`UPDATE order_items SET ${flag}=false WHERE id=3265`);
  }
  await pool.query("UPDATE order_items SET type='peptide' WHERE id=3265");let before=await editSnapshot();await assert.rejects(caller().update(p),conflict('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED'));assert.deepEqual(await editSnapshot(),before);
  await pool.query("UPDATE order_items SET type='accessory' WHERE id=3265");
  await db.insert(orderItems).values({orderId:p.orderId,name:'Untracked peptide',type:'peptide',price:'0',quantity:1});
  const mixed=await editPayload(p.orderId,{items:[p.items[0],...(await editPayload(p.orderId)).items.filter((i:any)=>i.id!==3265)],subtotal:30,discount:0,shipping:8,total:38});
  before=await editSnapshot();await assert.rejects(caller().update(mixed),conflict('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED'));assert.deepEqual(await editSnapshot(),before);assert.equal(await stock(171),100);assert.equal(external,0);
});
test('BAC unbooked ACTUAL order.update: mixed new peptide, missing/new explicit invalid ID and empty plan cannot open the accessory branch',async()=>{
  const p=await seedUnbookedBac();
  for(const patch of [{items:[{...p.items[0],type:'peptide'}]},{items:[{...p.items[0],articleId:0}]},{items:[{...p.items[0],articleId:-1}]},{items:[{...p.items[0],articleId:1.5}]},{items:[],subtotal:0,total:8}]){
    const before=await editSnapshot();await assert.rejects(caller().update({...p,...patch} as any));assert.deepEqual(await editSnapshot(),before);
  }
  assert.equal(await stock(171),100);assert.equal(external,0);
});
test('BAC unbooked ACTUAL order.update: any original history or return mapping prevents the no-history branch without phantom returns',async()=>{
  const p=await seedUnbookedBac();const original=await movement(p.orderId,171,-2);
  let before=await editSnapshot();await assert.rejects(caller().update(p),conflict('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED'));assert.deepEqual(await editSnapshot(),before);
  const returned=await movement(p.orderId,171,2,'retoure');
  await pool.query("INSERT INTO priority_stock_returns(order_id,original_movement_id,return_movement_id,reason,actor) VALUES($1,$2,$3,'Local guard fixture','local-admin')",[p.orderId,original,returned]);
  await pool.query('UPDATE stock_history SET order_id=\'OTHER-LOCAL\' WHERE order_id=$1',[p.orderId]);
  before=await editSnapshot();await assert.rejects(caller().update(p),conflict('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED'));assert.deepEqual(await editSnapshot(),before);assert.equal(await stock(171),100);assert.equal(external,0);
});

test('actual order.update removes a scanned, booked position from a paid mixed order without touching other positions, scans or invoice',async()=>{
 const orderId='PAID-MIXED-REMOVAL';
 await seedOrder(orderId,{status:'bezahlt',paidAt:new Date(),subtotal:'20',total:'38'});
 await db.insert(orderItems).values([
   {orderId,name:'Free accessory',type:'accessory',price:'0',quantity:1},
   {orderId,name:'Booked A',type:'peptide',price:'0',quantity:1,articleId:9001},
   {orderId,name:'Booked B',type:'accessory',price:'0',quantity:1,articleId:9003},
 ]);
 await pool.query("INSERT INTO invoices(invoice_number,order_number,date,date_iso,total_gross,html) VALUES('REMOVAL-INV',$1,'20.11.2026','2026-11-20',38,'unchanged')",[orderId]);
 await movement(orderId,9001,-1);await movement(orderId,9003,-1);
 const p=await editPayload(orderId);
 const a=p.items.find((i:any)=>i.articleId===9001);
 const b=p.items.find((i:any)=>i.articleId===9003);
 await pool.query(`INSERT INTO pack_unit_scans(order_id,request_id,line_key,sku,actor) VALUES
  ($1,'afc8824a-d2d5-4afe-b375-1f12be0ae157',$2,'SYNTHETIC-10MG','admin/1'),
  ($1,'69a9df44-af2b-4691-a561-4da28749f690',$3,'BAC-10ML','admin/1')`,[orderId,`i/${a.id}/9001/test/1`,`i/${b.id}/9003/test/1`]);
 const change={...p,items:p.items.filter((item:any)=>item.id!==a.id)};
 assert.equal((await caller().update(change)).unchanged,false);
 assert.equal(await stock(9001),10);
 assert.equal(await stock(9003),9);
 assert.equal(await count('priority_stock_returns'),1);
 assert.equal(await count('pack_unit_scans'),1);
 assert.deepEqual((await editPayload(orderId)).items,change.items);
 assert.equal((await pool.query('SELECT html FROM invoices WHERE order_number=$1',[orderId])).rows[0].html,'unchanged');
 assert.equal((await caller().update(change)).unchanged,true);
 const remaining=await editPayload(orderId);
 const dropsUnbooked={...remaining,items:remaining.items.filter((i:any)=>i.name!=='Original requested variant'),subtotal:0,total:18};
 await caller().update(dropsUnbooked);
 assert.equal(await count('priority_stock_returns'),1);
 assert.equal(await stock(9003),9);
 await assert.rejects(caller().delete({orderId}),/ORDER_FINANCIAL_CORRECTION_REVIEW_REQUIRED/);
 assert.equal((await caller().cancel({orderId,restock:true,reason:'Synthetic explicit cancellation'})).restoredStock,1);
 assert.equal(await stock(9003),10);
 assert.equal(external,0);
});

test('actual order.update reduces an ID-less checkout position using the original pack binding and retains the binding at the new quantity',async()=>{
 const p0=input({items:[{...input().items[0],quantity:3}],subtotal:60,total:78});
 const {orderId}=await caller().create(p0);
 const p=await editPayload(orderId);
 assert.equal(p.items[0].articleId,undefined);
 const changed={...p,items:[{...p.items[0],quantity:2}],subtotal:40,total:58};
 await caller().update(changed);
 assert.equal(await stock(9001),8);
 const binding=(await pool.query(`SELECT m.units,m.source_hash=md5(jsonb_build_array(i.name,i.variant,i.dosage,i.type,i.quantity,i.article_id,i.is_plug_play,i.is_nasal_diy_set,i.is_nasal_spray)::text) AS valid
 FROM pack_line_articles m JOIN order_items i ON i.id=m.item_id WHERE i.order_id=$1`,[orderId])).rows[0];
 assert.deepEqual(binding,{units:2,valid:true});
 assert.equal((await caller().delete({orderId})).restoredStock,2);
 assert.equal(await stock(9001),10);
 assert.equal((await caller().delete({orderId})).alreadyDeleted,true);
 assert.equal(await stock(9001),10);
});

test('actual deletion of an unbooked plain accessory returns no phantom stock, and missing peptide evidence still blocks it',async()=>{
 await seedOrder('UNBOOKED-DELETE');
 await pool.query("UPDATE order_items SET type='accessory' WHERE order_id='UNBOOKED-DELETE'");
 const preview=await caller().cleanupPreview({orderId:'UNBOOKED-DELETE'});
 assert.equal(preview.deletion.restockEligible,true);
 assert.equal((await caller().delete({orderId:'UNBOOKED-DELETE'})).restoredStock,0);
 assert.equal(await count('stock_history'),0);
 await seedOrder('MISSING-DELETE');
 await assert.rejects(caller().delete({orderId:'MISSING-DELETE'}),/ORDER_STOCK_HISTORY_REVIEW_REQUIRED/);
 assert.equal(await stock(9001),10);
});

async function paidOrderWithSubstitution(orderId: string) {
  await seedOrder(orderId,{status:'bezahlt',paidAt:new Date(),subtotal:'90',shipping:'0',total:'90'});
  await pool.query(`
    UPDATE order_items SET name='Replacement family (30 mg)',dosage='30 mg',variant='30 mg',quantity=3,price=30 WHERE order_id=$1;
  `,[orderId]);
  await db.insert(orderItems).values({orderId,name:'BAC gift',variant:'3 ml',type:'accessory',price:'0.00',quantity:3});
  const p=await editPayload(orderId);
  const old=p.items[0];
  await pool.query(`
    INSERT INTO pack_line_articles(item_id,article_id,units,source_hash)
    SELECT i.id,c.id,c.units,md5(jsonb_build_array(i.name,i.variant,i.dosage,i.type,i.quantity,i.article_id,i.is_plug_play,i.is_nasal_diy_set,i.is_nasal_spray)::text)
    FROM order_items i CROSS JOIN (VALUES(9001,7),(9002,1),(9003,1)) c(id,units) WHERE i.id=$1
  `,[old.id]);
  await movement(orderId,9001,-7);await movement(orderId,9002,-1);await movement(orderId,9003,-1);
  await pool.query("INSERT INTO invoices(invoice_number,order_number,date,date_iso,total_gross,html) VALUES($1,$2,'20.11.2026','2026-11-20',90,'original invoice')",[`INV-${orderId}`,orderId]);
  const replacement={articleId:9001,name:'Replacement family (10 mg)',dosage:'10 mg',variant:'10 mg',type:'peptide',price:9,quantity:10};
  return { p, old, replacement };
}

test('exchanging booked items and increasing the original free water from 3 to 10 saves in the same edit',async()=>{
  const orderId='MIXED-EXCHANGE-FREE-WATER';
  const {p,replacement}=await paidOrderWithSubstitution(orderId);
  const giftId=p.items[1].id;
  await pool.query("UPDATE order_items SET name='BAC Wasser 3ml (GRATIS)',variant='3ml' WHERE id=$1",[giftId]);
  await pool.query("UPDATE articles SET stock=100 WHERE id=9001");
  await db.insert(articles).values({id:171,sku:'SYNTHETIC-BAC-3ML',name:'BAC Wasser 3ml',shopProductId:'bac-wasser-3ml',stock:20,isActive:1,sellingPrice:'4.00'});
  const baseline=await editPayload(orderId);
  const gift={...baseline.items[1],quantity:10};
  const change={...baseline,items:[gift,{...replacement,price:70}],subtotal:700,discount:349,total:351,
    discountBreakdown:[{source:'manual_global_amount',label:'Manueller Gesamtrabatt',amount:349}]};
  const before=await editSnapshot();
  await assert.rejects(caller().update({...change,items:[{...gift,price:1},change.items[1]],subtotal:710,total:361}),/ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED/);
  assert.deepEqual(await editSnapshot(),before);
  const results=await Promise.all([caller().update(change),caller().update(change)]);
  assert.equal(results.filter(result=>result.unchanged).length,1);
  const updated=await editPayload(orderId);
  assert.equal(updated.total,351);
  assert.deepEqual(updated.items.map((row:any)=>[row.articleId??null,row.quantity]),[[null,10],[9001,10]]);
  assert.equal(updated.items[0].id,giftId);
  assert.equal(await stock(9001),97);
  assert.equal(await stock(9002),4);
  assert.equal(await stock(9003),10);
  assert.equal(await stock(171),20);
  assert.equal(await count('priority_stock_returns'),3);
  assert.equal((await pool.query('SELECT html FROM invoices WHERE order_number=$1',[orderId])).rows[0].html,'original invoice');
  assert.equal(external,0);
});

test('replacing a 3×30 mg order line whose stock was booked as 7+1+1 with 10×10 mg commits once and preserves the unmapped gift and invoice',async()=>{
  const orderId='MIXED-EXCHANGE';
  const {p,replacement}=await paidOrderWithSubstitution(orderId);
  const change={...p,items:[p.items[1],replacement]};
  const unchangedGift=(await pool.query('SELECT * FROM order_items WHERE id=$1',[p.items[1].id])).rows[0];
  const results=await Promise.all([caller().update(change),caller().update(change)]);
  assert.equal(results.filter(r=>r.unchanged).length,1);
  assert.equal(await stock(9001),0);
  assert.equal(await stock(9002),4);
  assert.equal(await stock(9003),10);
  assert.equal(await count('priority_stock_returns'),3);
  assert.equal(await count('stock_history'),7);
  assert.equal(await count('pack_line_articles'),0);
  const after=(await editPayload(orderId)).items;
  assert.equal(after.length,2);
  assert.equal(after[1].articleId,9001);
  assert.equal(after[1].quantity,10);
  assert.deepEqual((await pool.query('SELECT * FROM order_items WHERE id=$1',[p.items[1].id])).rows[0],unchangedGift);
  assert.equal((await pool.query('SELECT html FROM invoices WHERE order_number=$1',[orderId])).rows[0].html,'original invoice');
  assert.equal((await caller().cancel({orderId,restock:true,reason:'Synthetic exchange cancellation'})).restoredStock,10);
  assert.equal(await stock(9001),10);
  assert.equal(await stock(9002),4);
  assert.equal(await stock(9003),10);
  assert.equal(external,0);
});

test('exchanging an existing position in place uses the original binding and rolls back fully with insufficient net stock',async()=>{
  const orderId='MIXED-EXCHANGE-IN-PLACE';
  const {p,old,replacement}=await paidOrderWithSubstitution(orderId);
  const change={...p,items:[{...replacement,id:old.id},p.items[1]]};
  await pool.query("UPDATE articles SET stock=2 WHERE id=9001");
  const baseline=await editSnapshot();
  await assert.rejects(caller().update(change),conflict('invalid_stock'));
  assert.deepEqual(await editSnapshot(),baseline);
  assert.equal(await count('pack_line_articles'),3);
  await pool.query("UPDATE articles SET stock=3 WHERE id=9001");
  await caller().update(change);
  const after=(await editPayload(orderId)).items;
  assert.equal(after[0].id,old.id);
  assert.equal(after[0].articleId,9001);
  assert.equal(after[0].quantity,10);
  assert.equal(await stock(9001),0);
  assert.equal(await stock(9002),4);
  assert.equal(await stock(9003),10);
  assert.equal((await caller().update(change)).unchanged,true);
});

test('WaWi article search resolves the configured inventory ID for a variant with a neutral SKU and no dosage in its stock name',async()=>{
  const {articleRouter}=await import('./articleRouter.js');
  const articleCaller=articleRouter.createCaller({req:{headers:{}},res:{},user:{id:1,username:'local-admin',role:'admin'}} as any);
  await pool.query(`
    UPDATE articles SET sku='23AB10CD',name='Neutral stock article',shop_product_id='neutral-family' WHERE id=9001;
    UPDATE articles SET name='Neutral family (30 mg)',shop_product_id='neutral-family',
      variants='[{"dosage":"10 mg","sku":"23AB10CD","inventoryArticleId":9001,"price":20}]' WHERE id=9002;
  `);
  const result=await articleCaller.list({search:'Neutral family',onlyActive:true});
  const variant=result.find(article=>article.id===9002)?.variants.find(v=>v.label==='10 mg');
  assert.equal(variant?.inventoryArticleId,9001);
  assert.equal(variant?.inventoryArticleActive,true);
  assert.equal(variant?.stock,10);
});

test('exchange returns only the edited position’s booked batch and clears its scan; QR trace alone never adds to batch stock',async()=>{
  const orderId='MIXED-EXCHANGE-BATCH';
  const {p,old,replacement}=await paidOrderWithSubstitution(orderId);
  await pool.query(`
    INSERT INTO batches(id,batch_number,article_id,article_name,quantity,remaining_qty) VALUES
      (701,'BOOKED-A',9001,'Synthetic',10,3),
      (702,'SCAN-ONLY',9002,'Actual replacement',8,8),
      (703,'UNCHANGED',9003,'BAC',6,3);
  `);
  await pool.query(`
    INSERT INTO order_item_batches(order_id,order_item_id,article_id,article_name,batch_id,batch_number,quantity)
      VALUES($1,$2,9001,'Synthetic',701,'BOOKED-A',7),($1,$3,9003,'BAC',703,'UNCHANGED',3);
  `,[orderId,old.id,p.items[1].id]);
  await pool.query(`
    INSERT INTO pack_unit_scans(order_id,request_id,line_key,sku,actor,batch_id)
      VALUES($1,'99b329cb-3a02-4abf-bda3-e86481ad4bbe',$2,'SUBSTITUTED-5MG','admin/1',702);
  `,[orderId,`i/${old.id}/9002/old/1`]);
  const change={...p,items:[p.items[1],replacement]};
  const remaining=async()=> (await pool.query("SELECT remaining_qty FROM batches WHERE id IN (701,702,703) ORDER BY id")).rows.map((row:any)=>row.remaining_qty);
  await caller().update(change);
  assert.deepEqual(await remaining(),[10,8,3]);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM pack_unit_scans WHERE order_id=$1',[orderId])).rows[0].n,0);
  assert.deepEqual((await pool.query('SELECT batch_id FROM order_item_batches WHERE order_id=$1',[orderId])).rows,[{batch_id:703}]);
  await caller().update(change);
  assert.deepEqual(await remaining(),[10,8,3]);
  await caller().cancel({orderId,restock:true,reason:'Synthetic exchange batch cancellation'});
  await caller().cancel({orderId,restock:true,reason:'Synthetic exchange batch cancellation'});
  assert.deepEqual(await remaining(),[10,8,6]);
});

test('exchanging a position rolls stock, lines and lot assignments back when a batch return is inconsistent',async()=>{
  const orderId='MIXED-EXCHANGE-BATCH-CONFLICT';
  const {p,old,replacement}=await paidOrderWithSubstitution(orderId);
  await pool.query(`
    INSERT INTO batches(id,batch_number,article_id,article_name,quantity,remaining_qty) VALUES (710,'INCONSISTENT',9001,'Synthetic',10,10);
  `);
  await pool.query(`
    INSERT INTO order_item_batches(order_id,order_item_id,article_id,article_name,batch_id,batch_number,quantity)
      VALUES($1,$2,9001,'Synthetic',710,'INCONSISTENT',7);
  `,[orderId,old.id]);
  const before=await editSnapshot();
  await assert.rejects(caller().update({...p,items:[p.items[1],replacement]}),conflict('ORDER_BATCH_RETURN_REVIEW_REQUIRED'));
  assert.deepEqual(await editSnapshot(),before);
  assert.equal((await pool.query('SELECT remaining_qty FROM batches WHERE id=710')).rows[0].remaining_qty,10);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM order_item_batches WHERE order_id=$1',[orderId])).rows[0].n,1);
});

const MARK_REASON='Synthetic operator confirmed bank receipt';
const markInput=(orderId:string,extra:Record<string,unknown>={})=>({orderId,reason:MARK_REASON,requestId:randomUUID(),...extra});
test('markPaidManuallyPreview is read-only and reports only offen as eligible',async()=>{
 await seedOrder('MARK-PREVIEW');
 const before=await editSnapshot();
 const open=await caller().markPaidManuallyPreview({orderId:'MARK-PREVIEW'});
 assert.equal(open.canMarkPaid,true);assert.equal(open.blockingReason,null);assert.equal(open.status,'offen');
 assert.equal(open.communicationInitiated,false);assert.equal(open.paymentOrRefundInitiated,false);
 assert.deepEqual(await editSnapshot(),before);
 for(const status of ['bezahlt','gepackt','versendet','zugestellt','abgeholt','storniert']){
  const orderId=`MARK-PREVIEW-${status}`;await seedOrder(orderId,{status,paidAt:status==='storniert'?null:new Date()});
  const snapshot=await editSnapshot();
  const preview=await caller().markPaidManuallyPreview({orderId});
  assert.equal(preview.canMarkPaid,false);assert.equal(preview.blockingReason,'ORDER_MARK_PAID_MANUALLY_STATUS_NOT_OPEN');
  assert.deepEqual(await editSnapshot(),snapshot);
 }
 const nonadmin=orderRouter.createCaller({req:{headers:{}},res:{},user:{id:3,username:'synthetic-pack',role:'packing'}} as any);
 await assert.rejects(nonadmin.markPaidManuallyPreview({orderId:'MARK-PREVIEW'}));
 assert.equal(external,0);
});
test('markPaidManually moves only offen to bezahlt, sets paidAt, queues financial_status_bezahlt and records the operator reason',async()=>{
 await seedOrder('MARK-OPEN',{kwkCode:'KWK-2'});
 await pool.query("INSERT INTO kwk_referrals(kwk_id,order_id,commission_amount) VALUES(2,'MARK-OPEN',5); INSERT INTO kwk_ledger(kwk_id,order_id,type,amount,status) VALUES(2,'MARK-OPEN','pending_credit',5,'pending')");
 const requestId=randomUUID();
 const result=await caller().markPaidManually({orderId:'MARK-OPEN',reason:MARK_REASON,requestId});
 assert.equal(result.success,true);assert.equal(result.status,'bezahlt');assert.equal(result.emailSent,false);assert.equal(result.paymentOrRefundInitiated,false);assert.equal(result.alreadyApplied,false);
 const order=(await pool.query("SELECT status,paid_at FROM orders WHERE order_id='MARK-OPEN'")).rows[0];
 assert.equal(order.status,'bezahlt');assert.ok(order.paid_at);
 const task=(await pool.query("SELECT state FROM priority_order_tasks WHERE order_id='MARK-OPEN' AND task='financial_status_bezahlt'")).rows[0];
 assert.equal(task.state,'done');
 assert.equal((await pool.query('SELECT credit_available FROM kwk_accounts WHERE id=2')).rows[0].credit_available,'5.00');
 const audit=(await pool.query('SELECT action,actor,reason FROM priority_order_actions WHERE order_id=$1',['MARK-OPEN'])).rows;
 assert.equal(audit.length,1);assert.equal(audit[0].action,markPaidManuallyAction(requestId));assert.equal(audit[0].actor,'local-admin');
 const recorded=JSON.parse(audit[0].reason);assert.equal(recorded.operatorReason,MARK_REASON);assert.equal(recorded.requestId,requestId);assert.equal(recorded.oldStatus,'offen');assert.equal(recorded.newStatus,'bezahlt');
 const replay=await caller().markPaidManually({orderId:'MARK-OPEN',reason:MARK_REASON,requestId});
 assert.equal(replay.alreadyApplied,true);assert.equal(replay.status,'bezahlt');
 assert.equal((await pool.query("SELECT count(*)::int n FROM priority_order_actions WHERE order_id='MARK-OPEN'")).rows[0].n,1);
 assert.equal((await pool.query("SELECT paid_at FROM orders WHERE order_id='MARK-OPEN'")).rows[0].paid_at.toISOString(),order.paid_at.toISOString());
 await assert.rejects(caller().markPaidManually({orderId:'MARK-OPEN',reason:'Different synthetic justification',requestId}),(error:any)=>error.code==='CONFLICT');
 assert.equal(external,0);
});
test('markPaidManually rejects every non-offen status and missing or invalid reason/requestId without writing',async()=>{
 for(const status of ['bezahlt','gepackt','versendet','zugestellt','abgeholt','storniert']){
  const orderId=`MARK-DENY-${status}`;await seedOrder(orderId,{status,paidAt:status==='offen'?null:new Date()});
  const before=await editSnapshot();
  await assert.rejects(caller().markPaidManually(markInput(orderId)),(error:any)=>error.code==='PRECONDITION_FAILED' && String(error.message).includes('ORDER_MARK_PAID_MANUALLY_STATUS_NOT_OPEN'));
  assert.deepEqual(await editSnapshot(),before);
 }
 await seedOrder('MARK-INPUT');
 const before=await editSnapshot();
 await assert.rejects(caller().markPaidManually({orderId:'MARK-INPUT',reason:MARK_REASON} as any));
 await assert.rejects(caller().markPaidManually({orderId:'MARK-INPUT',reason:'no',requestId:randomUUID()}));
 await assert.rejects(caller().markPaidManually({orderId:'MARK-INPUT',reason:'   ',requestId:randomUUID()}));
 await assert.rejects(caller().markPaidManually({orderId:'MARK-INPUT',reason:MARK_REASON,requestId:'not-a-uuid'}));
 await assert.rejects(caller().markPaidManually({...markInput('MARK-INPUT'),status:'bezahlt'} as any));
 const nonadmin=orderRouter.createCaller({req:{headers:{}},res:{},user:{id:3,username:'synthetic-pack',role:'packing'}} as any);
 await assert.rejects(nonadmin.markPaidManually(markInput('MARK-INPUT')));
 assert.deepEqual(await editSnapshot(),before);assert.equal(external,0);
});
test('external agent markPaidManually enforces scopes, requestId idempotency and external_agent_audit without opening updateStatus',async()=>{
 await pool.query(`INSERT INTO users(id,username,password_hash,role) VALUES(1,'local-admin','synthetic-unusable-password','admin') ON CONFLICT (id) DO UPDATE SET username='local-admin',role='admin'`);
 await pool.query(`SELECT setval(pg_get_serial_sequence('users','id'), GREATEST((SELECT COALESCE(MAX(id),1) FROM users),1))`);
 await ensureExternalAgentSchema();
 await pool.query('TRUNCATE external_agent_audit,external_agent_operations,external_agents RESTART IDENTITY');
 const writer=await createExternalAgent({id:1,username:'local-admin',role:'admin'},{name:'Synthetic writer',scopes:['orders.write']});
 const reader=await createExternalAgent({id:1,username:'local-admin',role:'admin'},{name:'Synthetic reader',scopes:['orders.read']});
 await seedOrder('MARK-AGENT');
 const app=express();app.use('/api/agents/v1',createExternalAgentRouter());
 const server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));
 const address=server.address();if(!address||typeof address==='string')throw Error('No local test address');
 const request=(token:string,body:unknown)=>new Promise<{status:number;json:any}>((resolve,reject)=>{
  const payload=JSON.stringify(body);
  const req=http.request({host:'127.0.0.1',port:address.port,path:'/api/agents/v1/call',method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload)}},res=>{
   const chunks:Buffer[]=[];res.on('data',chunk=>chunks.push(chunk as Buffer));res.on('end',()=>resolve({status:res.statusCode||0,json:JSON.parse(Buffer.concat(chunks).toString('utf8'))}));
  });
  req.on('error',reject);req.end(payload);
 });
 try{
  const preview=await request(reader.token,{procedure:'order.markPaidManuallyPreview',input:{orderId:'MARK-AGENT'}});
  assert.equal(preview.status,200);assert.equal(preview.json.data.canMarkPaid,true);
  const denied=await request(reader.token,{procedure:'order.markPaidManually',requestId:randomUUID(),input:markInput('MARK-AGENT')});
  assert.equal(denied.status,403);assert.equal(denied.json.error.code,'FORBIDDEN');
  assert.equal((await pool.query("SELECT status FROM orders WHERE order_id='MARK-AGENT'")).rows[0].status,'offen');
  const missingOuter=await request(writer.token,{procedure:'order.markPaidManually',input:markInput('MARK-AGENT')});
  assert.equal(missingOuter.status,400);
  const missingReason=await request(writer.token,{procedure:'order.markPaidManually',requestId:randomUUID(),input:{orderId:'MARK-AGENT',requestId:randomUUID()}});
  assert.equal(missingReason.status,400);
  const invalidInner=await request(writer.token,{procedure:'order.markPaidManually',requestId:randomUUID(),input:{orderId:'MARK-AGENT',reason:MARK_REASON,requestId:'bad'}});
  assert.equal(invalidInner.status,400);
  const outer=randomUUID(),inner=randomUUID();
  const body={procedure:'order.markPaidManually',requestId:outer,input:{orderId:'MARK-AGENT',reason:MARK_REASON,requestId:inner}};
  const paid=await request(writer.token,body);assert.equal(paid.status,200);assert.equal(paid.json.data.status,'bezahlt');
  const replay=await request(writer.token,body);assert.equal(replay.status,200);assert.deepEqual(replay.json,paid.json);
  assert.equal((await pool.query("SELECT status FROM orders WHERE order_id='MARK-AGENT'")).rows[0].status,'bezahlt');
  const audits=(await pool.query("SELECT event,procedure,status,request_id FROM external_agent_audit WHERE procedure='order.markPaidManually' ORDER BY id")).rows;
  assert.ok(audits.some((row:any)=>row.event==='operation_claimed' && row.request_id===outer && row.status==='processing'));
  assert.ok(audits.some((row:any)=>row.event==='operation_succeeded' && row.request_id===outer && row.status==='succeeded'));
  assert.ok(audits.some((row:any)=>row.event==='request' && row.status==='rejected' && row.request_id===null));
  const closed=await request(writer.token,{procedure:'order.updateStatus',requestId:randomUUID(),input:{orderId:'MARK-AGENT',status:'storniert'}});
  assert.equal(closed.status,404);
  const again=await request(writer.token,{procedure:'order.markPaidManually',requestId:randomUUID(),input:markInput('MARK-AGENT')});
  assert.equal(again.status,412);assert.equal(again.json.error.code,'PRECONDITION_FAILED');
 }finally{
  server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
 }
 assert.equal(external,0);
});
