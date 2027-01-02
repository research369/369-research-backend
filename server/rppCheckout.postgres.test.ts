import test from 'node:test';
import {readRppOrderSource} from './rppOrderSource.js';
import {readRppOrderEvents} from './rppReferralService.js';
import assert from 'node:assert/strict';
import net from 'node:net';
import {isolatedOperationsDatabase} from './operationsTestDatabase.js';
import {getPool,closeDb,withReadOnlyDatabase} from './db.js';
import {orderRouter} from './orderRouter.js';
import {ensureRppReferralSchema} from './rppReferralSchema.js';
import {ensurePriorityOrderIntegritySchema} from './priorityOrderIntegrity.js';
import {ensureAddressValidationSchema} from './addressValidationSchema.js';
import {ensureCustomerIntegritySchema} from './customerIntegritySchema.js';
import {defaultGlobalAutomaticDiscountConfig} from './globalAutomaticDiscountConfig.js';
import {calculateCommissionBase} from './partnerCreditService.js';

const enabled=process.env.OPS_ISOLATED_REHEARSAL==='true';
test('real checkout automatically binds the customer, stacks promo, preserves repeat attribution and replays once',{skip:!enabled},async()=>{
 assert.equal(process.env.DATABASE_URL,isolatedOperationsDatabase());
 const pool=await getPool();assert(pool);
 const originalFetch=globalThis.fetch, originalConnect=net.Socket.prototype.connect;
 // A real database handler, but no external provider or production network.
 globalThis.fetch=async()=>{throw Error('External requests forbidden in isolated RPP checkout');};
 net.Socket.prototype.connect=function(this:net.Socket,...args:any[]){
  const a=args[0], options=Array.isArray(a)?a[0]:a;
  const host=typeof options==='object'?options.host:args[1];
  const port=typeof options==='object'?options.port:options;
  if(!['127.0.0.1','localhost'].includes(host)||Number(port)!==55446)throw Error('Only isolated PostgreSQL is allowed');
  return originalConnect.apply(this,args as any);
 } as any;
 try {
  await pool.query("CREATE SEQUENCE test_rpp_customer_seq START 1210; CREATE FUNCTION next_customer_number() RETURNS text LANGUAGE sql AS $$ SELECT nextval('test_rpp_customer_seq')::text $$; CREATE SEQUENCE test_rpp_order_seq; CREATE FUNCTION next_order_id() RETURNS text LANGUAGE sql AS $$ SELECT 'TEST-RPP-'||nextval('test_rpp_order_seq')::text $$;");
  await ensureRppReferralSchema();await ensurePriorityOrderIntegritySchema();await ensureAddressValidationSchema();await ensureCustomerIntegritySchema();
  await pool.query("INSERT INTO shop_settings(key,value) VALUES('address_validation_enabled','false'),('global_automatic_discount',$1) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[JSON.stringify({...defaultGlobalAutomaticDiscountConfig,enabled:false})]);
  await pool.query("INSERT INTO articles(sku,name,stock,shop_product_id,shop_visible,selling_price,category,is_active) VALUES('RPP-STACK-SYNTHETIC-10mg','Synthetic Research Product (10 mg)',100,'rpp-stack-synthetic',1,300,'Peptide',1)");
  await pool.query("INSERT INTO promo_codes(code,discount_type,percentage,fixed_amount,is_active,current_uses,max_uses,min_order) VALUES('SYNTH15','percent',15,0,1,0,0,0),('SYNTH-EXPIRED','percent',15,0,1,0,0,0)");
  await pool.query("UPDATE promo_codes SET valid_until=NOW()-interval '2 days' WHERE code='SYNTH-EXPIRED'");
  const partner='11111111-1111-4111-8111-111111111111',other='22222222-2222-4222-8222-222222222222';
  const code='RPP-AAAA-BBBB-CCCC-DDDD',otherCode='RPP-BBBB-BBBB-CCCC-DDDD';
  await pool.query("INSERT INTO rpp_partner_codes(partner_contact_id,code,route_key) VALUES($1,$2,'369-research'),($3,$4,'369-research')",[partner,code,other,otherCode]);
  const make=(key:string)=>({checkoutIdempotencyKey:key.repeat(64),orderSource:'shop' as const,storeKey:'369research' as const,
   customer:{firstName:'Synthetic',lastName:'Research',email:'rpp-checkout@example.invalid',phone:'+491234567898',street:'Teststrasse',houseNumber:'1',zip:'10115',city:'Berlin',country:'DE'},
   items:[{shopProductId:'rpp-stack-synthetic',name:'Synthetic Research Product',type:'peptide',dosage:'10 mg',variant:'10 mg',quantity:1,price:1}],
   subtotal:1,discount:999,discountCode:'SYNTH15',rppReferralCode:code,shipping:0,shippingCountry:'de',total:1,paymentMethod:'SEPA' as const,date:'2026-12-15'});
  const ctx={req:{headers:{}},res:{},user:null} as any;
  const caller=orderRouter.createCaller(ctx),preview=orderRouter.createCaller({...ctx,operationsPreview:{}});
  const beforePreview=(await pool.query('SELECT (SELECT count(*) FROM orders)::text orders,(SELECT count(*) FROM customers)::text customers,(SELECT count(*) FROM stock_history)::text stock')).rows[0];
  const publicQuote=await caller.rppCheckoutPreview(make('a'));
  assert.equal(publicQuote.totalCents,23750);assert.equal(publicQuote.discountCents,7050);assert.equal(publicQuote.rppWelcomeApplied,true);
  assert.equal(JSON.stringify(publicQuote).includes('rpp-checkout@example.invalid'),false);assert.equal(JSON.stringify(publicQuote).includes(partner),false);
  assert.deepEqual((await pool.query('SELECT (SELECT count(*) FROM orders)::text orders,(SELECT count(*) FROM customers)::text customers,(SELECT count(*) FROM stock_history)::text stock')).rows[0],beforePreview);
  const quoted:any=await withReadOnlyDatabase(()=>preview.create(make('a')));
  assert.equal(quoted.operationsPreview.discount,70.5);assert.equal(quoted.operationsPreview.total,237.5);
  assert.deepEqual(quoted.operationsPreview.discountBreakdown.filter((x:any)=>['promotion_code','rpp_referral'].includes(x.source)).map((x:any)=>[x.source,x.amount]),[['promotion_code',45],['rpp_referral',25.5]]);
  await assert.rejects(withReadOnlyDatabase(()=>preview.create({...make('a'),discountCode:'SYNTH-EXPIRED'})),/AKTIONSCODE_UNGUELTIG/);
  const first:any=await caller.create(make('a'));assert.equal(first.success,true);assert.equal(first.discount,70.5);assert.equal(first.total,237.5);
  const joined=(await pool.query('SELECT o.customer_id,o.discount,o.subtotal,rr.partner_contact_id::text partner,rr.first_order_id FROM orders o JOIN rpp_customer_referrals rr ON rr.customer_id=o.customer_id WHERE o.order_id=$1',[first.orderId])).rows[0];
  assert.equal(joined.partner,partner);assert.equal(joined.first_order_id,first.orderId);
  assert.equal(calculateCommissionBase({subtotal:Number(joined.subtotal),totalProductDiscount:Number(joined.discount),creditUsed:0}),229.5);
  const replay:any=await caller.create(make('a'));assert.equal(replay.orderId,first.orderId);
  assert.equal((await pool.query('SELECT count(*)::int n FROM orders')).rows[0].n,1);
  assert.equal((await pool.query('SELECT current_uses FROM promo_codes WHERE code=$1',['SYNTH15'])).rows[0].current_uses,1);
  // Even another recommendation cannot move the durable customer assignment.
  const second:any=await caller.create({...make('b'),rppReferralCode:otherCode});assert.equal(second.discount,45);assert.equal(second.total,263);
  const repeated=(await pool.query('SELECT o.customer_id,rr.partner_contact_id::text partner FROM orders o JOIN rpp_customer_referrals rr ON rr.customer_id=o.customer_id WHERE o.order_id=$1',[second.orderId])).rows[0];
  assert.equal(repeated.customer_id,joined.customer_id);assert.equal(repeated.partner,partner);
  const third:any=await caller.create({...make('c'),rppReferralCode:null,discountCode:null});assert.equal(third.discount,0);assert.equal(third.total,308);
  assert.equal((await pool.query('SELECT count(*)::int n FROM customers')).rows[0].n,1);
  assert.equal((await pool.query('SELECT count(*)::int n FROM rpp_customer_referrals')).rows[0].n,1);
  for(const id of [first.orderId,second.orderId,third.orderId]){
   await pool.query("UPDATE orders SET status='bezahlt',paid_at=NOW() WHERE order_id=$1",[id]);
   assert.equal((await pool.query('SELECT partner_contact_id::text partner FROM rpp_order_events WHERE order_id=$1 ORDER BY event_id DESC LIMIT 1',[id])).rows[0].partner,partner);
  }
  assert.equal((await pool.query("SELECT stock FROM articles WHERE sku='RPP-STACK-SYNTHETIC-10mg'")).rows[0].stock,97);
  // Compatibility: a fresh buyer using the old single-code input still gets 10%.
  const legacy:any=await withReadOnlyDatabase(()=>preview.create({...make('d'),customer:{...make('d').customer,email:'legacy-rpp@example.invalid',phone:'+491234567899'},rppReferralCode:null,discountCode:code}));
  assert.equal(legacy.operationsPreview.discount,30);assert.equal(legacy.operationsPreview.total,278);
  // Eligibility is read-only, scoped to submitted contacts, never a customer lookup response.
  const eligibilityInput={code,email:'fresh-eligibility@example.invalid',phone:'+491234567895'};
  const snapshot=async()=>(await pool.query('SELECT (SELECT count(*) FROM orders)::text orders,(SELECT count(*) FROM customers)::text customers,(SELECT count(*) FROM stock_history)::text movements,(SELECT count(*) FROM rpp_customer_referrals)::text referrals')).rows[0];
  const beforeEligibility=await snapshot();
  assert.deepEqual(await caller.rppEligibilityPreview(eligibilityInput),{status:'eligible'});
  assert.deepEqual(await caller.rppEligibilityPreview({...eligibilityInput,email:''}),{status:'incomplete'});
  assert.deepEqual(await caller.rppEligibilityPreview({...eligibilityInput,phone:''}),{status:'incomplete'});
  assert.deepEqual(await caller.rppEligibilityPreview({...eligibilityInput,email:'test@test.de'}),{status:'incomplete'});
  assert.deepEqual(await caller.rppEligibilityPreview({...eligibilityInput,email:make('a').customer.email,phone:make('a').customer.phone}),{status:'unavailable',referralStatus:'assigned'});
  assert.deepEqual(await snapshot(),beforeEligibility);
  // Synthetic ordinary prior buyer, with no RPP assignment at all.
  const priorCustomer={...make('f').customer,email:'prior-buyer@example.invalid',phone:'+491234567894'};
  const oldOrder:any=await caller.create({...make('f'),customer:priorCustomer,discountCode:null,rppReferralCode:null});
  const beforePriorCheck=await snapshot();
  assert.deepEqual(await caller.rppEligibilityPreview({...eligibilityInput,email:priorCustomer.email,phone:priorCustomer.phone}),{status:'unavailable',referralStatus:'existing'});
  assert.deepEqual(await caller.rppEligibilityPreview({...eligibilityInput,email:priorCustomer.email}),{status:'unavailable',referralStatus:'existing'});
  assert.deepEqual(await caller.rppEligibilityPreview({...eligibilityInput,email:priorCustomer.email,phone:make('a').customer.phone}),{status:'conflict'});
  const priorQuote=await caller.rppCheckoutPreview({...make('1'),customer:priorCustomer});
  assert.equal(priorQuote.rppWelcomeApplied,false);assert.equal(priorQuote.discountCents,4500);assert.equal(priorQuote.totalCents,26300);
  await assert.rejects(caller.rppCheckoutPreview({...make('1'),customer:{...eligibilityInput,firstName:'',lastName:'',email:'',street:'',houseNumber:'',zip:'',city:'',country:'DE'}}),e=>(e as any).code==='BAD_REQUEST'&&/RPP_KUNDENIDENTITAET_UNGEKLAERT/.test((e as Error).message));
  assert.deepEqual(await snapshot(),beforePriorCheck);
  // Existing buyers keep their referral in the real create entry point without a welcome discount.
  const referred:any=await caller.create({...make('1'),customer:priorCustomer});
  assert.equal(referred.discount,45);
  const referral=(await pool.query('SELECT rr.partner_contact_id::text partner,rr.first_order_id FROM rpp_customer_referrals rr JOIN orders o ON o.customer_id=rr.customer_id WHERE o.order_id=$1',[referred.orderId])).rows[0];
  assert.equal(referral.partner,partner);assert.equal(referral.first_order_id,referred.orderId);
  const repeatedExisting:any=await caller.create({...make('2'),customer:priorCustomer,rppReferralCode:otherCode});
  assert.equal(repeatedExisting.discount,45);
  assert.equal((await pool.query('SELECT rr.partner_contact_id::text partner FROM rpp_customer_referrals rr JOIN orders o ON o.customer_id=rr.customer_id WHERE o.order_id=$1',[repeatedExisting.orderId])).rows[0].partner,partner);
  assert.equal((await caller.create({...make('1'),customer:priorCustomer}) as any).orderId,referred.orderId);
  const source=async(orderId:string)=>readRppOrderSource(pool as any,{store_key:'369research',order_id:orderId} as any);
  assert.equal((await source(referred.orderId) as any).order.attribution.rppPartnerContactId,partner);
  assert.equal((await source(referred.orderId) as any).order.attribution.rppFirstOrder,true);
  assert.equal((await source(repeatedExisting.orderId) as any).order.attribution.rppFirstOrder,false);
  // Updating an older order after the new assignment must never retroactively attribute it.
  await pool.query("UPDATE orders SET status='bezahlt',paid_at=NOW() WHERE order_id=ANY($1)",[[oldOrder.orderId,referred.orderId,repeatedExisting.orderId]]);
  assert.equal((await source(oldOrder.orderId) as any).order.attribution.rppPartnerContactId,null);
  assert.equal((await source(referred.orderId) as any).order.shippedAt,null);
  const feed=await readRppOrderEvents(pool as any,{store_key:'369research',cursor:0,limit:100} as any);
  assert.equal(feed.events.some(e=>e.orderId===oldOrder.orderId),false);
  assert.equal(feed.events.some(e=>e.orderId===referred.orderId&&e.partnerContactId===partner),true);
  assert.equal(feed.events.some(e=>e.orderId===repeatedExisting.orderId&&e.partnerContactId===partner),true);
  assert.deepEqual(await caller.rppEligibilityPreview({...eligibilityInput,code:'RPP-ZZZZ-ZZZZ-ZZZZ-ZZZZ'}),{status:'unavailable'});

  await pool.query("INSERT INTO promo_codes(code,discount_type,percentage,fixed_amount,is_active,current_uses,max_uses,min_order,description) VALUES('NEWME27','percent',27,0,1,0,0,0,$1)",[JSON.stringify({leadCampaign:{id:'newyear-2027',stack:{promo:false,partner:false,kwk:false,automatic:false},usesPerCustomer:1,threshold:15000,basis:'before',regions:['de','eu','ch']}})]);
  assert.deepEqual(await caller.rppEligibilityPreview({...eligibilityInput,promotionCode:'NEWME27'}),{status:'excluded'});
  assert.deepEqual(await caller.rppEligibilityPreview({...eligibilityInput,promotionCode:'SYNTH15'}),{status:'eligible'});
  const exclusive={...defaultGlobalAutomaticDiscountConfig,enabled:true,percentage:10,exclusiveCampaign:true,startsAt:'2020-01-01T00:00:00.000Z',expiresAt:'2099-01-01T00:00:00.000Z'};
  await pool.query("UPDATE shop_settings SET value=$1 WHERE key='global_automatic_discount'",[JSON.stringify(exclusive)]);
  await assert.rejects(withReadOnlyDatabase(()=>preview.create({...make('e'),discountCode:null})),/exklusiv/);
 } finally {net.Socket.prototype.connect=originalConnect;globalThis.fetch=originalFetch;await closeDb();}
});
