import test from "node:test";
import assert from "node:assert/strict";
import {is369PlugPlayCartridge,peptidpenTierPercent,preparePeptidpenCommercialProfile} from "./peptidpenCommercialProfile.js";
const cartridge={id:1,sku:"SYNTHETIC-CARTRIDGE",shopProductId:"synthetic-cartridge",name:"369 Plug&Play Patrone",category:"369 Plug&Play Patronen",sellingPrice:"80.00",stock:100,isActive:1,shopVisible:1};
const pen={...cartridge,id:2,sku:"SYNTHETIC-PEN",shopProductId:"forscherpen",name:"Peptidpen mit Case",category:"Zubehör",sellingPrice:"49.00"};
const profile=(quantity:number,country="DE")=>preparePeptidpenCommercialProfile([{reference:cartridge.sku,quantity}],[cartridge],country);
test("only explicit WaWi category qualifies; product names and legacy preparation labels never do",()=>{
  assert(is369PlugPlayCartridge(cartridge));
  assert(is369PlugPlayCartridge({category:null,categories:[null,42,"369 Plug and Play Patrone"]}));
  for(const category of ["Peptide","Plug&Play","injizierbar","369 Plug&Play Patrone Zubehör","ready cartridge"]){
    assert(!is369PlugPlayCartridge({category}));
    assert.throws(()=>preparePeptidpenCommercialProfile([{reference:cartridge.sku,quantity:1}],[{...cartridge,category}],"DE"));
  }
});
test("every approved tier boundary is exact, with no fractional or negative units",()=>{
  for(const [quantity,percent] of [[0,0],[1,0],[4,0],[5,15],[9,15],[10,20],[19,20],[20,25],[39,25],[40,35],[99,35]])assert.equal(peptidpenTierPercent(quantity),percent);
  for(const invalid of [-1,0.5,NaN,Infinity])assert.throws(()=>peptidpenTierPercent(invalid));
});
test("WaWi prices only; one free tube per cartridge; no 15-EUR preparation or cold surcharge",()=>{
  const p=profile(5);assert.equal(p.subtotal,400);assert.equal(p.discount,60);assert.equal(p.shipping,8);assert.equal(p.total,348);assert.equal(p.freeTravelTubeCount,5);assert.equal(p.requiresColdShipping,false);assert.equal(p.checkoutEnabled,false);
  assert.equal(p.items.length,1);assert.equal(p.items[0].articleId,1);assert.equal(p.items[0].sku,cartridge.sku);
  assert.equal(profile(1,"CH").shipping,18);for(const country of ["AT","PL","FR","NL"])assert.equal(profile(1,country).shipping,15);
});
test("tier counts cartridge units, applies to merchandise as approved, not shipping; pen stays central",()=>{
  const p=preparePeptidpenCommercialProfile([{reference:cartridge.sku,quantity:5},{reference:"forscherpen",quantity:1}],[cartridge,pen],"DE");
  assert.equal(p.cartridgeCount,5);assert.equal(p.freeTravelTubeCount,5);assert.equal(p.subtotal,449);assert.equal(p.discount,67.35);assert.equal(p.total,389.65);
  const pens=preparePeptidpenCommercialProfile([{reference:"forscherpen",quantity:40}],[pen],"DE");assert.equal(pens.discount,0);assert.equal(pens.freeTravelTubeCount,0);
  assert.equal(preparePeptidpenCommercialProfile([{reference:"forscherpen",quantity:1}],[{...pen,sellingPrice:"51.00"}],"DE").subtotal,51);
});
test("exact identities and aggregated inventory reject alias double-spending and ambiguous families",()=>{
  assert.throws(()=>preparePeptidpenCommercialProfile([{reference:cartridge.sku,quantity:2},{reference:cartridge.shopProductId,quantity:2}],[{...cartridge,stock:3}],"DE"));
  assert.throws(()=>preparePeptidpenCommercialProfile([{reference:cartridge.shopProductId,quantity:1}],[cartridge,{...cartridge,id:3,sku:"SECOND"}],"DE"));
  assert.throws(()=>preparePeptidpenCommercialProfile([{reference:cartridge.sku,quantity:1}],[{...cartridge,variants:[{sku:"CHILD",price:1,dosage:"10mg"}]}],"DE"),/EXACT_ARTICLE/);
  for(const patch of [{stock:0},{stock:0.5},{isActive:0},{shopVisible:0},{sku:""}])assert.throws(()=>preparePeptidpenCommercialProfile([{reference:cartridge.shopProductId,quantity:1}],[{...cartridge,...patch}],"DE"));
});
test("money uses integer cents and one rounding; missing/invalid prices and malformed requests fail closed",()=>{
  const p=preparePeptidpenCommercialProfile([{reference:cartridge.sku,quantity:5}],[{...cartridge,sellingPrice:"0.01"}],"DE");assert.equal(p.discount,0.01);assert.equal(p.total,8.04);
  for(const sellingPrice of [null,"","NaN","0","-1","0.001","1e2","9007199254740991000"])assert.throws(()=>preparePeptidpenCommercialProfile([{reference:cartridge.sku,quantity:1}],[{...cartridge,sellingPrice}],"DE"));
  for(const quantity of [0,-1,1.5,100])assert.throws(()=>profile(quantity));
  assert.throws(()=>profile(1,"US"));assert.throws(()=>preparePeptidpenCommercialProfile([],[],"DE"));
});
test("profile never mutates the selected lines or catalogue",()=>{
  const selection=Object.freeze([Object.freeze({reference:cartridge.sku,quantity:5})]);const catalog=Object.freeze([Object.freeze({...cartridge})]);
  preparePeptidpenCommercialProfile(selection,catalog,"DE");assert.equal(catalog[0].stock,100);
});
