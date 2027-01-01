import {ENV} from './env.js';
import {prepareDhlLabel} from './dhlLabelPreparation.js';
import {orders,customers} from '../drizzle/schema.js';
import {eq} from 'drizzle-orm';
import express from 'express';
import {createHmac} from 'node:crypto';
import {once} from 'node:events';
import {operationsRouter} from './operationsRouter.js';
import {orderHash} from './jarvyOrderContract.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {getPool,closeDb,getDb} from './db.js';
import {orderRouter} from './orderRouter.js';
import {initialiseLeadCampaigns} from './leadCampaignRuntime.js';
const enabled=process.env.LEAD_CHECKOUT_TEST==='true';
test('isolated real checkout: campaign pricing, live cold changes, one-use guard and legacy behavior',{skip:!enabled},async()=>{
 assert.equal(process.env.DATABASE_URL,'postgresql://lead_local@127.0.0.1:56574/postgres');
 const pool=await getPool();assert(pool);const originalFetch=globalThis.fetch;globalThis.fetch=async()=>{throw Error('Network forbidden in isolated campaign checkout test')};
 try{
  await pool.query(readFileSync(new URL('../drizzle/migrations/priority_0032_order_integrity.sql',import.meta.url),'utf8'));
  await pool.query("CREATE SEQUENCE test_customer_seq START 1210; CREATE FUNCTION next_customer_number() RETURNS text LANGUAGE sql AS $$ SELECT nextval('test_customer_seq')::text $$; CREATE SEQUENCE test_order_seq; CREATE FUNCTION next_order_id() RETURNS text LANGUAGE sql AS $$ SELECT 'TEST-' || nextval('test_order_seq')::text $$;");
  await pool.query("INSERT INTO shop_settings(key,value) VALUES('address_validation_enabled','false'),('global_automatic_discount','{\"enabled\":false}')");
  await pool.query("INSERT INTO articles(id,sku,name,stock,shop_product_id,selling_price,category,is_active,shop_visible) VALUES(23,'MOTS-C-10mg','MOTS-c (10mg)',50,'mots-c',200,'Peptide',1,1)");
  await pool.query("INSERT INTO articles(id,sku,name,stock,shop_product_id,selling_price,category,is_active,shop_visible) VALUES(24,'BPC157-FIXTURE','BPC-157 (5mg)',50,'bpc-157',50,'Peptide',1,1)");
  const service=await initialiseLeadCampaigns();assert(service);
  const c={id:'synthetic-campaign',name:'Synthetic campaign',code:'NEWME27',percent:27,start:new Date(Date.now()-86400000).toISOString(),end:new Date(Date.now()+86400000).toISOString(),dispatch:'07.01.2027',threshold:15000,basis:'before',regions:['de','eu','ch'],stack:{promo:false,partner:false,kwk:false,automatic:false},usesPerCustomer:1,consentVersion:'test-v1',consentText:'Synthetic consent',marketingText:'Synthetic voluntary marketing',groupUrl:null};
  const admin={id:'11111111-1111-4111-8111-111111111111',username:'synthetic',role:'admin' as const};await service.save(admin,c);await service.check(admin,c.id);const p=await service.prepare(admin,c.id,'publish');await service.execute(admin,{previewId:p.previewId,confirmation:p.confirmation});
  // Exercise the real signed HTTP OPS route, including the final catch-all.
  const app=express();app.use(express.json());app.use('/api/operations',operationsRouter);const http=app.listen(0,'127.0.0.1');await once(http,'listening');
  try {
   const path='/api/operations/campaign/current',body={};const encoded=Buffer.from(JSON.stringify({actor:admin,issuedAt:Date.now(),method:'POST',path,bodyHash:orderHash(body)})).toString('base64url');
   const auth='Bearer '+encoded+'.'+createHmac('sha256',process.env.OPS_CONSOLE_KEY!).update(encoded).digest('base64url');const url='http://127.0.0.1:'+(http.address() as any).port+path;
   assert.equal((await originalFetch(url,{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status,401);
   const response=await originalFetch(url,{method:'POST',headers:{'content-type':'application/json',authorization:auth},body:'{}'});assert.equal(response.status,200);assert.equal((await response.json()).campaigns[0].id,c.id);
  } finally {await new Promise<void>((resolve,reject)=>http.close(e=>e?reject(e):resolve()))}
  const caller=orderRouter.createCaller({req:{headers:{}},res:{setHeader(){}},user:null} as any);
  const input={orderSource:'shop' as const,storeKey:'369research' as const,customer:{firstName:'Synthetic',lastName:'Fixture',email:'fixture@example.invalid',phone:'+491234567891',street:'Teststrasse',houseNumber:'1',zip:'10115',city:'Berlin',country:'DE'},items:[{shopProductId:'mots-c',name:'MOTS-c',dosage:'10 mg',variant:'10 mg',quantity:1,price:200,type:'peptide'}],subtotal:200,discount:0,discountCode:'NEWME27',shippingCountry:'de',shipping:8,total:208,paymentMethod:'SEPA' as const,date:'2027-01-02',sendOrderConfirmation:false};
  const snapshot=async()=>(await pool.query('SELECT (SELECT count(*)::int FROM lead_campaign_order_notices) notices,(SELECT count(*)::int FROM customers) customers,(SELECT count(*)::int FROM orders) orders,(SELECT count(*)::int FROM stock_history) movements,(SELECT stock FROM articles WHERE id=23) stock')).rows[0];
  const before=await snapshot();const quote=await caller.rppCheckoutPreview(input);assert.equal(quote.subtotalCents,20000);assert.equal(quote.discountCents,5400);assert.equal(quote.shippingCents,0);assert.equal(quote.totalCents,14600);assert.equal(quote.dispatchNotice,'Versand erst ab 07.01.2027.');assert.deepEqual(await snapshot(),before);
  const cold=await caller.rppCheckoutPreview({...input,coldShippingRequested:true});assert.equal(cold.shippingCents,700);assert.equal(cold.totalCents,15300);assert.deepEqual(await snapshot(),before);
  await pool.query("INSERT INTO shop_settings(key,value) VALUES('lead_shipping_policy',$1)",[JSON.stringify({cold:1100,standard:{de:800,eu:1500,ch:1800}})]);
  const changed=await caller.rppCheckoutPreview({...input,coldShippingRequested:true});assert.equal(changed.shippingCents,1100);assert.equal(changed.totalCents,15700);
  const cheap={...input,items:[{shopProductId:'bpc-157',name:'BPC-157',dosage:'5 mg',variant:'5 mg',quantity:2,price:50,type:'peptide'}],subtotal:100,total:108};
  const below=await caller.rppCheckoutPreview(cheap);assert.equal(below.discountCents,2700);assert.equal(below.shippingCents,800);assert.equal(below.totalCents,8100);
  const boundary=await caller.rppCheckoutPreview({...cheap,items:[{...cheap.items[0],quantity:3}],subtotal:150,total:158});assert.equal(boundary.discountCents,4050);assert.equal(boundary.shippingCents,0);assert.equal(boundary.totalCents,10950);assert.deepEqual(await snapshot(),before);
  const pickupCustomer={...input.customer,email:'synthetic-pickup@example.invalid',phone:'+447700900123',deliveryType:'packstation' as const,street:'Packstation',houseNumber:'123',zip:'10115',city:'Berlin',country:'DE',dhlPostNumber:'12345678'};
  const pickupBase={...cheap,customer:pickupCustomer};
  const pickupBelow=await caller.rppCheckoutPreview(pickupBase);assert.equal(pickupBelow.discountCents,2700);assert.equal(pickupBelow.shippingCents,800);assert.equal(pickupBelow.totalCents,8100);assert.equal(pickupBelow.dispatchNotice,'Versand erst ab 07.01.2027.');
  const pickupBoundaryInput={...pickupBase,items:[{...cheap.items[0],quantity:3}],subtotal:150,total:158};
  const pickupBoundary=await caller.rppCheckoutPreview(pickupBoundaryInput);assert.equal(pickupBoundary.discountCents,4050);assert.equal(pickupBoundary.shippingCents,0);assert.equal(pickupBoundary.totalCents,10950);
  for(const patch of [{dhlPostNumber:''},{houseNumber:'123456'},{houseNumber:'000'},{country:'AT'}])await assert.rejects(caller.rppCheckoutPreview({...pickupBase,customer:{...pickupCustomer,...patch}}));
  await assert.rejects(caller.rppCheckoutPreview({...pickupBase,coldShippingRequested:true}),/Hausadresse/);
  await assert.rejects(caller.rppCheckoutPreview({...pickupBase,items:[{...cheap.items[0],isPlugPlay:true}]}),/Hausadresse/);
  assert.deepEqual(await snapshot(),before);
  // Only synthetic fixture orders: one of two concurrent new intents may consume a once-per-contact code.
  const attempts=await Promise.allSettled([caller.create({...input,checkoutIdempotencyKey:'a'.repeat(64)}),caller.create({...input,checkoutIdempotencyKey:'b'.repeat(64)})]);assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1);assert.equal((await snapshot()).orders,1);assert.equal((await snapshot()).stock,49);
  const acceptedIndex=attempts.findIndex(x=>x.status==='fulfilled');const replay=await caller.create({...input,checkoutIdempotencyKey:(acceptedIndex===0?'a':'b').repeat(64)});assert.ok(replay.orderId);assert.equal(replay.orderSnapshot.dispatchNotice,'Versand erst ab 07.01.2027.');assert.equal((await snapshot()).notices,1);assert.equal((await snapshot()).orders,1);
  // An isolated persisted order proves the real WaWi -> label-preparation handoff.
  const pickupResult:any=await caller.create({...pickupBoundaryInput,checkoutIdempotencyKey:'c'.repeat(64)});
  assert.equal(pickupResult.orderSnapshot.dispatchNotice,'Versand erst ab 07.01.2027.');
  const db=await getDb();assert(db);const [savedPickup]=await db.select().from(orders).where(eq(orders.orderId,pickupResult.orderId));
  assert.equal(savedPickup.deliveryType,'packstation');assert.equal(savedPickup.street,'Packstation');assert.equal(savedPickup.houseNumber,'123');assert.equal(savedPickup.dhlPostNumber,'12345678');assert.equal(savedPickup.zip,'10115');assert.equal(Number(savedPickup.discount),40.5);assert.equal(Number(savedPickup.shipping),0);
  const [savedContact]=await db.select().from(customers).where(eq(customers.id,savedPickup.customerId!));assert.equal(savedContact.dhlPostNumber,'12345678');assert.equal(savedContact.street,'Packstation');
  const oldBilling=ENV.dhlBillingNumber;ENV.dhlBillingNumber='00000000000000';try{
    const prepared=await prepareDhlLabel(savedPickup,{shippingProfile:'DHL_DE_STANDARD',weightGrams:500},async()=>{throw Error('Unexpected DE label database call')});
    assert.equal(prepared.shipmentInput.productCode,'V01PAK');assert.equal(prepared.shipmentInput.consignee.addressStreet,'Packstation');assert.equal(prepared.shipmentInput.consignee.addressHouse,'123');assert.equal(prepared.shipmentInput.consignee.name2,'12345678');assert.equal(prepared.shipmentInput.consignee.postalCode,'10115');assert.equal(prepared.shipmentInput.consignee.city,'Berlin');
  }finally{ENV.dhlBillingNumber=oldBilling}
  await service.pause(admin,c.id);const legacy=await caller.rppCheckoutPreview({...input,discountCode:null});assert.equal(legacy.discountCents,0);assert.equal(legacy.shippingCents,800);assert.equal(legacy.totalCents,20800);assert.equal(legacy.dispatchNotice,undefined);assert.equal((await pool.query('SELECT notice FROM lead_campaign_order_notices')).rows[0].notice,'Versand erst ab 07.01.2027.');
 }finally{globalThis.fetch=originalFetch;await closeDb()}
});
