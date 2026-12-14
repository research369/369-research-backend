import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
globalThis.fetch=()=>{throw Error('Network blocked in automated tests');};
const source=fs.readFileSync(new URL('../server/publicShopMetadata.ts',import.meta.url),'utf8');
const exports={};vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{exports});
const normalize=value=>JSON.parse(JSON.stringify(value));
test('description allows only public known text fields and excludes private nested values',()=>{
 const input={summary:'Research',wirkung:['Public', {operatorNotes:'PRIVATE'}],operatorNotes:'PRIVATE',draftMeta:{token:'PRIVATE'},purchasePrice:8,compositionVariants:[{label:'30 mg',operatorNotes:'PRIVATE',draftMeta:'PRIVATE'}]};
 const before=JSON.stringify(input);const result=exports.publicDescriptionProjection(input);assert.equal(JSON.stringify(input),before);assert.deepEqual(normalize(result),{summary:'Research',wirkung:['Public'],compositionVariants:[{label:'30 mg'}]});assert.doesNotMatch(JSON.stringify(result),/PRIVATE|purchasePrice/);
});
test('composition marker survives without nested private data, preserves RUO dosing suppression',()=>{
 for(const value of [[{label:'30 mg'}],{'30 mg':{operatorNotes:'PRIVATE'}}]) assert.ok(Object.keys(exports.publicDescriptionProjection({compositionVariants:value}).compositionVariants).length);
 for(const value of [[],{},null,undefined]) assert.equal(exports.publicDescriptionProjection({compositionVariants:value}).compositionVariants,undefined);
});
test('SEO allowlist is narrow and does not trust external canonical/private values',()=>{
 const result=exports.publicSeoProjection({seoTitle:'Stored title',seoDescription:'Stored description',ogImage:'https://example.test/image.webp',canonical:'https://attacker.test',operatorNotes:'PRIVATE',robots:'noindex,follow'});
 assert.deepEqual(normalize(result),{title:'Stored title',description:'Stored description',ogImage:'https://example.test/image.webp',schemaEnabled:1,faqEnabled:1,robots:'noindex,follow'});assert.equal(exports.publicSeoProjection({robots:'garbage'}).robots,'index,follow');
});
test('existing public resolver gates hidden/archive/ready-nasal before reading metadata',()=>{
 const router=fs.readFileSync(new URL('../server/articleRouter.ts',import.meta.url),'utf8');const block=router.slice(router.indexOf('  shopArticleTranslations:'),router.indexOf('  // Check stock availability'));
 assert.match(block,/candidates\.filter\(a => a\.shopVisible === 1 && a\.isActive === 1 && !isReadyNasalArticle\(a\)\)/);assert.ok(block.indexOf('if (arts.length === 0)')<block.indexOf('publicMetadataSelection(arts)'));
 assert.match(block,/readFamilyFaqs/);assert.match(block,/filter\(f => f\.isVisible === 1\)/);assert.doesNotMatch(block,/\.mutation\(|db\.update\(|db\.insert\(|productAdmin/);
});
