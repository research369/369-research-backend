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
import {bundleRouter} from './bundleRouter.js';
import {initialiseLeadCampaigns} from './leadCampaignRuntime.js';
const enabled=process.env.LEAD_CHECKOUT_TEST==='true';
test('2009: native bundle checkout pricing and physical gift stock',{skip:!enabled},async()=>{
 assert.equal(process.env.DATABASE_URL,'postgresql://lead_local@127.0.0.1:56574/postgres');
 const pool=await getPool();assert(pool);const originalFetch=globalThis.fetch;globalThis.fetch=async()=>{throw Error('Network forbidden in isolated campaign checkout test')};
 try{
  await pool.query(readFileSync(new URL('../drizzle/migrations/priority_0032_order_integrity.sql',import.meta.url),'utf8'));
  await pool.query("CREATE SEQUENCE test_customer_seq START 1210; CREATE FUNCTION next_customer_number() RETURNS text LANGUAGE sql AS $$ SELECT nextval('test_customer_seq')::text $$; CREATE SEQUENCE test_order_seq; CREATE FUNCTION next_order_id() RETURNS text LANGUAGE sql AS $$ SELECT 'TEST-' || nextval('test_order_seq')::text $$;");
  await pool.query("INSERT INTO shop_settings(key,value) VALUES('address_validation_enabled','false'),('global_automatic_discount','{\"enabled\":false}')");
  await pool.query("INSERT INTO articles(id,sku,name,stock,shop_product_id,selling_price,category,is_active,shop_visible) VALUES(23,'R10','3G-TRIPLE G / R3ta (10mg)',50,'3g-triple-g',70,'Peptide',1,1),(24,'G100','GHK-Cu (100mg)',50,'ghk-cu',59,'Peptide',1,1),(25,'BAC3','BAC Wasser 3 ml',0,'bac-wasser-3ml',4,'Zubehör',1,1)");
  await pool.query("INSERT INTO bundles(id,slug,name,category,discount_percent,is_active,allows_plug_play,allows_nasal_spray) VALUES(7,'lean-glow','Lean Glow Bundle','LEAN',10,1,1,0)");
  await pool.query("INSERT INTO bundle_items(bundle_id,article_sku,quantity,is_free_gift) VALUES(7,'R10',1,0),(7,'G100',1,0),(7,'BAC3',1,1)");
  const service=await initialiseLeadCampaigns();assert(service);
  const c={id:'synthetic-campaign',name:'Synthetic campaign',code:'NEWME27',percent:27,start:new Date(Date.now()-86400000).toISOString(),end:new Date(Date.now()+86400000).toISOString(),dispatch:'07.01.2027',threshold:15000,basis:'before',regions:['de','eu','ch'],stack:{promo:false,partner:false,kwk:false,automatic:false},usesPerCustomer:1,consentVersion:'test-v1',consentText:'Synthetic consent',marketingText:'Synthetic voluntary marketing',groupUrl:null};
  const admin={id:'11111111-1111-4111-8111-111111111111',username:'synthetic',role:'admin' as const};await service.save(admin,c);await service.check(admin,c.id);const p=await service.prepare(admin,c.id,'publish');await service.execute(admin,{previewId:p.previewId,confirmation:p.confirmation});
  const caller=orderRouter.createCaller({req:{headers:{}},res:{setHeader(){}},user:null} as any);
  const input={orderSource:'shop' as const,storeKey:'369research' as const,customer:{firstName:'Synthetic',lastName:'Bundle',email:'bundle2009@example.invalid',phone:'+447700900127',street:'Synthetic',houseNumber:'1',zip:'8010',city:'Graz',country:'Österreich'},items:[{shopProductId:'3g-triple-g',name:'3G-TRIPLE G / R3ta (10 mg)',dosage:'10 mg',variant:'Bundle: Lean Glow Bundle',price:63,quantity:2,type:'peptide'},{shopProductId:'ghk-cu',name:'GHK-Cu 100 mg',dosage:'100 mg',variant:'Bundle: Lean Glow Bundle',price:53.1,quantity:1,type:'peptide'},{shopProductId:'bac-wasser-3ml',name:'BAC Wasser 3ml (GRATIS)',variant:'3ml',price:0,quantity:3,type:'accessory',isFreeGift:true}],subtotal:179.1,discount:48.36,discountCode:'NEWME27',shippingCountry:'eu',shipping:0,total:130.74,paymentMethod:'SEPA' as const,date:'2027-01-01',sendOrderConfirmation:false};
  const counts=async()=>(await pool.query('SELECT (SELECT count(*)::int FROM orders) orders,(SELECT count(*)::int FROM customers) customers,(SELECT count(*)::int FROM stock_history) movements')).rows[0];const before=await counts();
  const quote=await caller.rppCheckoutPreview(structuredClone(input));assert.equal(quote.subtotalCents,17910);assert.equal(quote.discountCents,4836);assert.equal(quote.shippingCents,0);assert.equal(quote.totalCents,13074);assert.equal(quote.dispatchNotice,'Versand erst ab 07.01.2027.');assert.deepEqual(quote.items.map((i:any)=>i.unitPriceCents),[6300,5310,0]);assert.deepEqual(await counts(),before);
  // User entry point: a persisted incomplete bundle is proposed as ordinary
  // items, then the native checkout recalculates campaign AND shipping again.
  const recovery=bundleRouter.createCaller({req:{headers:{}},res:{setHeader(){}},user:null} as any);
  const rest=input.items.filter(i=>i.shopProductId==='3g-triple-g');
  const proposal=await recovery.previewCartRecovery({items:rest.map(i=>({shopProductId:i.shopProductId,dosage:i.dosage,variant:i.variant,price:i.price,quantity:i.quantity}))});
  assert.deepEqual(proposal.recovered,['Lean Glow Bundle']);assert.equal(proposal.subtotal,140);
  const regular=rest.map((i,n)=>({...i,price:proposal.lines[n].price,variant:proposal.lines[n].variant}));
  const corrected=await caller.rppCheckoutPreview({...structuredClone(input),items:regular,subtotal:140});
  assert.equal(corrected.subtotalCents,14000);assert.equal(corrected.discountCents,3780);assert.equal(corrected.shippingCents,1500);assert.equal(corrected.totalCents,11720);
  assert.deepEqual(await counts(),before);assert.equal((await pool.query('SELECT stock FROM articles WHERE id=25')).rows[0].stock,0);
  await assert.rejects(recovery.previewCartRecovery({items:rest,sendOrderConfirmation:true} as any));
  assert.deepEqual(await counts(),before);
  // Legacy generated BAC gifts remain untracked: zero stock is not a new order denial.
  const withoutGift=await caller.rppCheckoutPreview({...structuredClone(input),items:input.items.filter(i=>!i.isFreeGift)});assert.equal(withoutGift.items.find((i:any)=>i.reference==='bac-wasser-3ml')!.quantity,3);
  const exaggerated=await caller.rppCheckoutPreview({...structuredClone(input),items:input.items.map(i=>i.isFreeGift?{...i,quantity:99}:i)});assert.equal(exaggerated.items.find((i:any)=>i.reference==='bac-wasser-3ml')!.quantity,3);
  const saved:any=await caller.create({...structuredClone(input),checkoutIdempotencyKey:'e'.repeat(64)});assert(saved.orderId);assert.equal(saved.orderSnapshot.dispatchNotice,'Versand erst ab 07.01.2027.');assert.equal((await counts()).orders,1);
  const order=(await pool.query('SELECT subtotal,discount,shipping,total FROM orders WHERE order_id=$1',[saved.orderId])).rows[0];assert.equal(Number(order.subtotal),179.1);assert.equal(Number(order.discount),48.36);assert.equal(Number(order.total),130.74);
  const state=(await pool.query('SELECT id,stock FROM articles ORDER BY id')).rows;assert.equal(state.find((x:any)=>x.id===23).stock,48);assert.equal(state.find((x:any)=>x.id===24).stock,49);assert.equal(state.find((x:any)=>x.id===25).stock,0);
  await assert.rejects(caller.create({...structuredClone(input),customer:{...input.customer,email:'bundle2009-negative@example.invalid'},items:input.items.filter(i=>i.shopProductId!=='ghk-cu'),checkoutIdempotencyKey:'f'.repeat(64)}),/SHOP_BUNDLE_UNGUELTIG/);assert.equal((await counts()).orders,1);
  console.log('2009: advertised bundle subtotal179.10/NEWME27total130.74; generated BAC count canonical despite missing/forged gift rows; legacy zero BAC stock policy preserved');
 }finally{globalThis.fetch=originalFetch;await closeDb()}
});
