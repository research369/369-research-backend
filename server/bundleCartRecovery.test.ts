import test from 'node:test';import assert from 'node:assert/strict';
import {proposeBundleCartRecovery,bundleRecoveryInput} from './bundleCartRecovery.js';
import {pricePublicBundles} from './publicBundlePricing.js';
const catalog=[{sku:'M10',shopProductId:'mots',name:'MOTS (10 mg)',sellingPrice:'29',salePrice:null,isActive:1,shopVisible:1,variants:[]},
 {sku:'N1000',shopProductId:'nad',name:'NAD (1000 mg)',sellingPrice:'109',salePrice:null,isActive:1,shopVisible:1,variants:[]},
 {sku:'S10',shopProductId:'ss',name:'SS (10 mg)',sellingPrice:'40',salePrice:null,isActive:1,shopVisible:1,variants:[]},
 {sku:'MITO',shopProductId:'mitobolic',name:'MITOBOLIC (120 mg)',sellingPrice:'69',salePrice:null,isActive:1,shopVisible:1,variants:[]}];
const bundles=[{id:15,name:'Mito X Bundle',discountPercent:15,isActive:1,allowsPlugPlay:1,allowsNasalSpray:0}];
const members=['M10','N1000','S10'].map((articleSku,i)=>({id:i+1,bundleId:15,articleSku,quantity:1,isFreeGift:0,fixedDosageMg:null}));
const rest=[{shopProductId:'mots',dosage:'10 mg',variant:'Bundle: Mito X Bundle',price:24.65,quantity:2},
 {shopProductId:'mitobolic',dosage:'120 mg',variant:'',price:69,quantity:1}];
test('historical incomplete cart: current individual prices, no replacements, input unchanged',()=>{
 const before=structuredClone(rest),p=proposeBundleCartRecovery(rest,catalog,bundles,members);
 assert.deepEqual(rest,before);assert.equal(p.previousSubtotal,118.3);assert.equal(p.subtotal,127);assert.deepEqual(p.recovered,['Mito X Bundle']);
 assert.deepEqual(p.lines,[{index:0,price:29,variant:''},{index:1,price:69,variant:''}]);
 // Merely sending the old label remains rejected by the actual checkout helper.
 assert.throws(()=>pricePublicBundles(rest,catalog,bundles,members),/SHOP_BUNDLE_UNGUELTIG/);
});
test('complete current bundle keeps its configured discount and quantity increases',()=>{
 const input=[...rest.slice(0,1),{...rest[0],shopProductId:'nad',dosage:'1000 mg',price:92.65,quantity:1},{...rest[0],shopProductId:'ss',price:34,quantity:1}];
 const p=proposeBundleCartRecovery(input,catalog,bundles,members);assert.deepEqual(p.recovered,[]);assert.equal(p.subtotal,175.95);assert.equal(p.lines[0].variant,'Bundle: Mito X Bundle');
});
test('mixed fulfilment options belong to the same complete offer; surcharges stay full price',()=>{
 const input=[{...rest[0],quantity:1,isPlugPlay:true,variant:'Bundle: Mito X Bundle (Plug&Play Patrone)'},{...rest[0],shopProductId:'nad',dosage:'1000 mg',quantity:1},{...rest[0],shopProductId:'ss',quantity:1}];
 const p=proposeBundleCartRecovery(input,catalog,bundles,members);assert.deepEqual(p.recovered,[]);assert.equal(p.lines[0].price,39.65);
});
test('inactive, renamed, missing and malformed bundle labels become ordinary lines',()=>{
 for(const b of [[],[{...bundles[0],isActive:0}],[{...bundles[0],name:'New name'}]])assert.equal(proposeBundleCartRecovery(rest,catalog,b,members).lines[0].price,29);
 assert.equal(proposeBundleCartRecovery([{...rest[0],variant:'Bundle:forged'}],catalog,bundles,members).lines[0].variant,'');
});
test('unknown catalog identity fails closed; arbitrary client prices never authorize discounts',()=>{
 assert.throws(()=>proposeBundleCartRecovery([{...rest[0],shopProductId:'unknown'}],catalog,bundles,members),/NICHT_GEFUNDEN/);
 assert.equal(proposeBundleCartRecovery(rest.map(i=>({...i,price:.01})),catalog,bundles,members).subtotal,127);
});
test('exclusive campaign and unrelated merchandise remain canonical; free gift proposal is not an authorization',()=>{
 const gift={shopProductId:'bac',price:0,quantity:3,isFreeGift:true};
 const p=proposeBundleCartRecovery([...rest,gift],catalog,bundles,members,true);assert.equal(p.subtotal,127);assert.equal(p.lines[2].price,0);
});
test('preview schema rejects contacts, order actions, stock overrides and invalid quantities',()=>{
 for(const x of [{items:rest,customer:{email:'never@example.invalid'}},{items:rest,sendOrderConfirmation:true},{items:rest,stockOverride:true},{items:[{...rest[0],quantity:0}]},{items:[{...rest[0],price:NaN}]}])assert.equal(bundleRecoveryInput.safeParse(x).success,false);
 assert.equal(bundleRecoveryInput.safeParse({items:rest}).success,true);
});
