import assert from "node:assert/strict";
import test from "node:test";
import { repricePublicCheckoutItems } from "./publicCheckoutPricing.js";
import { cleanBundleWater, paidWaterBinding, reconcileFreeBacWaterForShopOrder } from "./freeBacWaterService.js";

const blueWonder = {
  name: "Blue Wonder – GHK-Cu & SNAP 8 Serum",
  price: 79,
  quantity: 1,
  type: "peptide",
  shopProductId: "blue-wonder-serum",
};

const freeBac = {
  name: "BAC Wasser 3ml (GRATIS)",
  price: 0,
  quantity: 1,
  type: "accessory",
  shopProductId: "bac-wasser-3ml",
  isFreeGift: true,
};

const catalog = [
  { sku: "369-BLUEWONDER-50ML", shopProductId: "blue-wonder-serum", category: "369 BeautyLine", categories: ["369 BeautyLine"] },
  { sku: "TIRZEPATIDE-20MG", shopProductId: "tirzepatide", category: "GLP-1", categories: ["GLP-1"] },
];

test("removes a browser-generated BAC gift from a cosmetic-only order", () => {
  const result = reconcileFreeBacWaterForShopOrder([blueWonder, freeBac], catalog);
  assert.deepEqual(result, [blueWonder]);
});

test("adds BAC only for actual qualifying peptide vials in a mixed basket", () => {
  const tirzepatide = {
    name: "Tirzepatide",
    price: 80,
    quantity: 2,
    type: "peptide",
    shopProductId: "tirzepatide",
  };
  const result = reconcileFreeBacWaterForShopOrder([blueWonder, tirzepatide, freeBac], catalog);
  assert.equal(result.length, 3);
  const generatedBac = result.find((item) => item.name === "BAC Wasser 3ml (GRATIS)");
  assert.ok(generatedBac);
  assert.equal(generatedBac.quantity, 2);
});

test("keeps the per-vial BAC entitlement for a peptide bundle below the single-vial threshold", () => {
  const bundlePeptide = {
    name: "Tirzepatide",
    price: 39,
    quantity: 2,
    type: "peptide",
    variant: "Bundle: Lean Bundle",
    shopProductId: "tirzepatide",
  };
  const result = reconcileFreeBacWaterForShopOrder([bundlePeptide, freeBac], catalog);
  const generatedBac = result.find((item) => item.name === "BAC Wasser 3ml (GRATIS)");
  assert.ok(generatedBac);
  assert.equal(generatedBac.quantity, 2);
});

test("never gives a BeautyLine bundle component a BAC gift", () => {
  const blueWonderBundle = {
    ...blueWonder,
    price: 39,
    variant: "Bundle: Glow Set",
  };
  const result = reconcileFreeBacWaterForShopOrder([blueWonderBundle, freeBac], catalog);
  assert.deepEqual(result, [blueWonderBundle]);
});

test("never replaces a paid BAC product line", () => {
  const paidBac = {
    name: "BAC Wasser 3ml",
    price: 4,
    quantity: 1,
    type: "accessory",
    shopProductId: "bac-wasser-3ml",
  };
  const result = reconcileFreeBacWaterForShopOrder([blueWonder, paidBac], catalog);
  assert.deepEqual(result, [blueWonder, paidBac]);
});

const water3 = {id:171,sku:"20AB3CD",name:"BAC Wasser 3 ml",shopProductId:"bac-wasser-3ml",
  isActive:1,shopVisible:1,sellingPrice:4,salePrice:null,variants:null};
const ghost = {name:water3.name,type:"accessory",shopProductId:water3.sku,variant:"Gratis im Bundle",quantity:1,price:0};

test("a stale neutral SKU bundle gift cannot turn into a paid accessory during repricing", () => {
  const product = {...water3,id:36,sku:"23AB15CD",name:"Vial",shopProductId:"vial",sellingPrice:105};
  const vial = {name:"Vial",shopProductId:"vial",quantity:1,type:"peptide",variant:"",price:105};
  const paid = {...ghost,price:4,variant:"3ml"};
  const articles = [water3,product];
  for (const extra of [[],[paid]]) {
    const cleaned = cleanBundleWater([ghost,vial,...extra,freeBac],articles);
    const priced = repricePublicCheckoutItems(cleaned,articles);
    assert.equal(priced.subtotal,105+4*extra.length);
    const final = reconcileFreeBacWaterForShopOrder(priced.items,articles);
    assert.deepEqual(final.map(i=>i.price),[105,...extra.map(i=>i.price),0]);
    assert.equal(final.at(-1)?.quantity,1);
  }
  assert.deepEqual(cleanBundleWater([{...ghost,price:4}],articles),[{...ghost,price:4}]);
  assert.deepEqual(cleanBundleWater([{...ghost,shopProductId:"vial"}],articles),[{...ghost,shopProductId:"vial"}]);
});

test("exact paid 3 and 10 ml catalog bindings preserve units and reject conflicting identities", () => {
  const water10 = {...water3,id:111,sku:"20AB10CD",name:"BAC Wasser 10 ml",shopProductId:"bac-wasser"};
  const articles = [water3,water10];
  const paid = {...ghost,price:4,quantity:2};
  for (const shopProductId of [water3.sku,water3.shopProductId]) {
    assert.deepEqual(paidWaterBinding({...paid,shopProductId},articles),{articleId:171,units:2,volume:"3ml"});
  }
  assert.deepEqual(paidWaterBinding({...paid,variant:"",name:water10.name,shopProductId:"bac-wasser"},articles),
    {articleId:111,units:2,volume:"10ml"});
  for (const item of [ghost,freeBac,{...paid,variant:"5x 3ml – 15€"},{...paid,dosage:"10ml"},
    {...paid,shopProductId:water10.sku},{...paid,isNasalDiySet:true},{...paid,isFreeGift:true}]) {
    assert.equal(paidWaterBinding(item,articles),undefined);
  }
  assert.equal(paidWaterBinding(paid,[water3,{...water3,id:172}]),undefined);
});
