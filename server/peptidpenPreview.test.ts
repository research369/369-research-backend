import test from "node:test";
import assert from "node:assert/strict";
import {peptidpenPreviewSchema,preparePeptidpenNativePreview,publicPeptidpenPreview} from "./peptidpenPreview.js";
const input={communicationLanguage:"de",items:[{reference:"PEN-SET",quantity:1}],customer:{firstName:"Synthetic",lastName:"Fixture",email:"fixture@example.invalid",phone:"+49123456789",street:"Fixture",houseNumber:"1",zip:"10115",city:"Berlin",country:"DE",deliveryType:"home"}};
const pen={id:1,sku:"PEN-SET",shopProductId:"forscherpen",name:"Pen mit Case",stock:3,sellingPrice:"49.00",shopVisible:1,isActive:1};
test("public preview accepts only bounded references/quantity/customer, never user prices, admin context or preparation flags",()=>{
  assert(peptidpenPreviewSchema.safeParse(input).success);
  for(const extra of [{subtotal:1},{storeKey:"peptidpen"},{operationsPreview:{}},{checkoutIdempotencyKey:"a".repeat(64)}])assert(!peptidpenPreviewSchema.safeParse({...input,...extra}).success);
  assert(!peptidpenPreviewSchema.safeParse({...input,items:[{...input.items[0],price:1}]}).success);
});
test("native preview uses exact current WaWi identity and protects cumulative stock, ambiguity and cartridge release",()=>{
  const native=preparePeptidpenNativePreview(peptidpenPreviewSchema.parse(input),[pen]);
  assert.equal(native.items[0].price,49);assert.equal(native.items[0].shopProductId,"PEN-SET");assert.equal(native.discountCode,null);assert(!("checkoutIdempotencyKey" in native));
  assert.throws(()=>preparePeptidpenNativePreview(peptidpenPreviewSchema.parse({...input,items:[{reference:"PEN-SET",quantity:2},{reference:"PEN-SET",quantity:2}]}),[pen]),/UNAVAILABLE/);
  assert.throws(()=>preparePeptidpenNativePreview(peptidpenPreviewSchema.parse(input),[pen,{...pen,id:2}]),/UNAVAILABLE/);
  assert.throws(()=>preparePeptidpenNativePreview(peptidpenPreviewSchema.parse(input),[{...pen,shopProductId:"cartridge"}]),/PROFILE_NOT_RELEASED/);
});
test("public response retains only computed display facts, never bank/customer/internal details or an order receipt",()=>{
  const result=publicPeptidpenPreview({operationsPreview:{subtotal:49,discount:0,shipping:8,total:57,items:[{shopProductId:"PEN-SET",name:"Pen",quantity:1,price:49,internalSecret:"no"}],customer:{email:"never-expose"},partnerCustomerCheck:{secret:true},iban:"never-expose"}});
  assert.equal(result.total,57);assert.equal(result.checkoutEnabled,false);assert(!JSON.stringify(result).includes("never-expose"));assert(!JSON.stringify(result).includes("internalSecret"));
  assert.throws(()=>publicPeptidpenPreview({success:true,orderId:"not-a-preview"}));
  assert.throws(()=>publicPeptidpenPreview({operationsPreview:{subtotal:49,discount:0,shipping:8,total:1,items:[]}}));
});
test("server-resolved shop ID maps back only after exact native SKU and quantity validation",()=>{
  const value={operationsPreview:{subtotal:49,discount:0,shipping:8,total:57,items:[{shopProductId:"PEN-SET",name:"Pen",quantity:1,price:49}]}};
  const references=[{reference:"forscherpen",nativeReference:"PEN-SET",quantity:1}];
  assert.equal(publicPeptidpenPreview(value,references).items[0].shopProductId,"forscherpen");
  for(const refs of [[],[{...references[0],nativeReference:"wrong"}],[{...references[0],quantity:2}]])assert.throws(()=>publicPeptidpenPreview(value,refs),/IDENTITY_MISMATCH/);
});
