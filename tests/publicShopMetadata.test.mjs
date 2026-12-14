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

test('research, package contents and named properties retain public text only',()=>{
 const input={forschung:'Stored research context',lieferumfang:['One research vial',{operatorNotes:'PRIVATE'}],eigenschaften:{form:'Lyophilized',menge:'5 mg',aktivitaet:'FSH / LH',reinheit:null,loesungsmittel:['DMSO',{token:'PRIVATE'}],cas:{operatorNotes:'PRIVATE'},backend_hinweis:'PRIVATE',operatorNotes:'PRIVATE',draftMeta:'PRIVATE',arbitrary:'PRIVATE'},dosierung:['Legacy modal only']};
 const result=normalize(exports.publicDescriptionProjection(input));
 assert.deepEqual(result,{forschung:'Stored research context',lieferumfang:['One research vial'],eigenschaften:{form:'Lyophilized',menge:'5 mg',aktivitaet:'FSH / LH',loesungsmittel:['DMSO']},dosierung:['Legacy modal only']});assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);
 for(const eigenschaften of ['Stored public properties',['Stored property',{operatorNotes:'PRIVATE'}]]) assert.ok(exports.publicDescriptionProjection({eigenschaften}).eigenschaften);
 assert.equal(exports.publicDescriptionProjection({eigenschaften:{operatorNotes:'PRIVATE'}}).eigenschaften,undefined);
});

test('family SEO prefers the visible master independent of row order and allows narrow active-family fallback',()=>{
 const rows=[{articleId:42,seoTitle:'Historical family SEO'},{articleId:41,seoTitle:'Visible master SEO'}];
 assert.equal(exports.selectPublicFamilySeo(rows,[41],[42,41]).seoTitle,'Visible master SEO');assert.equal(exports.selectPublicFamilySeo(rows.slice().reverse(),[41],[42,41]).seoTitle,'Visible master SEO');assert.equal(exports.selectPublicFamilySeo(rows,[99],[42]).seoTitle,'Historical family SEO');assert.equal(exports.selectPublicFamilySeo(rows,[99],[]),undefined);
 const router=fs.readFileSync(new URL('../server/articleRouter.ts',import.meta.url),'utf8');const block=router.slice(router.indexOf('  shopArticleTranslations:'),router.indexOf('  // Check stock availability'));
 assert.match(block,/const familyIds = candidates\.map\(a => a\.id\)/);assert.match(block,/readFamilyFaqs\(db, faqSchema, familyIds\)\)\.filter\(f => f\.isVisible === 1\)/);assert.match(block,/schema_enabled FROM article_faq WHERE article_id = ANY\(\$1\)`, \[familyIds\]/);assert.match(block,/selectPublicFamilySeo\(seoRows, articleIds, candidates\.filter\(a => a\.isActive === 1 && !isReadyNasalArticle\(a\)\)/);assert.ok(block.indexOf('if (arts.length === 0)')<block.indexOf('const familyIds'));
});

test('visible Tirzepatide article 51 reads existing same-family SEO article 137 without duplicate inserts',()=>{
 const selected=exports.selectPublicFamilySeo([{articleId:137,seoTitle:'Tirzepatide Research',seoDescription:'Existing public family metadata',operatorNotes:'PRIVATE'}],[51],[51,137]);
 assert.equal(selected.articleId,137);const projected=exports.publicSeoProjection(selected);assert.equal(projected.title,'Tirzepatide Research');assert.doesNotMatch(JSON.stringify(projected),/articleId|operatorNotes|PRIVATE/);
});

test('legacy embedded FAQs retain public text only and respect hidden flags',()=>{
 const result=normalize(exports.publicDescriptionProjection({faqs:[{question:'What is HMG?',answer:'Existing public answer.',lang:'de',operatorNotes:'PRIVATE'},{question:'Hidden?',answer:'Hidden answer.',isVisible:0},{question:'Private?',answer:{token:'PRIVATE'}}],faq:[{question:'Legacy?',answer:'Public legacy answer.',draftMeta:'PRIVATE'}]}));
 assert.deepEqual(result,{faqs:[{question:'What is HMG?',answer:'Existing public answer.',lang:'de'}],faq:[{question:'Legacy?',answer:'Public legacy answer.'}]});assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);
});

test('JSON text from existing translation API is projected exactly like a native object',()=>{
 const input={summary:'Cosmetic mask set',wirkung:'External cosmetic care',risiko:'Follow original packaging',kurzfazit:'Five masks',quellen:['Verified source'],operatorNotes:'PRIVATE',draftMeta:{token:'PRIVATE'},eigenschaften:{form:'Cosmetic',operatorNotes:'PRIVATE'},faqs:[{question:'Public question?',answer:'Public answer',operatorNotes:'PRIVATE'}]};
 const serialized=JSON.stringify(input);const result=normalize(exports.publicDescriptionProjection(serialized));
 assert.deepEqual(result,normalize(exports.publicDescriptionProjection(input)));assert.equal(serialized,JSON.stringify(input));
 assert.doesNotMatch(JSON.stringify(result),/PRIVATE|operatorNotes|draftMeta/);assert.equal(result.summary,'Cosmetic mask set');
});
test('JSON text projection rejects malformed, scalar, array and multiply encoded descriptions',()=>{
 for(const value of ['not JSON','null','42','true','["Untrusted"]','"Plain scalar"',JSON.stringify(JSON.stringify({summary:'Double encoded'}))]) assert.equal(exports.publicDescriptionProjection(value),null);
});
test('serialized descriptions retain public legacy FAQ rules without exposing nested admin data',()=>{
 const result=normalize(exports.publicDescriptionProjection(JSON.stringify({faq:[{question:'Visible?',answer:'Visible answer'},{question:'Hidden?',answer:'Hidden answer',active:false}],compositionVariants:[{label:'5 mg',operatorNotes:'PRIVATE',draftMeta:{token:'PRIVATE'}}],arbitrary:{summary:'PRIVATE'}})));
 assert.deepEqual(result,{faq:[{question:'Visible?',answer:'Visible answer'}],compositionVariants:[{label:'5 mg'}]});assert.doesNotMatch(JSON.stringify(result),/PRIVATE|Hidden/);
});
