import assert from 'node:assert/strict';
import test from 'node:test';
import { checkoutRecoveryRouter, summarizeCheckoutFailure } from './checkoutRecoveryRouter.js';

const reference = 'FEHLER-369-1796060844889';
test('checkout failure inspection rejects unauthenticated access before database reads', async () => {
  const caller = checkoutRecoveryRouter.createCaller({ user: null, req: {} as any, res: {} as any });
  await assert.rejects(() => caller.inspect({ failureReference: reference }), (e: any) => e.code === 'UNAUTHORIZED');
});
test('ungranted ordinary principal cannot inspect customer failure data', async () => {
  const caller = checkoutRecoveryRouter.createCaller({ user: {id: 9000,username:'fixture',role:'product_manager',name:null,email:null},req:{} as any,res:{} as any });
  await assert.rejects(() => caller.inspect({ failureReference: reference }), (e: any) => e.code === 'FORBIDDEN');
});
test('failure summary is immutable, explicitly scoped and non-executable', () => {
  const row = Object.freeze({ attempted_order_id:reference,customer_email:'fixture@example.invalid',total:'160.15',
    input_json:JSON.stringify({subtotal:179,discount:26.85,shipping:8,discountCode:'GENERAL15',secret:'must-not-be-returned'}),
    items_json:JSON.stringify([{name:'Fixture',quantity:1,price:179}]) });
  const result = summarizeCheckoutFailure(row);
  assert.equal(result.total,160.15); assert.equal(result.snapshot.discount,26.85);
  assert.equal(result.sideEffects,false); assert(!('secret' in result.snapshot));
  assert.deepEqual(result.snapshot.items,[{name:'Fixture',quantity:1,price:179}]);
});
test('malformed historical snapshot is readable without mutating the source', () => {
  const row = Object.freeze({ attempted_order_id:reference,total:'0',input_json:'broken',items_json:'broken' });
  const result = summarizeCheckoutFailure(row);
  assert.deepEqual(result.snapshot.items,[]); assert.equal(result.sideEffects,false);
  assert.equal(row.input_json,'broken');
});

import { inspectFailureInventory } from './checkoutRecoveryRouter.js';
const inventoryFixture = (twenty = 19) => [
  {id:161,name:'Tirzepatide (40mg)',sku:'TIRZEPATIDE-40mg',shopProductId:'tirzepatide',stock:0,category:'GLP-1'},
  {id:51,name:'Tirzepatide',sku:'TIRZEPATIDE-20mg',shopProductId:'tirzepatide',stock:twenty,category:'GLP-1'},
  {id:23,name:'MOTS-c (10 mg)',sku:'MOTS-C-10MG',shopProductId:'mots-c',stock:45,category:'Mitochondria'},
] as any;
const line = {name:'Tirzepatide',shopProductId:'tirzepatide',dosage:'40 mg',type:'peptide',quantity:1};
test('live diagnostic shares canonical alias matching and 2x20 fulfillment without inventory writes', () => {
  const catalog = inventoryFixture(); const before = JSON.stringify(catalog);
  const result = inspectFailureInventory([line,{name:'MOTS-c',shopProductId:'mots-c',dosage:'10 mg',type:'peptide',quantity:1}],catalog,true);
  assert.equal(result.available,true); assert.equal(result.lines[0].substituted,true);
  assert.equal(result.lines[0].components[0].articleId,51); assert.equal(result.lines[0].components[0].quantity,2);
  assert.equal(result.lines[1].components[0].articleId,23); assert.equal(result.reservation,false);
  assert.equal(JSON.stringify(catalog),before);
});
test('read-only diagnostic never covers the same replacement stock twice', () => {
  const result = inspectFailureInventory([line,line],inventoryFixture(3),true);
  assert.equal(result.available,false); assert.equal(result.lines[0].available,true); assert.equal(result.lines[1].available,false);
});
test('unrelated 400mg cannot match the 40mg inventory', () => {
  const result = inspectFailureInventory([{...line,dosage:'400 mg'}],inventoryFixture(),true);
  assert.equal(result.available,false); assert.deepEqual(result.lines[0].matchedArticleIds,[]);
});
