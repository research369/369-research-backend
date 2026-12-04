import {test} from 'node:test';
import assert from 'node:assert/strict';
import {getSingleBlendComposition,getPublicSingleBlendComposition} from './singleBlendComposition.js';
const composition={version:1,kind:'blend',basis:'single-vial',totalMassMg:15,components:[{id:'tesamorelin',name:'Tesamorelin',massMg:10},{id:'ipamorelin',name:'Ipamorelin',massMg:5}]};
function fixture(sku='67AB15CD'){return {id:247,shopProductId:'somatide',sku,description:{composition},variants:[{label:'15 mg',dosage:'15 mg',sku,inventoryArticleId:247}]};}
function inventory(sku='67AB15CD'){return [{id:247,shopProductId:'somatide',sku}];}
test('approved barcode identity retains the exact single-vial composition',()=>assert.deepEqual(getPublicSingleBlendComposition(fixture(),inventory()),composition));
test('existing legacy identity stays compatible',()=>assert.deepEqual(getPublicSingleBlendComposition(fixture('SOMATIDE-15MG'),inventory('SOMATIDE-15MG')),composition));
test('arbitrary SKU and mixed migration identities remain blocked',()=>{assert.equal(getSingleBlendComposition(fixture('OTHER')),null);const a=fixture();a.variants[0].sku='SOMATIDE-15MG';assert.equal(getSingleBlendComposition(a),null);assert.equal(getPublicSingleBlendComposition(fixture(),inventory('SOMATIDE-15MG')),null);});
test('duplicate inventory, wrong article and missing inventory remain blocked',()=>{assert.equal(getPublicSingleBlendComposition(fixture(),[...inventory(),...inventory()]),null);assert.equal(getPublicSingleBlendComposition(fixture(),[{...inventory()[0],id:248}]),null);assert.equal(getPublicSingleBlendComposition(fixture(),[]),null);});
test('invalid dosage, component amounts, hidden variant and incorrect inventory link remain blocked',()=>{for(const modify of [(a:any)=>a.variants[0].dosage='30 mg',(a:any)=>a.description.composition.components[0].massMg=9,(a:any)=>a.variants[0].hidden=true,(a:any)=>a.variants[0].inventoryArticleId=248]){const a=fixture();modify(a);assert.equal(getSingleBlendComposition(a),null);}});
