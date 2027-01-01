import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import test, { before, beforeEach, after, mock } from 'node:test';
import { eq } from 'drizzle-orm';
import { ENV } from './env.js';
import { getDb,getPool,closeDb,withReadOnlyDatabase } from './db.js';
import { manualPaidReopenPreview } from './manualPaidReopenService.js';
import { orders } from '../drizzle/schema.js';
import { ensurePriorityOrderIntegritySchema } from './priorityOrderIntegrity.js';
import { ensurePartnerFinancialSchema } from './partnerFinancialSchema.js';
import { ensureCrmCommunicationSchema } from './crmCommunicationSchema.js';
import { createWisePaymentService } from './wisePaymentService.js';
import { assertWiseSetupPrincipal, ensureWiseConfigSchema } from './wisePaymentConfig.js';
import { wisePaymentAdminRouter } from './wisePaymentAdminRouter.js';
import { sendPaymentReceiptEmail } from './emailService.js';
import { createWisePaymentSource, euroCents, normalizeWiseOrderReference, parseWiseCreated, WISE_PAYMENT_SCOPE, WISE_PENDING_STATUSES, type WisePaymentSource, type WiseTransfer } from './wisePaymentSource.js';
import { transitionOrderStatusInTransaction, runOrderStatusFinancialTask } from './orderStatusService.js';
import { lockOrder,deleteOrderAtomically } from './orderStockReturnService.js';

let pool:any,db:any, clock = new Date('2026-12-02T02:00:00Z'), network=0;
let records: WiseTransfer[] = [], sourceFailure=false, sends:any[]=[];
const own = {id:1316379192,profileId:82107617,currency:'EUR',type:'Balance',isInternal:true,ownedByCustomer:true,details:{targetProfile:82107617,balanceId:146183881,balanceAccountProfileId:82107617,balanceAccountBalanceId:146183881}};
let currentAccount:any=own;
const source: WisePaymentSource = {
 async validate(){},
 async list(start,end,pending=false){if(sourceFailure)throw Error('wise_pagination_incomplete');return records.filter(r=>(!start||new Date(r.created.replace(' ','T')+'Z')>=start)&&new Date(r.created.replace(' ','T')+'Z')<=end&&(!pending||WISE_PENDING_STATUSES.includes(r.status))).map(r=>({...r}));},
 async transfer(id){return {...records.find(r=>r.id===id)!};},
 async account(){return currentAccount;},
};
function service(sendReceipt: (snapshot:any) => Promise<any> = async(snapshot:any)=>{sends.push(snapshot);return {sent:true,resendEmailId:'synthetic'};}) {
 return createWisePaymentService({getPool:async()=>pool,source,now:()=>new Date(clock),sendReceipt});
}
function transfer(id=100,reference='369-11408',extra:any={}):WiseTransfer {
 return {id,business:82107617,status:'outgoing_payment_sent',targetAccount:1316379192,details:{reference},targetCurrency:'EUR',targetValue:78,sourceCurrency:'EUR',sourceValue:78,type:'standard',created:'2026-12-02 02:01:00',sourceAccount:null,...extra};
}
async function order(id='369-11408',extra:any={}) {
 await db.insert(orders).values({orderId:id,firstName:'Synthetic',lastName:'Owner',email:'synthetic@example.test',phone:'',street:'Local',houseNumber:'1',zip:'8000',city:'Local',country:'DE',subtotal:'90',discount:'20',shipping:'8',shippingCountry:'de',total:'78',paymentMethod:'SEPA',status:'offen',orderDate:clock,...extra});
}
async function state(id='369-11408'){return (await pool.query('SELECT * FROM orders WHERE order_id=$1',[id])).rows[0];}
async function ledger(){return (await pool.query('SELECT * FROM wise_payment_ledger ORDER BY transfer_id')).rows;}
async function activate(s=service()){await s.setEnabled(true);clock=new Date('2026-12-02T02:02:00Z');return s;}
async function tasks(){return (await pool.query('SELECT task,state FROM priority_order_tasks ORDER BY task')).rows;}
async function seedReview(t:WiseTransfer,reason='invalid_full_reference') {
 const evidence=JSON.stringify(t),hash=createHash('sha256').update(evidence).digest('hex');
 return (await pool.query(`INSERT INTO wise_payment_ledger(
  profile_id,balance_id,transfer_id,amount_cents,currency,transfer_created_at,first_observed_at,
  confirmed_observed_at,decision,review_reason,order_id,matched_order_total_cents,receipt_snapshot,
  evidence,evidence_sha256,latest_evidence,latest_status)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15,$16::jsonb,$17) RETURNING *`,
  [WISE_PAYMENT_SCOPE.profileId,WISE_PAYMENT_SCOPE.balanceId,t.id,euroCents(t.targetValue),t.targetCurrency,
   parseWiseCreated(t.created),new Date(clock.getTime()-30_000),null,'review',reason,null,null,null,evidence,hash,evidence,t.status])).rows[0];
}
function originalLedgerSnapshot(row:any) {
 return Object.fromEntries(['profile_id','balance_id','transfer_id','amount_cents','currency','transfer_created_at',
  'first_observed_at','evidence','evidence_sha256'].map(key=>[key,row[key]]));
}
before(async()=>{
 assert.equal(process.env.DATABASE_URL,'');assert.equal(process.env.DOTENV_CONFIG_PATH,'/dev/null');
 mock.method(globalThis,'fetch',async()=>{network++;throw Error('NETWORK_FORBIDDEN');});
 await closeDb();ENV.databaseUrl='postgresql://wise_local@127.0.0.1:56448/postgres';ENV.resendApiKey='';
 pool=await getPool();db=await getDb();
 await ensurePriorityOrderIntegritySchema();await ensurePartnerFinancialSchema();await ensureCrmCommunicationSchema();
 await service().install();
});
beforeEach(async()=>{
 records=[];sourceFailure=false;sends=[];network=0;clock=new Date('2026-12-02T02:00:00Z');currentAccount=own;ENV.resendApiKey='';
 await pool.query(`DROP TRIGGER IF EXISTS wise_test_fail ON wise_payment_ledger;
 TRUNCATE wise_payment_review_resolutions,wise_payment_journal_consumption,wise_payment_ledger,wise_transfer_baseline,wise_payment_control,priority_order_tasks,priority_checkout_receipts,priority_order_actions,priority_stock_returns,stock_history,order_items,orders,customers,articles,partners,partner_transactions,kwk_ledger,kwk_referrals,kwk_accounts,customer_communications CASCADE;
 INSERT INTO wise_payment_control(singleton) VALUES(true);
 INSERT INTO articles(id,sku,name,stock,is_active,category,selling_price) VALUES(9001,'SYNTHETIC','Synthetic',9,1,'Peptide',10);`);
});
after(async()=>{await closeDb();ENV.databaseUrl='';mock.restoreAll();});

test('reference parser accepts one bounded exact ID with a separated Unicode name suffix',()=>{
 const examples:[string,string][]=[
  ['369-11406','369-11406'],['369 11406','369-11406'],[' 369-11406 Oliver Gade ','369-11406'],
  ['369-11406 extra','369-11406'],['369-11406  Oliver Gade','369-11406'],
  ['369 11406 Dr. Élodie Müller-Sørensen','369-11406'],["369-11406 D’Arcy O'Neill",'369-11406'],
  ['369-11406 Jose\u0301 A\u0308nne','369-11406'],['369-11406 李 小龍','369-11406'],
  ['369-11406 Ольга Иванова','369-11406'],['369-1234567890123','369-1234567890123'],
  ['369-11406 '+ 'A'.repeat(246),'369-11406'],
 ];
 for(const [reference,expected] of examples)assert.equal(normalizeWiseOrderReference(reference),expected,JSON.stringify(reference));
});
test('reference parser rejects multiple IDs, numeric/joined suffixes, prefix prose, controls and overlength inputs',()=>{
 const rejected:unknown[]=[null,undefined,11406,{},'', '11406','Pakko 369-11406','Order 369-11406 Oliver Gade',
  '369-11406 369-11408','369-11406 / 369-11408','369-11406 Oliver 369-11408','369-11406 11408',
  '369-11406 2','369-11406 Oliver Gade 2','369-11406 Oliver2','369-11406Oliver Gade','369-11406-Oliver',
  '369-11406/Oliver','369-11406 .Oliver','369-11406 _Oliver','369-011406 Oliver','369-0 Oliver',
  '369-12345678901234 Oliver','369  11406 Oliver','369–11406 Oliver','369-11406 Oliver!','369-11406 Oliver_ Gade',
  '369-11406\n','\t369-11406 Oliver','369-11406 Oliver\rGade','369-11406\u0000 Oliver',
  '369-11406 Oliver\u0085Gade','369-11406 Oli\u200bver Gade','369-11406 \u202eOliver','\ufeff369-11406 Oliver',
  '369-11406 '+ 'A'.repeat(247),' '.repeat(257)+'369-11406',
 ];
 for(const reference of rejected)assert.equal(normalizeWiseOrderReference(reference),null,JSON.stringify(reference));
});

test('install default disabled; first activation records all 5 historical IDs and never pays/emails them; immutable restart cutoff',async()=>{
 const s=service();assert.equal((await s.status()).enabled,false);await order();
 records=[2528717301,2529129988,2529235404,2529672069,2530077679].map(id=>transfer(id,'369-11408',{created:'2026-12-01 15:44:00'}));
 await s.setEnabled(true);assert.equal((await pool.query('SELECT count(*)::int n FROM wise_transfer_baseline')).rows[0].n,5);
 const cutoff=(await s.status()).activatedAt;
 clock=new Date('2026-12-03T02:00:00Z');await service().cycle();
 assert.equal((await state()).status,'offen');assert.equal(sends.length,0);assert.equal((await ledger()).filter((r:any)=>r.decision==='baseline_ignored').length,5);assert.deepEqual(await tasks(),[]);
 await s.setEnabled(false);await service().setEnabled(true);assert.equal((await s.status()).activatedAt,cutoff);
 await assert.rejects(pool.query("UPDATE wise_payment_control SET activated_at=now()"),/WISE_ACTIVATION_IMMUTABLE/);
});
test('incomplete capped baseline fails closed with no activation, partial baseline or historical tasks',async()=>{
 await order();sourceFailure=true;const s=service();await assert.rejects(s.setEnabled(true),/wise_pagination_incomplete/);
 assert.equal((await s.status()).enabled,false);assert.equal((await s.status()).activatedAt,null);
 assert.equal((await pool.query('SELECT count(*)::int n FROM wise_transfer_baseline')).rows[0].n,0);assert.equal((await state()).status,'offen');assert.equal(sends.length,0);
});
test('new exact payment atomically commits ledger + canonical paid + finance/receipt, duplicates once, totals and stock unchanged',async()=>{
 await order('369-11408',{creditUsed:'12',kwkCreditUsed:'5'});const before=await state();const s=await activate();records=[transfer()];
 const result=await Promise.allSettled([s.cycle(),service().cycle()]);assert.equal(result.filter(x=>x.status==='fulfilled').length,1);
 assert.equal((await state()).status,'bezahlt');assert.equal((await ledger()).length,1);assert.equal((await ledger())[0].decision,'applied');assert.equal((await ledger())[0].amount_cents,'7800');assert.equal((await ledger())[0].matched_order_total_cents,'7800');
 assert.equal((await state()).paid_at.toISOString(),'2026-12-02T02:02:00.000Z');assert.equal(sends.length,1);assert.deepEqual(await tasks(),[{task:'financial_status_bezahlt',state:'done'},{task:'payment_receipt',state:'done'}]);
 await s.cycle();assert.equal(sends.length,1);assert.equal((await state()).paid_at.toISOString(),'2026-12-02T02:02:00.000Z');
 for(const key of ['total','subtotal','discount','shipping','credit_used','kwk_credit_used','partner_commission'])assert.equal((await state())[key],before[key],key);
 assert.equal((await pool.query('SELECT stock FROM articles WHERE id=9001')).rows[0].stock,9);assert.equal((await pool.query('SELECT count(*)::int n FROM stock_history')).rows[0].n,0);assert.equal(network,0);
 await assert.rejects(pool.query("UPDATE wise_payment_ledger SET amount_cents=7900 WHERE decision='applied'"),/WISE_APPLIED_PAYMENT_IMMUTABLE/);
});
test('new postactivation name-suffix payment pays its unique exact order and sends the normal receipt once',async()=>{
 await order('369-11406');const s=await activate();const t=transfer(600,'369-11406 Oliver Gade');records=[t];
 await s.cycle();const row=(await ledger())[0],paid=await state('369-11406');
 assert.equal(paid.status,'bezahlt');assert.equal(paid.paid_at.toISOString(),'2026-12-02T02:02:00.000Z');
 assert.equal(row.decision,'applied');assert.equal(row.order_id,'369-11406');assert.equal(row.amount_cents,'7800');
 assert.equal(row.matched_order_total_cents,'7800');assert.equal(row.evidence.details.reference,t.details.reference);
 assert.equal(sends.length,1);assert.equal(sends[0].orderId,'369-11406');assert.equal(sends[0].amountCents,7800);
 assert.deepEqual(await tasks(),[{task:'financial_status_bezahlt',state:'done'},{task:'payment_receipt',state:'done'}]);
 await s.cycle();await service().cycle();assert.equal((await ledger()).length,1);assert.equal(sends.length,1);
 assert.equal((await state('369-11406')).paid_at.getTime(),paid.paid_at.getTime());assert.equal(network,0);
});
test('previous invalid_full_reference review retries an unchanged postactivation name payment exactly once with immutable original evidence',async()=>{
 await order('369-11406');const s=await activate();const t=transfer(601,'369-11406 Oliver Gade');
 const seeded=await seedReview(t),snapshot=originalLedgerSnapshot(seeded);records=[t];
 await s.cycle();const applied=(await ledger())[0],paid=await state('369-11406');
 assert.equal(applied.decision,'applied');assert.equal(applied.review_reason,null);assert.equal(applied.order_id,'369-11406');
 assert.equal(paid.status,'bezahlt');assert.equal(sends.length,1);assert.equal(sends[0].orderId,'369-11406');
 assert.equal(paid.paid_at.toISOString(),'2026-12-02T02:02:00.000Z');assert.equal(applied.confirmed_observed_at.getTime(),paid.paid_at.getTime());
 assert.notEqual(applied.confirmed_observed_at.getTime(),seeded.first_observed_at.getTime());
 assert.deepEqual(originalLedgerSnapshot(applied),snapshot);assert.deepEqual(applied.evidence,t);
 assert.equal(applied.evidence_sha256,createHash('sha256').update(JSON.stringify(t)).digest('hex'));
 assert.deepEqual(await tasks(),[{task:'financial_status_bezahlt',state:'done'},{task:'payment_receipt',state:'done'}]);
 await s.cycle();await service().cycle();assert.equal(sends.length,1);assert.equal((await ledger()).length,1);
 assert.equal((await state('369-11406')).paid_at.getTime(),paid.paid_at.getTime());
 assert.deepEqual(originalLedgerSnapshot((await ledger())[0]),snapshot);assert.equal(network,0);
});
test('reference-only retry sees a manually paid order, preserves paidAt and never queues a retrospective receipt',async()=>{
 await order('369-11406');const s=await activate();const t=transfer(602,'369-11406 Oliver Gade');
 const seeded=await seedReview(t),snapshot=originalLedgerSnapshot(seeded);records=[t];
 const manuallyPaidAt=new Date('2026-12-02T02:01:20Z');
 await db.transaction(async(tx:any)=>transitionOrderStatusInTransaction(tx,{orderId:'369-11406',status:'bezahlt',observedPaidAt:manuallyPaidAt}));
 await s.cycle();await service().cycle();const row=(await ledger())[0],paid=await state('369-11406');
 assert.equal(row.decision,'already_paid');assert.equal(row.review_reason,'order_already_paid_no_receipt');
 assert.equal(paid.status,'bezahlt');assert.equal(paid.paid_at.getTime(),manuallyPaidAt.getTime());
 assert.equal(row.confirmed_observed_at,null);assert.equal(row.receipt_snapshot,null);assert.equal(sends.length,0);
 assert.ok((await tasks()).every((task:any)=>task.task!=='payment_receipt'));
 assert.deepEqual(originalLedgerSnapshot(row),snapshot);assert.equal(network,0);
});
test('reference-only retry never applies changed original reference or amount, even when the current payment matches',async()=>{
 await order('369-11406');await order('369-11409');const s=await activate();
 const originals=[transfer(603,'369-11406 Oliver Gade'),transfer(604,'369-11409 Élodie Müller',{targetValue:79,sourceValue:79})];
 const seeded=await Promise.all(originals.map(t=>seedReview(t)));
 records=[transfer(603,'369-11406 Oliver Ga\u0301de'),transfer(604,'369-11409 Élodie Müller')];
 await s.cycle();const first=await ledger();
 for(let i=0;i<first.length;i++){
  assert.equal(first[i].decision,'review');assert.equal(first[i].review_reason,'reference_review_evidence_changed');
  assert.deepEqual(originalLedgerSnapshot(first[i]),originalLedgerSnapshot(seeded[i]));
  assert.deepEqual(first[i].latest_evidence,records[i]);
 }
 // Restoring the old evidence does not make the new review reason retryable.
 records=originals;await service().cycle();assert.deepEqual(await ledger(),first);
 assert.equal((await state('369-11406')).status,'offen');assert.equal((await state('369-11409')).status,'offen');
 assert.equal(sends.length,0);assert.deepEqual(await tasks(),[]);assert.equal(network,0);
});
test('name-suffix activation history and newly discovered older IDs remain excluded, including seeded reference reviews',async()=>{
 for(const id of ['369-11406','369-11409','369-11410','369-11411'])await order(id);
 const atActivation=transfer(605,'369-11406 Oliver Gade',{created:'2026-12-01 00:00:00'});
 const seededAtActivation=transfer(606,'369-11409 Élodie Müller',{created:'2026-12-01 00:01:00'});
 records=[atActivation,seededAtActivation];const s=await activate(),cutoff=(await s.status()).activatedAt;
 const older=transfer(607,'369-11410 李 小龍',{created:'2026-12-01 00:02:00'});
 const seededOlder=transfer(608,"369-11411 D’Arcy O'Neill",{created:'2026-12-01 00:03:00'});
 const baselineBefore=(await pool.query('SELECT * FROM wise_transfer_baseline ORDER BY transfer_id')).rows;
 const seeded=[await seedReview(seededAtActivation),await seedReview(seededOlder)];records.push(older,seededOlder);
 await s.cycle();await service().cycle();const rows=await ledger();
 for(const row of rows){
  assert.equal(row.decision,Number(row.transfer_id)<=606?'baseline_ignored':'review');
  assert.equal(row.review_reason,Number(row.transfer_id)<=606?'completed_or_terminal_at_activation':'new_id_older_than_activation_manual_review');
 }
 for(const original of seeded)assert.deepEqual(originalLedgerSnapshot(rows.find((row:any)=>row.transfer_id===original.transfer_id)),originalLedgerSnapshot(original));
 for(const id of ['369-11406','369-11409','369-11410','369-11411'])assert.equal((await state(id)).status,'offen');
 assert.equal((await s.status()).activatedAt,cutoff);assert.deepEqual((await pool.query('SELECT * FROM wise_transfer_baseline ORDER BY transfer_id')).rows,baselineBefore);
 assert.equal(sends.length,0);assert.deepEqual(await tasks(),[]);assert.equal(network,0);
});
test('other review reasons remain sticky after the parser accepts a name suffix and all current guards match',async()=>{
 const reasons=['exact_amount_mismatch','ambiguous_order_reference','unproven_own_balance','pending_transfer_evidence_changed',
  'baseline_pending_evidence_changed','reference_review_evidence_changed','new_id_older_than_activation_manual_review',
  'order_not_found','order_not_open_or_payment_marker','currency_or_fx','unsupported_transfer_type'];
 const s=await activate(),seeded:any[]=[];
 for(let i=0;i<reasons.length;i++){
  const id=`369-${11500+i}`;await order(id);const t=transfer(620+i,`${id} Oliver Gade`);records.push(t);
  seeded.push(await seedReview(t,reasons[i]));
 }
 await s.cycle();await service().cycle();assert.deepEqual(await ledger(),seeded);
 for(let i=0;i<reasons.length;i++)assert.equal((await state(`369-${11500+i}`)).status,'offen');
 assert.equal(sends.length,0);assert.deepEqual(await tasks(),[]);assert.equal(network,0);
});
test('baseline pending transitions allowed beyond 14 days; historical completed and newly discovered old IDs never backfilled',async()=>{
 await order();records=[transfer(101,'369-11408',{created:'2026-11-01 00:00:00',status:'processing'})];const s=await activate();
 records=[transfer(101,'369-11408',{created:'2026-11-01 00:00:00'})];await s.cycle();assert.equal((await state()).status,'bezahlt');assert.equal(sends.length,1);
 await order('369-11409');records.push(transfer(102,'369-11409',{created:'2026-12-01 00:00:00'}));await s.cycle();
 assert.equal((await state('369-11409')).status,'offen');assert.equal((await ledger())[1].review_reason,'new_id_older_than_activation_manual_review');assert.equal(sends.length,1);
});
test('anchored reference and exact locked total: prose/numeric ambiguity, amount/currency/FX/target/type/refunds never auto match',async()=>{
 await order();const s=await activate();const bad=[
 {details:{reference:'Pakko 369-11408'}},{details:{reference:'11408'}},{details:{reference:'369-11408 11409'}},{targetValue:77,sourceValue:77},
 {targetValue:79,sourceValue:79},{targetCurrency:'USD'},{sourceCurrency:'USD'},{targetAccount:1},{type:'charge'},{type:'third_party'},{type:'conversion'},
 {status:'bounced_back'},{status:'funds_refunded'},{status:'charged_back'},{sourceAccount:10},{sourceValue:77},
 {details:{reference:'369-99999'}},
 ];records=bad.map((extra,i)=>transfer(200+i,'369-11408',extra));await s.cycle();assert.equal((await state()).status,'offen');assert.equal(sends.length,0);assert.equal((await ledger()).length,bad.length);assert.ok((await ledger()).every((r:any)=>r.decision==='review'));
 records=[transfer(300,'369 11408')];await s.cycle();assert.equal((await state()).status,'bezahlt');
});
test('duplicate full payments/order and already paid/shipped are recorded without status regression or retrospective receipt',async()=>{
 await order();await order('369-11409',{status:'versendet',paidAt:new Date('2026-12-01T00:00:00Z'),shippedAt:new Date('2026-12-01T01:00:00Z')});
 const s=await activate();records=[transfer(100),transfer(101),transfer(102,'369-11409')];await s.cycle();
 assert.equal((await ledger())[1].review_reason,'order_already_has_full_payment');assert.equal((await ledger())[2].decision,'already_paid');assert.equal((await state('369-11409')).status,'versendet');assert.equal(sends.length,1);
});
test('pending evidence cannot change amount/reference/created before completion',async()=>{
 await order();const s=await activate();records=[transfer(100,'369-11408',{status:'processing'})];await s.cycle();assert.equal((await ledger())[0].decision,'pending');
 records=[transfer(100,'369-11408',{targetValue:79,sourceValue:79})];await s.cycle();assert.equal((await ledger())[0].review_reason,'pending_transfer_evidence_changed');assert.equal((await state()).status,'offen');
});
test('ledger insert failure rolls back paid + both tasks (same transaction), next cycle recovers once',async()=>{
 await order();const s=await activate();records=[transfer()];await pool.query(`CREATE OR REPLACE FUNCTION wise_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'SYNTHETIC_FAILURE'; END $$;CREATE TRIGGER wise_test_fail BEFORE INSERT ON wise_payment_ledger FOR EACH ROW EXECUTE FUNCTION wise_fail();`);
 await assert.rejects(s.cycle());assert.equal((await state()).status,'offen');assert.equal((await ledger()).length,0);assert.deepEqual(await tasks(),[]);assert.equal(sends.length,0);
 await pool.query('DROP TRIGGER wise_test_fail ON wise_payment_ledger');await s.cycle();assert.equal((await state()).status,'bezahlt');assert.equal(sends.length,1);
});
test('concurrent canonical edit waits on shared order lock: worker matches latest committed total, not pre-lock value',async()=>{
 await order();const s=await activate();records=[transfer()];const client=await pool.connect();
 await client.query('BEGIN');await client.query("SELECT * FROM orders WHERE order_id='369-11408' FOR UPDATE");
 const cycle=s.cycle();await new Promise(r=>setTimeout(r,100));await client.query("UPDATE orders SET total=79 WHERE order_id='369-11408'");await client.query('COMMIT');client.release();await cycle;
 assert.equal((await ledger())[0].review_reason,'exact_amount_mismatch');assert.equal((await state()).total,'79.00');assert.equal((await state()).status,'offen');assert.equal(sends.length,0);
});
test('canonical status concurrent paid update wins safely, immutable paidAt and no Wise retroactive receipt',async()=>{
 await order();const s=await activate();records=[transfer()];await db.transaction(async(tx:any)=>transitionOrderStatusInTransaction(tx,{orderId:'369-11408',status:'bezahlt',observedPaidAt:new Date('2026-12-02T02:01:20Z')}));
 await s.cycle();assert.equal((await ledger())[0].decision,'already_paid');assert.equal(sends.length,0);assert.equal((await state()).paid_at.toISOString(),'2026-12-02T02:01:20.000Z');
 await db.transaction(async(tx:any)=>transitionOrderStatusInTransaction(tx,{orderId:'369-11408',status:'bezahlt'}));assert.equal((await state()).paid_at.toISOString(),'2026-12-02T02:01:20.000Z');
});
test('crash after commit before tasks: pending worker restarts, snapshot remains actual amount despite later order edit',async()=>{
 await order();const s=await activate();records=[transfer()];
 const connect=pool.connect.bind(pool);
 const intercept=mock.method(pool,'connect',async()=>{
   const connection=await connect();const original=connection.query.bind(connection);
   connection.query=async(q:any,v:any)=>{if((typeof q==='string'?q:q?.text??'').startsWith('UPDATE priority_order_tasks t SET'))throw Error('SYNTHETIC_CRASH');return original(q,v);};
   const release=connection.release.bind(connection);connection.release=(...args:any[])=>{connection.query=original;return release(...args);};return connection;
 });
 await s.cycle();intercept.mock.restore();assert.equal((await state()).status,'bezahlt');assert.equal(sends.length,0);assert.equal((await tasks()).filter((r:any)=>r.state==='pending').length,2);
 await db.transaction(async(tx:any)=>{await lockOrder(tx,'369-11408');await tx.update(orders).set({total:'80',firstName:'Edited',communicationLanguage:'en'}).where(eq(orders.orderId,'369-11408'));});
 await service().cycle();assert.equal(sends.length,1);assert.equal(sends[0].amountCents,7800);assert.equal(sends[0].customerFirstName,'Synthetic');assert.equal(sends[0].communicationLanguage,'de');assert.equal((await state()).total,'80.00');
});
test('provider accepted but lost response: one durable unknown task, provider key + CRM archive, no restart resend',async()=>{
 await order();ENV.resendApiKey='synthetic-resend-key';const attempted:any[]=[];
 const intercept=mock.method(globalThis,'fetch',async(url:any,init:any)=>{assert.equal(url,'https://api.resend.com/emails');attempted.push(init);throw Error('SYNTHETIC_LOST_RESPONSE');});
 const s=await activate(service(sendPaymentReceiptEmail));records=[transfer()];await s.cycle();intercept.mock.restore();
 // Existing CRM sender makes two immediate attempts with the SAME provider key.
 assert.equal(attempted.length,2);assert.ok(attempted.every(r=>r.headers['Idempotency-Key']==='payment-receipt-369-11408'));
 assert.equal((await tasks()).find((r:any)=>r.task==='payment_receipt').state,'unknown');
 assert.equal((await pool.query('SELECT count(*)::int n FROM customer_communications')).rows[0].n,1);
 await s.cycle();assert.equal(attempted.length,2);assert.equal((await s.status()).communicationReviewCount,1);
});
test('successful receipt actual CRM provider identity and archive once, existing key never resends',async()=>{
 await order('369-11408',{communicationLanguage:'en'});ENV.resendApiKey='synthetic-resend-key';let calls=0;
 const intercept=mock.method(globalThis,'fetch',async(url:any,init:any)=>{calls++;assert.equal(url,'https://api.resend.com/emails');const payload=JSON.parse(init.body);assert.equal(payload.from,'369 Research <noreply@coreversand.de>');assert.equal(payload.reply_to,'support@369research.eu');assert.match(payload.text,/Amount received: 78.00 €/);return new Response('{"id":"synthetic-provider-id"}',{status:200});});
 const s=await activate(service(sendPaymentReceiptEmail));records=[transfer()];await s.cycle();await s.cycle();
 const row=(await pool.query('SELECT * FROM customer_communications')).rows[0];assert.equal(row.resend_email_id,'synthetic-provider-id');assert.equal(row.idempotency_key,'payment-receipt-369-11408');assert.equal(row.status,'sent');assert.equal(calls,1);
 await sendPaymentReceiptEmail((await ledger())[0].receipt_snapshot);assert.equal(calls,1);intercept.mock.restore();
});
test('financial services: Wise paid releases KWK once, partner only after canonical shipping then once',async()=>{
 await pool.query(`INSERT INTO partners(id,partner_number,name,code,commission_type,commission_percent,credit_balance) VALUES(1,'SYNTHETIC','Synthetic Partner','SYNTHETIC','dauerhaft',10,0);
 INSERT INTO kwk_accounts(id,kwk_number,referral_code,name,email,phone,password_hash) VALUES(1,'SYNTHETIC','SYNTHETIC','Synthetic','synthetic-kwk@example.test','1','unused');`);
 await order('369-11408',{partnerSourceId:1,partnerCode:'SYNTHETIC',partnerCommission:'9'});
 await pool.query("INSERT INTO kwk_ledger(kwk_id,order_id,amount,type,status) VALUES(1,'369-11408',5,'pending_credit','pending')");
 const s=await activate();records=[transfer()];await s.cycle();await s.cycle();
 assert.equal((await pool.query("SELECT count(*)::int n FROM kwk_ledger WHERE type='credit_released'")).rows[0].n,1);
 assert.equal((await pool.query("SELECT count(*)::int n FROM partner_transactions WHERE type='provision'")).rows[0].n,0);
 await db.transaction((tx:any)=>transitionOrderStatusInTransaction(tx,{orderId:'369-11408',status:'versendet',trackingNumber:'SYNTHETIC'}));
 assert.equal(await runOrderStatusFinancialTask(db,'369-11408','versendet'),false);
 await runOrderStatusFinancialTask(db,'369-11408','versendet');assert.equal((await pool.query("SELECT count(*)::int n FROM partner_transactions WHERE type='provision'")).rows[0].n,1);
 assert.equal((await pool.query("SELECT count(*)::int n FROM kwk_ledger WHERE type='credit_released'")).rows[0].n,1);
 await s.cycle();assert.equal((await state()).status,'versendet');assert.equal(sends.length,1);
});
test('applied transfer later bounce/refund recorded for manual review, never unpaid or stock/refund mutation',async()=>{
 await order();const s=await activate();records=[transfer()];await s.cycle();const paid=(await state()).paid_at;
 records=[transfer(100,'369-11408',{status:'bounced_back'})];await s.cycle();assert.equal((await ledger())[0].decision,'applied');assert.equal((await ledger())[0].review_reason,'applied_transfer_status_regression_review');assert.equal((await state()).status,'bezahlt');assert.equal((await state()).paid_at.getTime(),paid.getTime());assert.equal(sends.length,1);
});

test('bad own-balance proof and unsupported order states never auto apply',async()=>{
 await order();const s=await activate();currentAccount={...own,isInternal:false};records=[transfer()];await s.cycle();assert.equal((await ledger())[0].review_reason,'unproven_own_balance');assert.equal((await state()).status,'offen');
 currentAccount=own;await order('369-11409',{status:'gepackt'});await order('369-11410',{status:'storniert',cancelledAt:clock});records=[transfer(101,'369-11409'),transfer(102,'369-11410')];await s.cycle();assert.equal(sends.length,0);assert.equal((await state('369-11409')).status,'gepackt');assert.equal((await state('369-11410')).status,'storniert');
});
test('exact order reference collision is manual review, never arbitrary first row',async()=>{
 await order();await order('369-11409',{externalOrderReference:'369-11408'});const s=await activate();records=[transfer()];await s.cycle();assert.equal((await ledger())[0].review_reason,'ambiguous_order_reference');assert.equal((await state()).status,'offen');assert.equal(sends.length,0);
});
test('cleanup shares order lock; deletion committed before matcher yields review, no resurrected order/payment',async()=>{
 await order();const s=await activate();records=[transfer()];await deleteOrderAtomically(db,'369-11408',false,'Synthetic');await s.cycle();assert.equal((await ledger())[0].review_reason,'order_not_found');assert.equal(await state(),undefined);assert.equal(sends.length,0);
});
test('running/unknown receipt never autoretries; interrupted finance reclaims idempotently and completes',async()=>{
 await order();const s=await activate();records=[transfer()];await s.cycle();
 await pool.query("UPDATE priority_order_tasks SET state='running' WHERE task IN ('payment_receipt','financial_status_bezahlt')");await service().cycle();
 assert.equal(sends.length,1);assert.equal((await tasks()).find((r:any)=>r.task==='payment_receipt').state,'running');assert.equal((await tasks()).find((r:any)=>r.task==='financial_status_bezahlt').state,'done');assert.equal((await s.status()).communicationReviewCount,1);
});
test('invalid receipt email: payment stays committed, task unknown and no provider request',async()=>{
 await order('369-11408',{email:'invalid'});ENV.resendApiKey='synthetic-only';const s=await activate(service(sendPaymentReceiptEmail));records=[transfer()];await s.cycle();assert.equal((await state()).status,'bezahlt');assert.equal((await tasks()).find((r:any)=>r.task==='payment_receipt').state,'unknown');assert.equal(network,0);await s.cycle();assert.equal(network,0);
});
test('journal BNK/step/incoming UUID never guessed into numeric standard ID; API scan only and raw evidence retained',async()=>{
 await pool.query(`CREATE TABLE IF NOT EXISTS wise_webhook_events(body_sha256 text PRIMARY KEY,raw_body bytea NOT NULL,received_at timestamptz NOT NULL,signature_verified boolean NOT NULL)`);
 await order();const s=await activate();const raw=Buffer.from(JSON.stringify({data:{transfer_reference:'BNK-100',step_id:100,incoming_transfer_id:'11111111-1111-4111-8111-111111111111',channel_name:'TRANSFER',resource:{type:'balance-account',profile_id:82107617,id:146183881}}}));
 await pool.query('INSERT INTO wise_webhook_events VALUES($1,$2,$3,true) ON CONFLICT DO NOTHING',['a'.repeat(64),raw,clock]);await s.cycle();assert.equal((await state()).status,'offen');assert.equal((await ledger()).length,0);assert.equal((await pool.query('SELECT decision FROM wise_payment_journal_consumption')).rows[0].decision,'no_documented_standard_transfer_id');assert.deepEqual((await pool.query('SELECT raw_body FROM wise_webhook_events')).rows[0].raw_body,raw);assert.equal(sends.length,0);
});

test('baseline pending immutable amount/reference snapshot guards first completion',async()=>{
 await order();records=[transfer(100,'369-11408',{created:'2026-12-01 00:00:00',status:'processing'})];const s=await activate();
 records=[transfer(100,'369-11408',{created:'2026-12-01 00:00:00',targetValue:79,sourceValue:79})];await s.cycle();assert.equal((await ledger())[0].review_reason,'baseline_pending_evidence_changed');assert.equal((await state()).status,'offen');assert.equal(sends.length,0);
});

test('explicit open catchup overrides historical baseline once and never queues receipt',async()=>{
 await order();await order('369-11410');await order('369-11407',{status:'versendet',paidAt:new Date('2026-12-01T01:00:00Z')});records=[transfer(2530077679,'369-11408',{created:'2026-12-01 00:00:00'})];const s=await activate();
 await s.cycle();assert.equal((await ledger())[0].decision,'baseline_ignored');
 const result=await s.reconcileOpenWiseOrdersWithoutReceipt([{orderId:'369-11408',transferId:2530077679}]);
 assert.deepEqual(result,[{orderId:'369-11408',transferId:2530077679,decision:'applied',reason:'user_authorized_current_open_silent',amountCents:7800}]);
 assert.equal((await state()).status,'bezahlt');assert.equal(sends.length,0);assert.deepEqual(await tasks(),[{task:'financial_status_bezahlt',state:'pending'}]);
 assert.equal((await ledger())[0].decision,'applied');assert.equal((await ledger())[0].review_reason,'user_authorized_current_open_silent');assert.equal((await state('369-11410')).status,'offen');assert.equal((await state('369-11407')).status,'versendet');
 const again=await s.reconcileOpenWiseOrdersWithoutReceipt([{orderId:'369-11408',transferId:2530077679}]);assert.equal(again[0].reason,'already_applied');assert.deepEqual(await tasks(),[{task:'financial_status_bezahlt',state:'pending'}]);
});

test('explicit catchup rejects wrong reference/amount and concurrent duplicate IDs remain idempotent',async()=>{
 await order();await order('369-11409');const s=await activate();
 records=[transfer(300,'369-11409',{targetValue:79,sourceValue:79})];const bad=await s.reconcileOpenWiseOrdersWithoutReceipt([{orderId:'369-11408',transferId:300}]);assert.equal(bad[0].reason,'reference_mismatch');assert.equal((await state()).status,'offen');
 records=[transfer(301,'369-11408')];const concurrent=await Promise.allSettled([s.reconcileOpenWiseOrdersWithoutReceipt([{orderId:'369-11408',transferId:301}]),s.reconcileOpenWiseOrdersWithoutReceipt([{orderId:'369-11408',transferId:301}])]);
 assert.equal(concurrent.filter(r=>r.status==='fulfilled').length,1);assert.equal(concurrent.filter(r=>r.status==='rejected' && (r.reason as Error).message==='wise_busy').length,1);assert.equal((await pool.query("SELECT count(*)::int n FROM wise_payment_ledger WHERE transfer_id=301 AND decision='applied'")).rows[0].n,1);assert.equal((await pool.query("SELECT count(*)::int n FROM priority_order_tasks WHERE task='payment_receipt'")).rows[0].n,0);assert.equal((await state()).status,'bezahlt');
});

test('future automatic Wise payment still queues its normal receipt after explicit catchup',async()=>{
 await order();const s=await activate();records=[transfer(400,'369-11408',{created:'2026-11-01 00:00:00'})];await s.reconcileOpenWiseOrdersWithoutReceipt([{orderId:'369-11408',transferId:400}]);
 await order('369-11409');records=[transfer(401,'369-11409',{created:'2026-12-02 02:01:00'})];await s.cycle();assert.equal((await state('369-11409')).status,'bezahlt');assert.equal(sends.length,1);assert.equal((await pool.query("SELECT count(*)::int n FROM priority_order_tasks WHERE task='payment_receipt'")).rows[0].n,1);
});

test('explicit catchup rejects changed baseline evidence, alias collision and applied cross-order reuse',async()=>{
 await order();await order('369-11409');records=[transfer(500,'369-11408',{created:'2026-12-01 00:00:00'})];const s=await activate();await s.cycle();
 records=[transfer(500,'369-11409',{created:'2026-12-01 00:00:00'})];assert.equal((await s.reconcileOpenWiseOrdersWithoutReceipt([{orderId:'369-11409',transferId:500}]))[0].reason,'catchup_transfer_evidence_changed');assert.equal((await state('369-11409')).status,'offen');
 await order('369-11411',{externalOrderReference:'369-11408'});records=[transfer(501)];assert.equal((await s.reconcileOpenWiseOrdersWithoutReceipt([{orderId:'369-11408',transferId:501}]))[0].reason,'ambiguous_order_reference');
 await pool.query("UPDATE orders SET external_order_reference=NULL WHERE order_id='369-11411'");records=[transfer(502)];await s.reconcileOpenWiseOrdersWithoutReceipt([{orderId:'369-11408',transferId:502}]);
 assert.equal((await s.reconcileOpenWiseOrdersWithoutReceipt([{orderId:'369-11409',transferId:502}]))[0].reason,'reference_mismatch');assert.equal((await state('369-11409')).status,'offen');assert.equal(sends.length,0);assert.equal((await pool.query("SELECT count(*)::int n FROM priority_order_tasks WHERE task='payment_receipt'")).rows[0].n,0);
});

test('VZ reference parser accepts only the optional ASCII-case-insensitive separated prefix and existing Unicode names',()=>{
 const accepted=['VZ 369-11410','vz 369-11410','Vz: 369-11410','vZ:  369 11410',
  ' VZ: 369-11410 Élodie Müller-Sørensen ',"vz 369-11410 D’Arcy O'Neill",'VZ 369-11410 李 小龍',
  'VZ 369-11410 Jose\u0301 A\u0308nne','VZ 369-11410 '.padEnd(256,'A')];
 for(const reference of accepted)assert.equal(normalizeWiseOrderReference(reference),'369-11410',JSON.stringify(reference));
 const rejected=['VZ369-11410','VZ:369-11410','VZ123','VZ 123','VZ VZ 369-11410','Order VZ 369-11410',
  'VZ 369-11410 369-11411','VZ: 369-11410 Oliver 369-11411','VZ 369-11410 2','vz 369-11410 Oliver2',
  'VZ 369-11410 Oliver 2','VZ\t369-11410','VZ:\u00a0369-11410','VZ 369-11410\n',
  'VZ 369-11410 Oli\u200bver','VZ 369-11410\u0000','VZ 369-11410 '.padEnd(257,'A')];
 for(const reference of rejected)assert.equal(normalizeWiseOrderReference(reference),null,JSON.stringify(reference));
});
test('live-analog VZ 369-11410 invalid-reference review pays exact EUR 78 once without name identity and preserves original evidence',async()=>{
 await order('369-11410',{firstName:'Synthetic',lastName:'Customer'});const s=await activate();
 const t=transfer(2532627559,'VZ 369-11410'),seeded=await seedReview(t),snapshot=originalLedgerSnapshot(seeded);records=[t];
 assert.equal((await state('369-11410')).status,'offen');
 assert.equal((await s.status()).referencePolicy,'single_order_number_with_optional_vz_and_name');
 await s.cycle();const row=(await ledger())[0],paid=await state('369-11410');
 assert.equal(row.decision,'applied');assert.equal(row.review_reason,null);assert.equal(row.order_id,'369-11410');
 assert.equal(row.amount_cents,'7800');assert.equal(row.matched_order_total_cents,'7800');assert.equal(paid.status,'bezahlt');
 assert.equal(paid.paid_at.toISOString(),'2026-12-02T02:02:00.000Z');
 assert.equal(row.confirmed_observed_at.getTime(),paid.paid_at.getTime());
 assert.deepEqual(originalLedgerSnapshot(row),snapshot);assert.deepEqual(row.evidence,t);
 assert.equal(row.evidence_sha256,createHash('sha256').update(JSON.stringify(t)).digest('hex'));
 assert.equal(sends.length,1);assert.equal(sends[0].orderId,'369-11410');assert.equal(sends[0].amountCents,7800);
 assert.equal(sends[0].customerFirstName,'Synthetic');
 assert.deepEqual(await tasks(),[{task:'financial_status_bezahlt',state:'done'},{task:'payment_receipt',state:'done'}]);
 await s.cycle();await service().cycle();assert.equal(sends.length,1);assert.equal((await ledger()).length,1);
 assert.equal((await state('369-11410')).paid_at.getTime(),paid.paid_at.getTime());
 assert.deepEqual(originalLedgerSnapshot((await ledger())[0]),snapshot);assert.equal(network,0);
});
test('future VZ plus Unicode reference name routes by order number rather than customer identity and receipts once',async()=>{
 await order('369-11410',{firstName:'Synthetic',lastName:'Customer'});
 await order('369-11411',{firstName:'Élodie',lastName:'Müller'});const s=await activate();
 records=[transfer(700,'vz: 369-11410 Élodie Müller')];await s.cycle();const paid=await state('369-11410');
 assert.equal(paid.status,'bezahlt');assert.equal((await state('369-11411')).status,'offen');
 const row=(await ledger())[0];assert.equal(row.decision,'applied');assert.equal(row.order_id,'369-11410');
 assert.equal(row.evidence.details.reference,records[0].details.reference);
 assert.equal(sends.length,1);assert.equal(sends[0].orderId,'369-11410');assert.equal(sends[0].customerFirstName,'Synthetic');
 assert.equal(sends[0].amountCents,7800);
 assert.deepEqual(await tasks(),[{task:'financial_status_bezahlt',state:'done'},{task:'payment_receipt',state:'done'}]);
 await s.cycle();await service().cycle();assert.equal(sends.length,1);assert.equal((await ledger()).length,1);
 assert.equal((await state('369-11410')).paid_at.getTime(),paid.paid_at.getTime());assert.equal(network,0);
});
test('VZ completed baseline and newly discovered preactivation payments stay excluded even with seeded invalid-reference reviews',async()=>{
 const ids=['369-11410','369-11411','369-11412','369-11413'];for(const id of ids)await order(id);
 const historical=ids.map((id,i)=>transfer(710+i,`VZ: ${id} Reference Name`,{created:'2026-12-01 00:00:00'}));
 records=historical.slice(0,2);const s=await activate(),cutoff=(await s.status()).activatedAt;
 const baseline=(await pool.query('SELECT * FROM wise_transfer_baseline ORDER BY transfer_id')).rows;
 const seeded=[await seedReview(historical[1]),await seedReview(historical[3])];records=historical;
 await s.cycle();await service().cycle();const rows=await ledger();assert.equal(rows.length,4);
 for(const row of rows){
  assert.equal(row.decision,Number(row.transfer_id)<712?'baseline_ignored':'review');
  assert.equal(row.review_reason,Number(row.transfer_id)<712?'completed_or_terminal_at_activation':'new_id_older_than_activation_manual_review');
 }
 for(const original of seeded)assert.deepEqual(originalLedgerSnapshot(rows.find((row:any)=>row.transfer_id===original.transfer_id)),originalLedgerSnapshot(original));
 for(const id of ids)assert.equal((await state(id)).status,'offen');
 assert.equal((await s.status()).activatedAt,cutoff);
 assert.deepEqual((await pool.query('SELECT * FROM wise_transfer_baseline ORDER BY transfer_id')).rows,baseline);
 assert.equal(sends.length,0);assert.deepEqual(await tasks(),[]);assert.equal(network,0);
});
test('VZ keeps exact amount and ambiguity guards and never reopens non-reference sticky reviews',async()=>{
 await order('369-11410');await order('369-11411');await order('369-11412',{externalOrderReference:'369-11411'});
 const s=await activate();records=[transfer(730,'VZ 369-11410 Reference Name',{targetValue:79,sourceValue:79}),transfer(731,'vz: 369-11411 Reference Name')];
 const reasons=['exact_amount_mismatch','ambiguous_order_reference','unproven_own_balance','pending_transfer_evidence_changed',
  'baseline_pending_evidence_changed','reference_review_evidence_changed','new_id_older_than_activation_manual_review',
  'order_not_found','order_not_open_or_payment_marker','currency_or_fx','unsupported_transfer_type'];
 const seeded:any[]=[];
 for(let i=0;i<reasons.length;i++){
  const id=`369-${11600+i}`;await order(id);const t=transfer(740+i,`VZ: ${id} Reference Name`);records.push(t);
  seeded.push(await seedReview(t,reasons[i]));
 }
 await s.cycle();await service().cycle();const rows=await ledger();assert.equal(rows.length,reasons.length+2);
 assert.equal(rows[0].decision,'review');assert.equal(rows[0].review_reason,'exact_amount_mismatch');
 assert.equal(rows[1].decision,'review');assert.equal(rows[1].review_reason,'ambiguous_order_reference');
 for(const original of seeded)assert.deepEqual(rows.find((row:any)=>row.transfer_id===original.transfer_id),original);
 for(const id of ['369-11410','369-11411','369-11412',...reasons.map((_,i)=>`369-${11600+i}`)])assert.equal((await state(id)).status,'offen');
 assert.equal(sends.length,0);assert.deepEqual(await tasks(),[]);assert.equal(network,0);
});

// Explicit current-review workflow: every fixture stays in the private runner cluster.
async function manualFixture(reference='unclear reference', extra:any={}) {
 await order(); const s=await activate(); const t=transfer(810,reference,extra);records=[t];await s.cycle();return s;
}
async function decide(s:any,action:'confirm'|'reject'|'reassign'='confirm',orderId:string|undefined='369-11408',key=randomUUID(),actor='admin') {
 const preview=await s.reviewPreview({transferId:810,...(action==='reject'?{}:{orderId})});
 const input={transferId:810,action,...(action==='reject'?{}:{orderId}),expectedFingerprint:preview.fingerprint,idempotencyKey:key,reason:'Synthetic explicit review'};
 return {result:await s.reviewDecide(input,actor),input,preview};
}
test('manual review list is bounded, separates resolved and excludes completed/unknown preactivation history',async()=>{
 await order();records=[transfer(800,'unclear',{created:'2026-12-01 00:00:00'})];const s=await activate();
 records.push(transfer(801,'unclear',{created:'2026-12-01 00:01:00'}),transfer(810,'unclear'));await s.cycle();
 const list=await s.reviewList({limit:1});assert.equal(list.total,1);assert.equal(list.items[0].transferId,810);assert.equal(list.items[0].resolution,null);
 assert.deepEqual((await s.reviewList({offset:1})).items,[]);assert.equal((await s.reviewList({resolved:true})).total,0);
 await assert.rejects(s.reviewPreview({transferId:800}),/WISE_REVIEW_NOT_FOUND/);await assert.rejects(s.reviewPreview({transferId:801}),/WISE_REVIEW_NOT_FOUND/);
 await assert.rejects(s.reviewList({limit:101}),/WISE_REVIEW_INPUT_INVALID/);assert.equal(sends.length,0);
});
test('manual candidates require exact normalized reference, never select equal-amount/name-only orders; explicit exact ID resolves collision',async()=>{
 await order();await order('369-11409',{externalOrderReference:'369-11408'});const s=await activate();records=[transfer(810)];await s.cycle();
 const ambiguous=await s.reviewPreview({transferId:810});assert.equal(ambiguous.candidates.length,2);assert.equal(ambiguous.selectedOrder,null);assert.equal(ambiguous.canConfirm,false);
 const explicit=await s.reviewPreview({transferId:810,orderId:'369-11409'});assert.equal(explicit.selectedOrder!.orderId,'369-11409');assert.equal(explicit.canConfirm,true);
 records.push(transfer(811,'Synthetic Owner'));await s.cycle();const noGuess=await s.reviewPreview({transferId:811});assert.deepEqual(noGuess.candidates,[]);assert.equal(noGuess.selectedOrder,null);
 await decide(s,'reassign','369-11409');assert.equal((await state('369-11409')).status,'bezahlt');assert.equal((await state()).status,'offen');assert.equal(network,0);
});
test('manual confirmation commits immutable evidence, canonical payment and receipt once; periodic worker can drain tasks',async()=>{
 const s=await manualFixture(),before=(await ledger())[0];const {result,input}=await decide(s);
 assert.equal(result.replayed,false);assert.equal((await state()).status,'bezahlt');assert.equal(sends.length,0);
 assert.deepEqual(await tasks(),[{task:'financial_status_bezahlt',state:'pending'},{task:'payment_receipt',state:'pending'}]);
 assert.deepEqual(originalLedgerSnapshot((await ledger())[0]),originalLedgerSnapshot(before));
 const replay=await s.reviewDecide(input,'admin');assert.equal(replay.replayed,true);assert.equal(replay.decidedAt,result.decidedAt);
 await s.cycle();await service().cycle();assert.equal(sends.length,1);assert.equal((await s.reviewList()).total,0);assert.equal((await s.reviewList({resolved:true})).items[0].resolution!.action,'confirm');
 const audit=(await pool.query('SELECT * FROM wise_payment_review_resolutions')).rows[0];assert.deepEqual(audit.original_evidence,before.evidence);assert.equal(audit.previous_reason,'invalid_full_reference');assert.equal(audit.actor_username,'admin');
 await assert.rejects(pool.query("UPDATE wise_payment_review_resolutions SET reason='changed'"),/WISE_REVIEW_AUDIT_IMMUTABLE/);
 await assert.rejects(pool.query('DELETE FROM wise_payment_review_resolutions'),/WISE_REVIEW_AUDIT_IMMUTABLE/);
 assert.equal((await pool.query('SELECT stock FROM articles WHERE id=9001')).rows[0].stock,9);assert.equal(network,0);
});
test('immediate dispatch drains only the committed review and does not need another Wise connection', async () => {
 const s = await manualFixture();
 await order('369-11409');
 records.push(transfer(811, 'another unclear reference'));
 await s.cycle();
 const preview = await s.reviewPreview({ transferId: 811, orderId: '369-11409' });
 await s.reviewDecide({
  transferId: 811, action: 'confirm', orderId: '369-11409', expectedFingerprint: preview.fingerprint,
  idempotencyKey: randomUUID(), reason: 'Synthetic second review',
 }, 'admin');
 const { result, input } = await decide(s);
 assert.ok(result.orderId);
 sourceFailure = true;
 await s.dispatchReviewTasks(result.orderId);
 assert.equal(sends.length, 1);
 assert.deepEqual((await pool.query(
  'SELECT task,state FROM priority_order_tasks WHERE order_id=$1 ORDER BY task', [result.orderId],
 )).rows, [
  { task: 'financial_status_bezahlt', state: 'done' },
  { task: 'payment_receipt', state: 'done' },
 ]);
 assert.equal((await pool.query(
  "SELECT count(*)::int AS pending FROM priority_order_tasks WHERE order_id='369-11409' AND state='pending'",
 )).rows[0].pending, 2);
 assert.equal((await s.reviewDecide(input, 'admin')).replayed, true);
 await s.dispatchReviewTasks(result.orderId);
 assert.equal(sends.length, 1);
});
test('manual explicit selection cannot bypass exact amount, even though the real order is shown',async()=>{
 const s=await manualFixture('unclear',{targetValue:79,sourceValue:79});const p=await s.reviewPreview({transferId:810,orderId:'369-11408'});
 assert.equal(p.selectedOrder!.orderId,'369-11408');assert.equal(p.canConfirm,false);assert.equal(p.blockingReason,'WISE_REVIEW_EXACT_AMOUNT_MISMATCH');
 await assert.rejects(decide(s),/WISE_REVIEW_EXACT_AMOUNT_MISMATCH/);assert.equal((await state()).status,'offen');assert.deepEqual(await tasks(),[]);
});
test('manual missing-reference override still enforces settled status, own EUR balance, source route and rate',async()=>{
 const s=await manualFixture('unclear',{status:'processing'});
 for(const extra of [{status:'processing'},{sourceAccount:123},{rate:1.1},{sourceCurrency:'USD'},{targetAccount:1}]){
  records=[transfer(810,'unclear',extra)];const p=await s.reviewPreview({transferId:810,orderId:'369-11408'});assert.equal(p.canConfirm,false);await assert.rejects(decide(s),/WISE_REVIEW_/);
 }
 records=[transfer(810,'unclear',{status:'processing'})];currentAccount={...own,ownedByCustomer:false};assert.equal((await s.reviewPreview({transferId:810,orderId:'369-11408'})).canConfirm,false);
 assert.equal((await state()).status,'offen');assert.deepEqual(await tasks(),[]);assert.equal(sends.length,0);
});
test('manual stale fingerprint rejects edited evidence; exact-actor/payload replay recovers committed results despite later changes or Wise outage',async()=>{
 const s=await manualFixture();const preview=await s.reviewPreview({transferId:810,orderId:'369-11408'});
 const input={transferId:810,action:'confirm' as const,orderId:'369-11408',expectedFingerprint:preview.fingerprint,idempotencyKey:randomUUID(),reason:'Synthetic'};
 await pool.query("UPDATE orders SET email='edited@example.test' WHERE order_id='369-11408'");await assert.rejects(s.reviewDecide(input,'admin'),/WISE_REVIEW_STALE_FINGERPRINT/);
 const p2=await s.reviewPreview({transferId:810,orderId:'369-11408'});records=[transfer(810,'changed reference')];await assert.rejects(s.reviewDecide({...input,expectedFingerprint:p2.fingerprint},'admin'),/WISE_REVIEW_STALE_FINGERPRINT/);
 records=[transfer(810,'unclear reference')];const {input:accepted}=await decide(s);await assert.rejects(s.reviewDecide(accepted,'other-admin'),/WISE_REVIEW_IDEMPOTENCY_CONFLICT/);
 await assert.rejects(s.reviewDecide({...accepted,reason:'Changed'},'admin'),/WISE_REVIEW_IDEMPOTENCY_CONFLICT/);
 records=[transfer(810,'unclear reference',{status:'bounced_back'})];await s.cycle();
 await pool.query("UPDATE orders SET shipped_at=$1 WHERE order_id='369-11408'",[new Date(clock)]);
 const recovered=await s.reviewDecide(accepted,'admin');assert.equal(recovered.replayed,true);assert.equal(recovered.orderId,'369-11408');
 const unavailable=createWisePaymentService({getPool:async()=>pool,source:{...source,async transfer(){throw Error('Synthetic Wise outage');},async account(){throw Error('Synthetic Wise outage');}},now:()=>new Date(clock)});
 assert.deepEqual(await unavailable.reviewDecide(accepted,'admin'),recovered);assert.equal(sends.length,1);
 assert.deepEqual(await tasks(),[{task:'financial_status_bezahlt',state:'done'},{task:'payment_receipt',state:'done'}]);
 assert.equal((await pool.query('SELECT count(*)::int n FROM wise_payment_review_resolutions')).rows[0].n,1);
});
test('manual rejection is audited, financially zero, sticky against parser upgrades and old silent catchup',async()=>{
 await order();const s=await activate();const t=transfer(810,'VZ 369-11408');records=[t];await seedReview(t);
 const before=await state();const {input,result}=await decide(s,'reject',undefined);assert.equal(result.orderId,null);
 await s.cycle();await service().cycle();assert.equal((await ledger())[0].review_reason,'manual_review_rejected');assert.equal((await ledger())[0].decision,'review');
 assert.equal((await s.reviewDecide(input,'admin')).replayed,true);assert.equal((await s.reviewList()).total,0);assert.equal((await s.reviewList({resolved:true})).total,1);
 assert.equal((await s.reconcileOpenWiseOrdersWithoutReceipt([{transferId:810,orderId:'369-11408'}]))[0].reason,'manual_review_already_resolved');
 assert.deepEqual(await state(),before);assert.deepEqual(await tasks(),[]);assert.equal(sends.length,0);assert.equal((await s.status()).reviewCount,0);
 assert.equal((await pool.query('SELECT count(*)::int n FROM stock_history')).rows[0].n,0);
});
test('manual concurrent decisions book once; another transfer cannot fully pay that order again',async()=>{
 const s=await manualFixture();const p=await s.reviewPreview({transferId:810,orderId:'369-11408'});
 const input={transferId:810,action:'confirm' as const,orderId:'369-11408',expectedFingerprint:p.fingerprint,idempotencyKey:randomUUID(),reason:'Synthetic'};
 const results=await Promise.allSettled([s.reviewDecide(input,'admin'),s.reviewDecide(input,'admin')]);assert.equal(results.filter(r=>r.status==='fulfilled' && !r.value.replayed).length,1);assert.ok(results.every(r=>r.status==='fulfilled' || r.reason.message==='wise_busy'));
 assert.equal((await s.reviewDecide(input,'admin')).replayed,true);assert.equal((await pool.query('SELECT count(*)::int n FROM wise_payment_review_resolutions')).rows[0].n,1);
 records.push(transfer(811,'unclear'));await s.cycle();const second=await s.reviewPreview({transferId:811,orderId:'369-11408'});assert.equal(second.canConfirm,false);assert.equal(second.blockingReason,'WISE_REVIEW_ORDER_ALREADY_HAS_PAYMENT');assert.equal(sends.length,1);
});
test('manual applied status regression is listed read-only and cannot be rejected/reassigned into another payment',async()=>{
 await order();const s=await activate();records=[transfer(810)];await s.cycle();records=[transfer(810,'369-11408',{status:'bounced_back'})];await s.cycle();
 const list=await s.reviewList();assert.equal(list.total,1);assert.equal(list.items[0].decision,'applied');const p=await s.reviewPreview({transferId:810});assert.equal(p.canConfirm,false);assert.equal(p.blockingReason,'WISE_REVIEW_APPLIED_READ_ONLY');
 await assert.rejects(decide(s,'reject',undefined),/WISE_REVIEW_APPLIED_READ_ONLY/);assert.equal((await state()).status,'bezahlt');assert.equal(sends.length,1);
});
test('manual audit insertion failure rolls back payment, ledger and both tasks atomically',async()=>{
 const s=await manualFixture();await pool.query(`CREATE OR REPLACE FUNCTION wise_review_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'SYNTHETIC_REVIEW_AUDIT_FAILURE'; END $$; CREATE TRIGGER wise_review_test_fail BEFORE INSERT ON wise_payment_review_resolutions FOR EACH ROW EXECUTE FUNCTION wise_review_fail()`);
 try {await assert.rejects(decide(s),/SYNTHETIC_REVIEW_AUDIT_FAILURE/);assert.equal((await state()).status,'offen');assert.equal((await ledger())[0].decision,'review');assert.deepEqual(await tasks(),[]);assert.equal(sends.length,0);}
 finally {await pool.query('DROP TRIGGER wise_review_test_fail ON wise_payment_review_resolutions');}
});

test('manual review authorization keeps the existing admin/exact granted-account principal, never all product managers',async()=>{
 await assertWiseSetupPrincipal({id:1,username:'admin',role:'admin'});
 for(const principal of [{id:3,username:'product_manager',role:'product_manager'},{id:2,username:'product_manager',role:'packing'},{id:2,username:'other',role:'product_manager'}])await assert.rejects(assertWiseSetupPrincipal(principal),e=>(e as any).code==='FORBIDDEN');
 assert.equal(network,0);assert.deepEqual(await tasks(),[]);
});

const reviewCaller=(user:any={id:1,username:'admin',role:'admin'})=>wisePaymentAdminRouter.createCaller({req:{headers:{}},res:{},user} as any);
async function reviewReadSnapshot() {
 const result:any={};
 for(const table of ['orders','wise_payment_ledger','wise_payment_control','wise_transfer_baseline','wise_payment_review_resolutions','priority_order_tasks','stock_history','articles','partner_transactions','kwk_ledger','customer_communications']) {
  result[table]=(await pool.query(`SELECT row_to_json(t) AS row FROM ${table} t ORDER BY row_to_json(t)::text`)).rows;
 }
 return result;
}
test('review orders default includes reference-free and other-amount open orders, ranks cents then exact reference then newest, and never selects/pays',async()=>{
 const s=await manualFixture();
 await order('369-11409',{total:'79',orderDate:new Date('2026-12-04T00:00:00Z')});
 await order('369-11410',{orderDate:new Date('2026-12-03T00:00:00Z')});
 await order('369-11411',{total:'77',orderDate:new Date('2026-12-03T00:00:00Z')});
 for(const [i,extra] of [{status:'bezahlt',paidAt:clock},{status:'versendet',shippedAt:clock},{status:'storniert',cancelledAt:clock},{paidAt:clock},{shippedAt:clock},{deliveredAt:clock},{cancelledAt:clock},{bunqPaymentId:'synthetic'},{bunqMatchedAt:clock}].entries())await order(`369-${12000+i}`,extra);
 const before=await reviewReadSnapshot(),result=await s.reviewOrders({transferId:810});
 assert.equal(result.total,4);assert.equal(result.offset,0);assert.equal(result.limit,20);
 assert.deepEqual(result.orders.map(o=>o.orderId),['369-11410','369-11408','369-11409','369-11411']);
 assert.equal(result.orders[2].totalCents,7900);assert.equal(result.orders[0].externalOrderReference,null);assert.equal(result.orders[0].orderDate,'2026-12-03T00:00:00.000Z');
 assert.deepEqual(Object.keys(result.orders[0]).sort(),['orderId','firstName','lastName','email','totalCents','status','paidAt','externalOrderReference','orderDate'].sort());
 assert.deepEqual(await s.reviewOrders({transferId:810,query:'   '}),result);
 const p=await s.reviewPreview({transferId:810});assert.equal(p.selectedOrder,null);assert.equal(p.canConfirm,false);assert.equal(p.blockingReason,'WISE_REVIEW_ORDER_SELECTION_REQUIRED');
 assert.deepEqual(await reviewReadSnapshot(),before);
 const exact=transfer(811,'369-11408 Reference Name');records.push(exact);await seedReview(exact,'ambiguous_order_reference');
 await order('369-11412',{externalOrderReference:'369-11408',orderDate:new Date('2026-12-01T00:00:00Z')});
 await order('369-11413',{total:'79',externalOrderReference:'369-11408',orderDate:new Date('2026-12-05T00:00:00Z')});
 assert.deepEqual((await s.reviewOrders({transferId:811})).orders.map(o=>o.orderId),['369-11408','369-11412','369-11410','369-11413','369-11409','369-11411']);
 const ambiguous=await s.reviewPreview({transferId:811});assert.equal(ambiguous.selectedOrder,null);assert.equal(ambiguous.canConfirm,false);
 // The earlier reads changed no rows, and later fixture additions remain unpaid.
 for(const [table,rows] of Object.entries(before))if(table!=='orders'&&table!=='wise_payment_ledger')assert.deepEqual((await reviewReadSnapshot())[table],rows,table);
 assert.ok((await pool.query('SELECT status,paid_at FROM orders WHERE order_id LIKE $1',['369-114%'])).rows.every((o:any)=>o.status==='offen'&&o.paid_at===null));
 assert.deepEqual(await tasks(),[]);assert.equal(sends.length,0);assert.equal(network,0);
});
test('review orders parameterized literal search supports full/numeric/partial IDs, external reference, multiple name words and email',async()=>{
 const s=await manualFixture();
 await order('369-21408',{firstName:'Anne Marie',lastName:'van der Berg',email:'anne.marie@example.test',externalOrderReference:'EXT%_!\\21408'});
 await order('369-11409',{firstName:'Oliver',lastName:'Gade',email:'oliver@example.test',externalOrderReference:'PET-ABC-42'});
 const before=await reviewReadSnapshot();
 for(const query of ['369-21408','21408','  21408  ','369-214','Anne','Berg','Anne Marie van der Berg','  anne   berg marie  ','anne.marie@example.test','EXT%_!\\21408']) {
  assert.deepEqual((await s.reviewOrders({transferId:810,query})).orders.map(o=>o.orderId),['369-21408'],query);
 }
 for(const query of ['Oliver Gade','gade oliver','PET-ABC','PET-ABC-42','OLIVER@EXAMPLE.TEST'])assert.deepEqual((await s.reviewOrders({transferId:810,query})).orders.map(o=>o.orderId),['369-11409'],query);
 assert.deepEqual((await s.reviewOrders({transferId:810,query:'1408'})).orders.map(o=>o.orderId),['369-21408','369-11408']);
 for(const query of ['%','_','!','\\'])assert.deepEqual((await s.reviewOrders({transferId:810,query})).orders.map(o=>o.orderId),['369-21408'],query);
 for(const query of ["' OR true --",'Anne Gade','not-a-customer','%_%'])assert.equal((await s.reviewOrders({transferId:810,query})).total,0,query);
 assert.deepEqual(await reviewReadSnapshot(),before);assert.deepEqual(await tasks(),[]);assert.equal(sends.length,0);assert.equal(network,0);
});
test('review orders ranks an exact external transfer reference without turning it into an automatic selection',async()=>{
 const s=await manualFixture('PET-ABC-42');
 await order('PET-internal-42',{externalOrderReference:'PET-ABC-42',orderDate:new Date('2026-12-01T00:00:00Z')});
 await order('369-11409',{orderDate:new Date('2026-12-03T00:00:00Z')});
 const before=await reviewReadSnapshot();assert.equal((await s.reviewOrders({transferId:810})).orders[0].orderId,'PET-internal-42');
 const preview=await s.reviewPreview({transferId:810});assert.equal(preview.selectedOrder,null);assert.equal(preview.canConfirm,false);
 assert.deepEqual(await reviewReadSnapshot(),before);assert.deepEqual(await tasks(),[]);assert.equal(sends.length,0);assert.equal(network,0);
});
test('review orders search includes mismatched and non-open diagnosis without weakening preview/decide guards',async()=>{
 const s=await manualFixture();await order('369-11409',{total:'78.01'});
 const cases=[{status:'bezahlt',paidAt:clock},{status:'versendet',shippedAt:clock},{status:'storniert',cancelledAt:clock},{shippedAt:clock},{bunqPaymentId:'synthetic'}];
 for(const [i,extra] of cases.entries())await order(`369-${12100+i}`,extra);
 const before=await reviewReadSnapshot();
 for(const [id,reason] of [['369-11409','WISE_REVIEW_EXACT_AMOUNT_MISMATCH'],...cases.map((_,i)=>[`369-${12100+i}`,'WISE_REVIEW_ORDER_NOT_OPEN'])]) {
  const result=await s.reviewOrders({transferId:810,query:id});assert.equal(result.total,1);assert.equal(result.orders[0].orderId,id);
  const p=await s.reviewPreview({transferId:810,orderId:id});assert.equal(p.selectedOrder!.orderId,id);assert.equal(p.canConfirm,false);assert.equal(p.blockingReason,reason);
  await assert.rejects(s.reviewDecide({transferId:810,action:'confirm',orderId:id,expectedFingerprint:p.fingerprint,idempotencyKey:randomUUID(),reason:'Synthetic blocked diagnosis'},'admin'),new RegExp(reason));
 }
 assert.deepEqual(await reviewReadSnapshot(),before);assert.deepEqual(await tasks(),[]);assert.equal(sends.length,0);assert.equal(network,0);
});
test('review orders pagination is bounded and stable including search pages, empty offsets and invalid inputs',async()=>{
 const s=await manualFixture();
 for(let i=0;i<26;i++)await order(`369-${13000+i}`,{email:'paging@example.test',orderDate:new Date('2026-12-03T00:00:00Z')});
 const before=await reviewReadSnapshot(),first=await s.reviewOrders({transferId:810});assert.equal(first.total,27);assert.equal(first.orders.length,20);
 const second=await s.reviewOrders({transferId:810,offset:20});assert.equal(second.total,27);assert.equal(second.orders.length,7);
 const all=await s.reviewOrders({transferId:810,limit:50});assert.deepEqual([...first.orders,...second.orders],all.orders);
 const search=await s.reviewOrders({transferId:810,query:'paging@example.test',offset:3,limit:4});assert.equal(search.total,26);assert.equal(search.offset,3);assert.equal(search.limit,4);assert.deepEqual(search.orders,all.orders.slice(3,7));
 assert.deepEqual((await s.reviewOrders({transferId:810,offset:100000})).orders,[]);
 for(const input of [{limit:0},{limit:51},{limit:1.5},{offset:-1},{offset:100001},{offset:0.5},{transferId:0},{transferId:Number.MAX_SAFE_INTEGER+1},{query:'a'.repeat(101)},{query:'a\u0000b'},{query:12},{limit:null}])await assert.rejects(s.reviewOrders({transferId:810,...input} as any),/WISE_REVIEW_INPUT_INVALID/);
 assert.deepEqual(await reviewReadSnapshot(),before);assert.deepEqual(await tasks(),[]);assert.equal(network,0);
});
test('review orders never calls any source/network operation and remains available during Wise outage without any DB effects',async()=>{
 await manualFixture();let sourceCalls=0;
 const forbidden=async()=>{sourceCalls++;throw Error('SOURCE_MUST_NOT_BE_USED');};
 const s=createWisePaymentService({getPool:async()=>pool,source:{validate:forbidden,list:forbidden,transfer:forbidden,account:forbidden},now:()=>new Date(clock)});
 await s.install();const before=await reviewReadSnapshot();
 assert.equal((await s.reviewOrders({transferId:810})).orders[0].orderId,'369-11408');
 assert.equal((await s.reviewOrders({transferId:810,query:'Synthetic Owner'})).total,1);
 assert.equal(sourceCalls,0);assert.equal(network,0);assert.equal(sends.length,0);assert.deepEqual(await reviewReadSnapshot(),before);
});
test('review orders retains exact current scope: completed/unknown baseline unavailable, rejected/resolved diagnostic reads cannot authorize payment',async()=>{
 await order();records=[transfer(800,'unclear',{created:'2026-12-01 00:00:00'})];const s=await activate();
 records.push(transfer(801,'unclear',{created:'2026-12-01 00:01:00'}),transfer(810,'unclear'));await s.cycle();
 for(const transferId of [800,801,999])await assert.rejects(s.reviewOrders({transferId,query:'11408'}),/WISE_REVIEW_NOT_FOUND/);
 assert.equal((await s.reviewOrders({transferId:810})).total,1);
 await decide(s,'reject',undefined);const before=await reviewReadSnapshot();
 assert.equal((await s.reviewOrders({transferId:810,query:'11408'})).total,1);
 const rejected=await s.reviewPreview({transferId:810,orderId:'369-11408'});assert.equal(rejected.canConfirm,false);assert.equal(rejected.blockingReason,'WISE_REVIEW_ALREADY_RESOLVED');
 await assert.rejects(decide(s),/WISE_REVIEW_ALREADY_RESOLVED/);assert.deepEqual(await reviewReadSnapshot(),before);
 await assert.rejects(pool.query('UPDATE wise_payment_control SET baseline_complete=false'),/WISE_ACTIVATION_IMMUTABLE/);
 assert.equal((await state()).status,'offen');assert.deepEqual(await tasks(),[]);assert.equal(sends.length,0);assert.equal(network,0);
});
test('review orders incomplete/unactivated baseline fails closed without source I/O or effects',async()=>{
 const s=service();await order();await seedReview(transfer(810,'unclear'));
 const before=await reviewReadSnapshot();await assert.rejects(s.reviewOrders({transferId:810}),/WISE_REVIEW_NOT_FOUND/);
 assert.deepEqual(await reviewReadSnapshot(),before);assert.deepEqual(await tasks(),[]);assert.equal(sends.length,0);assert.equal(network,0);
});
test('review orders allows resolved/applied regression diagnosis only and cannot repay/reject the applied transfer',async()=>{
 const s=await manualFixture();await decide(s);
 const before=await reviewReadSnapshot();assert.equal((await s.reviewOrders({transferId:810})).total,0);
 const paid=await s.reviewOrders({transferId:810,query:'11408'});assert.equal(paid.total,1);assert.equal(paid.orders[0].status,'bezahlt');assert.ok(paid.orders[0].paidAt);
 assert.equal((await s.reviewPreview({transferId:810,orderId:'369-11408'})).blockingReason,'WISE_REVIEW_ALREADY_RESOLVED');assert.deepEqual(await reviewReadSnapshot(),before);
 records=[transfer(810,'unclear reference',{status:'bounced_back'})];await s.cycle();
 assert.equal((await s.reviewOrders({transferId:810,query:'11408'})).orders[0].status,'bezahlt');
 await assert.rejects(decide(s,'reject',undefined),/WISE_REVIEW_ALREADY_RESOLVED/);assert.equal(sends.length,1);assert.equal(network,0);
});
test('review orders applied regression remains diagnostic read-only with no manual resolution or second payment',async()=>{
 await order();await order('369-11409');const s=await activate();records=[transfer(810)];await s.cycle();
 records=[transfer(810,'369-11408',{status:'bounced_back'})];await s.cycle();const before=await reviewReadSnapshot();
 assert.equal((await s.reviewOrders({transferId:810})).orders[0].orderId,'369-11409');
 assert.equal((await s.reviewOrders({transferId:810,query:'11408'})).orders[0].status,'bezahlt');
 assert.equal((await s.reviewPreview({transferId:810,orderId:'369-11409'})).blockingReason,'WISE_REVIEW_APPLIED_READ_ONLY');
 await assert.rejects(decide(s,'reassign','369-11409'),/WISE_REVIEW_APPLIED_READ_ONLY/);
 assert.deepEqual(await reviewReadSnapshot(),before);assert.equal(sends.length,1);assert.equal(network,0);
});
test('manual explicit preview resolves trimmed/numeric canonical IDs and exact unique external reference, never fuzzy or ambiguous aliases',async()=>{
 const s=await manualFixture();await order('PET-internal-42',{externalOrderReference:'PET-ABC-42'});
 await order('369-11409',{externalOrderReference:'DUPLICATE'});await order('369-11410',{externalOrderReference:'DUPLICATE'});
 await order('369-11411',{externalOrderReference:'369-11408'});
 const before=await reviewReadSnapshot(),canonical=await s.reviewPreview({transferId:810,orderId:'369-11408'});
 for(const orderId of [' 369-11408 ','11408',' 11408 ']) {
  const p=await s.reviewPreview({transferId:810,orderId});assert.equal(p.selectedOrder!.orderId,'369-11408');assert.equal(p.canConfirm,true);assert.equal(p.fingerprint,canonical.fingerprint);
 }
 const alias=await s.reviewPreview({transferId:810,orderId:' PET-ABC-42 '});assert.equal(alias.selectedOrder!.orderId,'PET-internal-42');assert.equal(alias.canConfirm,true);
 const duplicate=await s.reviewPreview({transferId:810,orderId:'DUPLICATE'});assert.equal(duplicate.selectedOrder,null);assert.equal(duplicate.canConfirm,false);assert.equal(duplicate.blockingReason,'WISE_REVIEW_ORDER_REFERENCE_AMBIGUOUS');
 for(const orderId of ['1408','PET-ABC','Synthetic Owner'])assert.equal((await s.reviewPreview({transferId:810,orderId})).blockingReason,'WISE_REVIEW_ORDER_NOT_FOUND');
 for(const orderId of ['   ','a'.repeat(33)])await assert.rejects(s.reviewPreview({transferId:810,orderId}),/WISE_REVIEW_INPUT_INVALID/);
 assert.deepEqual(await reviewReadSnapshot(),before);assert.deepEqual(await tasks(),[]);assert.equal(network,0);
 const result=await s.reviewDecide({transferId:810,action:'reassign',orderId:alias.selectedOrder!.orderId,expectedFingerprint:alias.fingerprint,idempotencyKey:randomUUID(),reason:'Synthetic canonical selection'},'admin');
 assert.equal(result.orderId,'PET-internal-42');assert.equal((await state('PET-internal-42')).status,'bezahlt');assert.equal((await state()).status,'offen');assert.equal(sends.length,0);
});
test('review orders actual authenticated endpoint applies strict schema, same principal and bounded DB-only summary',async()=>{
 const s=await manualFixture();await order('369-11409',{total:'79'});
 const admin=reviewCaller();assert.equal((await admin.reviewOrders({transferId:810})).total,2);
 const before=await reviewReadSnapshot();assert.deepEqual(await admin.reviewOrders({transferId:810,query:'11409',offset:0,limit:1}),await s.reviewOrders({transferId:810,query:'11409',offset:0,limit:1}));
 const proc=(wisePaymentAdminRouter as any)._def.procedures.reviewOrders;assert.equal(proc._def.type,'query');
 for(const input of [{transferId:810,unexpected:true},{transferId:810,query:'a'.repeat(101)},{transferId:810,query:'\u0000'},{transferId:810,offset:100001},{transferId:810,offset:-1},{transferId:810,limit:51},{transferId:810,limit:0},{transferId:810,limit:1.5},{transferId:'810'},{transferId:0},{transferId:Number.MAX_SAFE_INTEGER+1}])await assert.rejects(admin.reviewOrders(input as any),(e:any)=>e.code==='BAD_REQUEST');
 await assert.rejects(reviewCaller(null).reviewOrders({transferId:810}),(e:any)=>e.code==='UNAUTHORIZED');
 for(const user of [{id:3,username:'product_manager',role:'product_manager'},{id:2,username:'product_manager',role:'packing'},{id:2,username:'other',role:'product_manager'},{id:4,username:'user',role:'user'}])await assert.rejects(reviewCaller(user).reviewOrders({transferId:810}),(e:any)=>e.code==='FORBIDDEN');
 await assert.rejects(admin.reviewOrders({transferId:999}),(e:any)=>e.code==='PRECONDITION_FAILED'&&e.message==='WISE_REVIEW_NOT_FOUND');
 assert.deepEqual(await reviewReadSnapshot(),before);assert.equal(sends.length,0);assert.equal(network,0);
});
test('review orders endpoint honors the exact live grant including revocation and DB username/role binding, no role-wide access',async()=>{
 await manualFixture();await pool.query("ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'product_manager'");
 await pool.query("INSERT INTO users(id,username,password_hash,role) VALUES(2,'product_manager','synthetic-unused','product_manager') ON CONFLICT(id) DO UPDATE SET username=EXCLUDED.username,role=EXCLUDED.role");
 await ensureWiseConfigSchema();await pool.query('UPDATE wise_setup_account_grants SET revoked_at=NULL WHERE user_id=2');
 const user={id:2,username:'product_manager',role:'product_manager'},caller=reviewCaller(user),before=await reviewReadSnapshot();
 assert.equal((await caller.reviewOrders({transferId:810})).total,1);assert.deepEqual(await reviewReadSnapshot(),before);
 await pool.query('UPDATE wise_setup_account_grants SET revoked_at=now() WHERE user_id=2');await assert.rejects(caller.reviewOrders({transferId:810}),(e:any)=>e.code==='FORBIDDEN');
 await pool.query('UPDATE wise_setup_account_grants SET revoked_at=NULL WHERE user_id=2');await pool.query("UPDATE users SET username='renamed-synthetic' WHERE id=2");
 await assert.rejects(caller.reviewOrders({transferId:810}),(e:any)=>e.code==='FORBIDDEN');
 await pool.query("UPDATE users SET username='product_manager',role='user' WHERE id=2");await assert.rejects(caller.reviewOrders({transferId:810}),(e:any)=>e.code==='FORBIDDEN');
 assert.equal((await state()).status,'offen');assert.deepEqual(await tasks(),[]);assert.equal(sends.length,0);assert.equal(network,0);
});


test('review order discovery succeeds while preview holds the real reconciliation writer key during Wise I/O',async()=>{
 await manualFixture();await order('369-11409',{total:'79'});
 const {Pool}=await import('pg');
 const readPool=new Pool({...pool.options,max:1,application_name:'synthetic-wise-review-read'});
 let entered!:()=>void,releaseSource!:()=>void;
 const sourceEntered=new Promise<void>(resolve=>{entered=resolve;});
 const gate=new Promise<void>(resolve=>{releaseSource=resolve;});
 const slowSource:WisePaymentSource={...source,async transfer(id){entered();await gate;return source.transfer(id);}};
 const s=createWisePaymentService({getPool:async()=>pool,getReadPool:async()=>readPool,source:slowSource,now:()=>new Date(clock)});
 await s.install();const before=await reviewReadSnapshot();
 const pendingPreview=s.reviewPreview({transferId:810,orderId:'369-11408'});
 let timer:ReturnType<typeof setTimeout>|undefined;
 try {
  await sourceEntered;
  // Source gate remains closed: preview still owns the writer advisory key.
  const choices=await Promise.race([s.reviewOrders({transferId:810}),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('ORDER_READ_BLOCKED_BY_WRITER')),1500);})]);
  assert.deepEqual(choices.orders.map(o=>o.orderId),['369-11408','369-11409']);
  assert.equal((await s.reviewOrders({transferId:810,query:'11409'})).orders[0].orderId,'369-11409');
  assert.deepEqual(await reviewReadSnapshot(),before);assert.deepEqual(await tasks(),[]);assert.equal(sends.length,0);assert.equal(network,0);
 } finally {clearTimeout(timer);releaseSource();await readPool.end();}
 const preview=await pendingPreview;assert.equal(preview.canConfirm,true);assert.equal(preview.selectedOrder!.orderId,'369-11408');
 assert.deepEqual(await reviewReadSnapshot(),before);
});

test('review order reads use a bounded read-only snapshot and reset local settings before releasing the connection',async()=>{
 await manualFixture();let readPoolUsed=0;const observations:any[]=[];
 const {Pool}=await import('pg');
 const nativeReadPool=new Pool({...pool.options,max:1,statement_timeout:3000});
 const readPool={connect:async()=>{
  const client=await nativeReadPool.connect();
  return new Proxy(client,{get(target,key){
   if(key==='query')return async(...args:any[])=>{
    if(typeof args[0]==='string'&&args[0].startsWith('SELECT count(*)::int n FROM orders'))observations.push((await target.query("SELECT current_setting('transaction_read_only') AS readonly,current_setting('transaction_isolation') AS isolation,current_setting('statement_timeout') AS timeout,current_setting('idle_in_transaction_session_timeout') AS idle")).rows[0]);
    return Reflect.apply(target.query,target,args);
   };
   if(key==='release')return target.release.bind(target);
   return Reflect.get(target,key);
  }});
 }} as any;
 const s=createWisePaymentService({getPool:async()=>pool,getReadPool:async()=>{readPoolUsed++;return readPool;},source,now:()=>new Date(clock)});
 try {
  await s.install();const before=await reviewReadSnapshot();assert.equal((await s.reviewOrders({transferId:810})).total,1);
  assert.equal(readPoolUsed,1);assert.deepEqual(observations,[{readonly:'on',isolation:'repeatable read',timeout:'2s',idle:'4s'}]);
  const settings=(await nativeReadPool.query("SELECT current_setting('transaction_read_only') AS readonly,current_setting('statement_timeout') AS timeout,current_setting('idle_in_transaction_session_timeout') AS idle")).rows[0];
  assert.deepEqual(settings,{readonly:'off',timeout:'3s',idle:'0'});
  await assert.rejects(s.reviewOrders({transferId:999}),/WISE_REVIEW_NOT_FOUND/);
  assert.equal((await s.reviewOrders({transferId:810})).total,1);
  assert.deepEqual(await reviewReadSnapshot(),before);assert.equal(network,0);
 } finally {await nativeReadPool.end();}
});

// Manual-paid correction: never a payment authorization or communication event.
async function reopen(id='369-11408',actor='synthetic-admin') {
 return db.transaction((tx:any)=>transitionOrderStatusInTransaction(tx,{orderId:id,status:'offen',actor}));
}
async function reopenAudits(id='369-11408') {return (await pool.query("SELECT * FROM priority_order_actions WHERE order_id=$1 AND action LIKE 'reopen:%' ORDER BY created_at,action",[id])).rows;}
test('manual paid -> normal open clears assertion and audits old time once; old unseen transfers review, explicit assign alone authorizes receipt',async()=>{
 await order();const before=await state(),s=await activate();
 const paidAt=new Date('2026-12-02T02:01:20Z');await db.transaction((tx:any)=>transitionOrderStatusInTransaction(tx,{orderId:'369-11408',status:'bezahlt',observedPaidAt:paidAt}));
 await runOrderStatusFinancialTask(db,'369-11408','bezahlt');
 await reopen();await reopen();const opened=await state(),audit=await reopenAudits();
 assert.equal(opened.status,'offen');assert.equal(opened.paid_at,null);assert.equal(audit.length,1);assert.equal(audit[0].actor,'synthetic-admin');assert.equal(JSON.parse(audit[0].reason).oldPaidAt,paidAt.toISOString());
 for(const key of ['total','subtotal','shipping','discount','packed_at','shipped_at','delivered_at','cancelled_at'])assert.deepEqual(opened[key],before[key]);
 records=[transfer(810)];await s.cycle();await s.cycle();const row=(await ledger())[0];
 assert.equal(row.decision,'review');assert.equal(row.review_reason,'manual_paid_reopened');assert.equal(sends.length,0);assert.equal((await state()).paid_at,null);
 assert.ok((await s.reviewOrders({transferId:810})).orders.some(o=>o.orderId==='369-11408'));
 const preview=await s.reviewPreview({transferId:810});assert.equal(preview.canConfirm,true);assert.equal(preview.selectedOrder!.orderId,'369-11408');assert.equal(sends.length,0);
 assert.equal((await s.reconcileOpenWiseOrdersWithoutReceipt([{orderId:'369-11408',transferId:810}]))[0].reason,'manual_paid_reopened');assert.equal((await state()).paid_at,null);assert.equal(sends.length,0);
 await decide(s);assert.equal(sends.length,0);assert.equal((await state()).status,'bezahlt');await s.cycle();await s.cycle();assert.equal(sends.length,1);assert.equal(network,0);
});
test('already_paid observed then reopened atomically becomes sticky review retaining all original evidence, activation and resolutions',async()=>{
 await order();const s=await activate();records=[transfer(810)];await db.transaction((tx:any)=>transitionOrderStatusInTransaction(tx,{orderId:'369-11408',status:'bezahlt'}));await s.cycle();
 const old=(await ledger())[0],cutoff=(await s.status()).activatedAt;assert.equal(old.decision,'already_paid');
 await reopen();const changed=(await ledger())[0];
 assert.deepEqual({...changed,decision:old.decision,review_reason:old.review_reason},old);
 assert.equal(changed.decision,'review');assert.equal(changed.review_reason,'manual_paid_reopened');
 assert.equal((await s.reviewList()).total,1);await s.cycle();await service().cycle();assert.deepEqual((await ledger())[0],changed);
 assert.equal((await s.status()).activatedAt,cutoff);assert.equal((await pool.query('SELECT count(*)::int n FROM wise_payment_review_resolutions')).rows[0].n,0);
 assert.equal(sends.length,0);assert.equal((await state()).paid_at,null);assert.ok((await tasks()).every((t:any)=>t.task!=='payment_receipt'));assert.equal(network,0);
});
test('pending and unseen old pending become sticky review, completion never auto pays; truly new post-reopen incoming retains automation',async()=>{
 await order();const s=await activate();records=[transfer(820,'369-11408',{status:'processing'})];await s.cycle();assert.equal((await ledger())[0].decision,'pending');
 await db.transaction((tx:any)=>transitionOrderStatusInTransaction(tx,{orderId:'369-11408',status:'bezahlt'}));await reopen();assert.equal((await ledger())[0].decision,'review');
 records.push(transfer(821,'369-11408',{status:'processing'}));await s.cycle();assert.ok((await ledger()).every((r:any)=>r.decision==='review'&&r.review_reason==='manual_paid_reopened'));
 records=records.map(r=>({...r,status:'outgoing_payment_sent'}));await s.cycle();assert.equal((await state()).paid_at,null);assert.equal(sends.length,0);
 // Synthetic clock advances past the real PostgreSQL correction timestamp.
 const created=new Date(Date.now()+5000);clock=new Date(created.getTime()+5000);
 records=[transfer(822,'369-11408',{created:created.toISOString().replace('T',' ').replace(/\.\d{3}Z$/,'')})];await s.cycle();
 assert.equal((await ledger()).find((r:any)=>Number(r.transfer_id)===822).decision,'applied');assert.equal(sends.length,1);assert.equal(network,0);
});
test('true applied Wise, bank, fulfilment and receipt evidence deny false-open without erasing any historical rows',async()=>{
 await order();const s=await activate();records=[transfer()];await s.cycle();const before=await state(),history=await ledger();
 await assert.rejects(reopen(),/WISE_APPLIED_PAYMENT_REVIEW_REQUIRED/);assert.deepEqual(await state(),before);assert.deepEqual(await ledger(),history);assert.equal((await reopenAudits()).length,0);
 for(const [id,extra,reason] of [
  ['369-12000',{status:'bezahlt',paidAt:clock,bunqPaymentId:'synthetic-bank'},'BANK_PAYMENT'],
  ['369-12001',{status:'bezahlt',paidAt:clock,packedAt:clock},'FULFILMENT'],
  ['369-12002',{status:'versendet',paidAt:clock,shippedAt:clock,trackingNumber:'SYNTHETIC'},'FULFILMENT'],
 ] as [string,any,string][]){await order(id,extra);const original=await state(id);await assert.rejects(reopen(id),new RegExp(reason));assert.deepEqual(await state(id),original);}
 await order('369-12003',{status:'bezahlt',paidAt:clock});await pool.query("INSERT INTO priority_order_tasks(order_id,task,state) VALUES('369-12003','payment_receipt','unknown')");
 await assert.rejects(reopen('369-12003'),/PAYMENT_HISTORY/);assert.equal(sends.length,1);assert.equal(network,0);
});
test('already open stray paidAt repair works without old audit; second real reopen keeps separate audit and cutoff',async()=>{
 const paid=new Date('2026-12-02T02:01:20Z');await order('369-11408',{status:'offen',paidAt:paid});await reopen();assert.equal((await state()).paid_at,null);
 await db.transaction((tx:any)=>transitionOrderStatusInTransaction(tx,{orderId:'369-11408',status:'bezahlt',observedPaidAt:new Date('2026-12-03T02:01:20Z')}));await reopen();await reopen();
 const audits=await reopenAudits();assert.equal(audits.length,2);assert.notEqual(audits[0].action,audits[1].action);assert.deepEqual(audits.map((r:any)=>JSON.parse(r.reason).oldPaidAt),[paid.toISOString(),'2026-12-03T02:01:20.000Z']);assert.equal(sends.length,0);
});
test('reopen waits on the exact Wise writer session key BEFORE canonical order lock; worker observes repaired state, no deadlock',async()=>{
 await order('369-11408',{status:'bezahlt',paidAt:clock});const client=await pool.connect();
 await client.query("SELECT pg_advisory_lock(hashtextextended('369:wise-payment-reconciliation:v1',0))");
 let settled=false;const correction=reopen().then(()=>{settled=true;});
 try {await new Promise(r=>setTimeout(r,80));assert.equal(settled,false);await client.query('BEGIN');await client.query("SELECT * FROM orders WHERE order_id='369-11408' FOR UPDATE NOWAIT");await client.query('COMMIT');}
 finally{await client.query("SELECT pg_advisory_unlock(hashtextextended('369:wise-payment-reconciliation:v1',0))");client.release();}
 await correction;assert.equal((await state()).paid_at,null);assert.equal((await reopenAudits()).length,1);assert.equal(sends.length,0);
});
test('reopen audit failure rolls back marker, Wise review and pending tasks in the same transaction',async()=>{
 await order('369-11408',{status:'bezahlt',paidAt:clock});const s=await activate();records=[transfer()];await s.cycle();const before=await state(),old=await ledger(),oldTasks=await tasks();
 await pool.query(`CREATE OR REPLACE FUNCTION reopen_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'REOPEN_AUDIT_FAIL'; END $$; CREATE TRIGGER reopen_audit_fail BEFORE INSERT ON priority_order_actions FOR EACH ROW EXECUTE FUNCTION reopen_fail()`);
 try {await assert.rejects(reopen(),/REOPEN_AUDIT_FAIL|Failed query/);assert.deepEqual(await state(),before);assert.deepEqual(await ledger(),old);assert.deepEqual(await tasks(),oldTasks);}
 finally{await pool.query('DROP TRIGGER reopen_audit_fail ON priority_order_actions');}
 assert.equal(sends.length,0);
});

test('real reopen preview exposes paid/pending observations, finance/receipt states, guards and hashes without any mutation/API/install',async()=>{
 await order('369-11408',{status:'bezahlt',paidAt:clock});const s=await activate();records=[transfer(850),transfer(851,'VZ 369 11408',{status:'processing'})];await s.cycle();
 const original=await ledger(),originalTasks=await tasks(),originalOrder=await state();
 const p=await withReadOnlyDatabase(async()=>manualPaidReopenPreview(await getDb(),'369-11408'));
 assert.equal(p.canReopen,true);assert.equal(p.wiseLedger.length,2);assert.equal(p.counts.wiseLedger,2);assert.equal(p.wiseLedger[0].decision,'already_paid');assert.equal(p.wiseLedger[1].decision,'pending');assert.equal(p.wiseLedger[0].evidence_sha256,original[0].evidence_sha256);
 assert.deepEqual(await ledger(),original);assert.deepEqual(await tasks(),originalTasks);assert.deepEqual(await state(),originalOrder);assert.equal(sends.length,0);assert.equal(network,0);
 await reopen();const after=await withReadOnlyDatabase(async()=>manualPaidReopenPreview(await getDb(),'369-11408'));assert.equal(after.alreadyOpenUnpaid,true);assert.equal(after.audits.length,1);assert.equal(after.wiseLedger.length,2);
});
test('latest distinct reopen cutoff catches transfer between two manual corrections, not just before first correction',async()=>{
 await order('369-11408',{status:'bezahlt',paidAt:clock});const s=await activate();await reopen();
 await db.transaction((tx:any)=>transitionOrderStatusInTransaction(tx,{orderId:'369-11408',status:'bezahlt'}));await reopen();const audits=await reopenAudits();
 const base=new Date('2026-12-02T02:00:00Z');await pool.query('UPDATE priority_order_actions SET created_at=$1 WHERE order_id=$2 AND action=$3',[new Date(base.getTime()+30_000),'369-11408',audits[0].action]);await pool.query('UPDATE priority_order_actions SET created_at=$1 WHERE order_id=$2 AND action=$3',[new Date(base.getTime()+90_000),'369-11408',audits[1].action]);
 records=[transfer(860,'369-11408',{created:'2026-12-02 02:01:00'})];await s.cycle();assert.equal((await ledger())[0].review_reason,'manual_paid_reopened');assert.equal((await state()).paid_at,null);assert.equal(sends.length,0);
});

async function activityFixture() {
 await order();
 const credit={id:990,cents:7800,created:'2026-12-02T02:01:00.000Z',payer:'Synthetic Owner'};
 const alerts:string[]=[];
 let calls=0;
 const provider:WisePaymentSource={...source,activities:async()=>[credit],transfer:async()=>{calls++;throw Error('wise_auth_denied')}};
 const s=await activate(createWisePaymentService({source:provider,getPool:async()=>pool,now:()=>new Date(clock),
   sendReceipt:async r=>{sends.push(r);return {sent:true,resendEmailId:'synthetic'};},
   activityAlert:async key=>{alerts.push(key)}}));
 await pool.query("DELETE FROM wise_activity_checks");
 await pool.query("UPDATE wise_activity_monitor SET started_at='2026-12-02T02:00:00Z', failure_since=NULL,last_alert_at=NULL");
 return {s,credit,provider,alerts,calls:()=>calls};
}
test('activity only: denied detail is visible once, cannot pay by name/amount and can be acknowledged',async()=>{
 const {s,calls,alerts}=await activityFixture();
 await s.cycle();await s.cycle();
 assert.equal(calls(),1);assert.deepEqual(alerts,['review-990']);
 assert.equal((await s.reviewList()).total,1);
 const p=await s.reviewPreview({transferId:990,orderId:'369-11408'});
 assert.equal(p.canConfirm,false);assert.equal(p.review.amountCents,7800);
 const request={transferId:990,expectedFingerprint:p.fingerprint,idempotencyKey:randomUUID(),reason:'verified externally'};
 await assert.rejects(s.reviewDecide({...request,action:'confirm',orderId:'369-11408'},'operator'),/WISE_REVIEW_SOURCE/);
 const plain=await s.reviewPreview({transferId:990});
 await s.reviewDecide({...request,action:'reject',expectedFingerprint:plain.fingerprint},'operator');
 records=[transfer(990)];await s.cycle();
 assert.equal((await s.reviewList()).total,0);assert.equal((await state()).status,'offen');assert.equal(sends.length,0);
});
test('activity missing from list + exact independently verified detail goes through normal payment once',async()=>{
 const {s,provider,alerts}=await activityFixture();
 provider.transfer=async id=>transfer(id);
 await s.cycle();await s.cycle();records=[transfer(990)];await s.cycle();
 const [row]=await ledger();assert.equal(row.decision,'applied');assert.equal(row.evidence.initialWiseActivity.id,990);
 assert.equal((await state()).status,'bezahlt');assert.equal(sends.length,1);assert.equal(alerts.length,0);
});
test('activity recovered in regular feed upgrades after denial, never double books a manual paid order',async()=>{
 const {s}=await activityFixture();await s.cycle();
 await db.transaction((tx:any)=>transitionOrderStatusInTransaction(tx,{orderId:'369-11408',status:'bezahlt'}));
 records=[transfer(990)];await s.cycle();await s.cycle();
 assert.equal((await ledger())[0].decision,'already_paid');assert.equal(sends.length,0);
});
test('activity amount conflict cannot pay from a mismatched detail or later list',async()=>{
 const {s,credit,provider}=await activityFixture();credit.cents=7700;provider.transfer=async id=>transfer(id);
 await assert.rejects(s.cycle(),/wise_activity_detail_failed/);
 records=[transfer(990)];await s.cycle();
 assert.equal((await ledger())[0].decision,'review');assert.equal((await state()).status,'offen');assert.equal(sends.length,0);
});
test('activity outage preserves native payments and receipts, alerts once after five minutes, then recovers',async()=>{
 const {s,provider,alerts}=await activityFixture();records=[transfer(990)];
 provider.activities=async()=>{throw Error('wise_activity_incomplete')};
 await assert.rejects(s.cycle(),/wise_activity_incomplete/);assert.equal(alerts.length,0);
 clock=new Date(+clock+360000);
 await assert.rejects(s.cycle());await assert.rejects(s.cycle());assert.equal(alerts.length,1);
 provider.activities=async()=>[];await s.cycle();assert.equal((await s.status()).lastError,null);
 assert.equal((await ledger())[0].decision,'applied');assert.equal((await state()).status,'bezahlt');assert.equal(sends.length,1);
});
test('already applied, shipped and baseline credits never create a second payment',async()=>{
 const {s,provider,credit,alerts}=await activityFixture();
 await pool.query("UPDATE orders SET status='versendet',paid_at=NOW(),shipped_at=NOW()");
 credit.created='2026-12-01T22:00:00Z';await s.cycle();assert.equal((await ledger()).length,0);
 credit.created='2026-12-02T02:01:00Z';provider.transfer=async id=>transfer(id);
 await s.cycle();await s.cycle();assert.equal((await ledger())[0].decision,'already_paid');
 assert.equal((await state()).status,'versendet');assert.equal(sends.length,0);assert.equal(alerts.length,0);
});
test('historical gaps are visible without a rollout notification or payment',async()=>{
 const {s,alerts}=await activityFixture();
 await pool.query("UPDATE wise_activity_monitor SET started_at='2026-12-02T02:01:30Z'");
 await s.cycle();await s.cycle();
 assert.equal((await s.reviewList()).total,1);assert.equal(alerts.length,0);
 assert.equal((await state()).status,'offen');assert.equal(sends.length,0);
});
test('a malformed sibling cannot hide an independent credit and marks the scan incomplete',async()=>{
 const {s,provider,alerts}=await activityFixture();
 const {listActivityCredits}=await import('./wiseActivity.js');
 const good={type:'TRANSFER',status:'COMPLETED',primaryAmount:'<positive>+ 78 EUR</positive>',resource:{type:'TRANSFER',id:'990'},createdOn:'2026-12-02T02:01:00Z'};
 provider.activities=(start,end)=>listActivityCredits(async()=>({activities:[{...good,resource:null},good]}),start,end);
 await assert.rejects(s.cycle(),/wise_activity_format/);
 assert.equal((await s.reviewList()).total,1);assert.deepEqual(alerts,['review-990']);
 assert.equal((await state()).status,'offen');assert.equal(sends.length,0);
});

test('wise11516: activity evidence reports missing transfer details, not an invalid reference',async()=>{
 const {s}=await activityFixture();await s.cycle();
 const preview=await s.reviewPreview({transferId:990,orderId:'369-11408'});
 assert.equal(preview.canConfirm,false);assert.equal(preview.blockingReason,'WISE_REVIEW_SOURCE_ACTIVITY_DETAILS_MISSING');
 await assert.rejects(s.reviewDecide({transferId:990,orderId:'369-11408',action:'confirm',expectedFingerprint:preview.fingerprint,idempotencyKey:randomUUID(),reason:'Synthetic negative test'},'operator'),/WISE_REVIEW_SOURCE_ACTIVITY_DETAILS_MISSING/);
 assert.equal((await state()).status,'offen');assert.equal(sends.length,0);assert.deepEqual(await tasks(),[]);
});
test('wise11516: complete exact reference can be confirmed once without calling transport',async()=>{
 assert.equal(normalizeWiseOrderReference('369-11516'),'369-11516');
 await order('369-11516',{total:'50.77'});const s=await activate();const t=transfer(11516,'369-11516',{targetValue:50.77,sourceValue:50.77});records=[t];await seedReview(t,'no_match');
 const preview=await s.reviewPreview({transferId:11516,orderId:'369-11516'});assert.equal(preview.canConfirm,true);assert.equal(preview.blockingReason,null);
 const request={transferId:11516,orderId:'369-11516',action:'confirm' as const,expectedFingerprint:preview.fingerprint,idempotencyKey:randomUUID(),reason:'Synthetic full evidence'};
 assert.equal((await s.reviewDecide(request,'operator')).replayed,false);assert.equal((await s.reviewDecide(request,'operator')).replayed,true);
 assert.equal((await state('369-11516')).status,'bezahlt');assert.equal((await ledger())[0].decision,'applied');assert.equal(sends.length,0);assert.equal(network,0);
 assert.deepEqual(await tasks(),[{task:'financial_status_bezahlt',state:'pending'},{task:'payment_receipt',state:'pending'}]);
});
test('wise11516: dismissing an activity review for an already paid order changes no payment or mail tasks',async()=>{
 const {s}=await activityFixture();await s.cycle();await pool.query("UPDATE orders SET status='bezahlt',paid_at=$1 WHERE order_id='369-11408'",[clock]);
 const before=await state(),beforeTasks=await tasks(),beforeLedger=(await ledger())[0];
 const selected=await s.reviewPreview({transferId:990,orderId:'369-11408'});assert.equal(selected.canConfirm,false);
 const preview=await s.reviewPreview({transferId:990});const request={transferId:990,action:'reject' as const,expectedFingerprint:preview.fingerprint,idempotencyKey:randomUUID(),reason:'Synthetic: already manually paid, dismiss duplicate review only'};
 await s.reviewDecide(request,'operator');assert.equal((await s.reviewDecide(request,'operator')).replayed,true);
 assert.deepEqual(await state(),before);assert.deepEqual(await tasks(),beforeTasks);assert.equal(sends.length,0);assert.equal(network,0);
 assert.equal((await ledger())[0].decision,'review');assert.deepEqual(originalLedgerSnapshot((await ledger())[0]),originalLedgerSnapshot(beforeLedger));assert.equal((await s.reviewList()).total,0);assert.equal((await s.reviewList({resolved:true})).total,1);
});
