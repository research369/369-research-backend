import test from 'node:test';
import assert from 'node:assert/strict';
import { rankScreenshotCatalog, screenshotTypoDistance } from './screenshotCatalogSearch.js';
import { screenshotCatalogProjection, type ScreenshotCandidate } from './screenshotOrderInventory.js';
const candidate = (name: string, sku: string, dosage = '10 mg', extra: Partial<ScreenshotCandidate> = {}): ScreenshotCandidate => ({
  name, sku, dosage, shopProductId: name.toLowerCase(), form: 'vial', defaultForm: 'vial', available: true,
  preparation: 'inventory', type: 'peptide', price: 50, stock: 10, maxQuantity: 10, articleId: 1, parentId: 1,
  candidateKey: sku, mandatoryCold: false, coldShippingMandatory: false, isPlugPlay: false, isNasalSpray: false,
  isNasalDiySet: false, stockDemands: [], componentLines: [], dependencyIds: [], ...extra,
});
const catalog = [candidate('3G - TRIPLE G (10 mg)', 'RETA-10MG', '10 mg', { shopProductId: '3g' }),
  candidate('3G - TRIPLE G (20 mg)', 'RETA-20MG', '20 mg', { shopProductId: '3g' }),
  candidate('Tirzepatide (10 mg)', 'TIRZE-10MG'), candidate('BPC-157 (10 mg)', 'BPC-157-10MG'),
  candidate('GHK-Cu (100 mg)', 'GHK-CU-100MG', '100 mg'), candidate('TB-500 (10 mg)', 'TB500-10MG'),
  candidate('KPV (10 mg)', 'KPV-10MG')];
const find = (query: string, extra = {}) => rankScreenshotCatalog(catalog, { query, ...extra });
test('aliases retain exact product identity and dosage constraints', () => {
  for (const query of ['RETA', 'Retatrutide', 'R3ta']) { const r = find(query, { strength: '10mg' }); assert.deepEqual(r.map(c => c.sku), ['RETA-10MG']); assert.equal(r[0].matchType, 'alias'); }
  for (const query of ['Tirze', 'Tierze', 'Tirz']) assert.equal(find(query)[0].sku, 'TIRZE-10MG');
});
test('compact attached strengths are exact, never 20 instead of 10', () => {
  for (const query of ['reta10', '3g10', 'bpc157 10mg']) assert.equal(find(query).length, 1);
  assert.equal(find('reta10')[0].dosage, '10 mg'); assert.equal(find('ghkcu100')[0].dosage, '100 mg');
  assert.equal(find('reta10', { strength: '20 mg' }).length, 0);
});
test('product digits and hyphens/spaces remain product identity', () => {
  for (const query of ['BPC157', 'BPC-157', 'BPC 157', 'TB500', 'TB-500', 'GHKCU', 'GHK-Cu']) assert.equal(find(query).length, 1);
  for (const name of ['CJC1295', 'SLUPP332', '5AMINO1MQ']) assert.equal(rankScreenshotCatalog([candidate(name, name)], { query: name }).length, 1);
});
test('exact SKU/name rank ahead of suggestions', () => {
  assert.equal(find('TIRZE-10MG')[0].matchScore, 1100);
  assert.equal(find('Tirzepatide (10 mg)')[0].matchScore, 1050);
  assert.equal(find('tirzepa')[0].matchType, 'prefix');
  assert.equal(rankScreenshotCatalog([candidate('Accessory', 'KIT-2026', '')], { query: 'KIT-2026' })[0].matchScore, 1100);
});
test('bounded typo and adjacent transposition return only marked suggestions', () => {
  for (const query of ['Tirzpeatide', 'Tirzepatdie', 'Tirzepatidd']) assert.equal(find(query)[0].matchType, 'fuzzy');
  assert.equal(screenshotTypoDistance('semax', 'seamx', 1), 1);
  assert.equal(rankScreenshotCatalog([candidate('Semax', 'SEMAX')], { query: 'seamx' })[0].matchType, 'fuzzy');
});
test('short tokens and numbered identities are not broadly fuzzy matched', () => {
  for (const query of ['KPW', 'BPC158', 'TB501', 'xyz']) assert.equal(find(query).length, 0);
  assert.equal(find('kp')[0].sku, 'KPV-10MG');
});
test('explicit dosage units, decimal comma/dot and unitless numeric strength', () => {
  const rows = [candidate('Test', 'A', '10 mg'), candidate('Test', 'B', '10 mcg'), candidate('Test', 'C', '2,50 mg')];
  assert.deepEqual(rankScreenshotCatalog(rows, { query: 'Test', strength: '10mg' }).map(c => c.sku), ['A']);
  assert.deepEqual(rankScreenshotCatalog(rows, { query: 'Test', strength: '10' }).map(c => c.sku), ['A', 'B']);
  for (const strength of ['2.5mg', '2,50 mg']) assert.equal(rankScreenshotCatalog(rows, { strength })[0].sku, 'C');
  assert.equal(rankScreenshotCatalog(rows, { query: 'Test 10mg', strength: '10 mcg' }).length, 0);
  for (const query of ['Test2,5', 'Test2.5', 'Test 2,5mg', 'Test 2.5 mg']) assert.equal(rankScreenshotCatalog(rows, { query })[0].sku, 'C');
});
test('explicit form is a strict filter, absent form returns all preparations', () => {
  const rows = [catalog[0], { ...catalog[0], form: 'plug_play' as const }];
  assert.equal(rankScreenshotCatalog(rows, { query: 'reta' }).length, 2);
  assert.deepEqual(rankScreenshotCatalog(rows, { query: 'reta', form: 'plug_play' }).map(c => c.form), ['plug_play']);
  assert.equal(rankScreenshotCatalog(rows, { query: 'reta', form: 'nasal' }).length, 0);
});
test('empty query is stable alphabetic, available only, bounded to 100 and includes accessories/cosmetics', () => {
  const rows = Array.from({ length: 120 }, (_, i) => candidate(`Product ${String(i).padStart(3, '0')}`, String(i), '', { type: i % 2 ? 'cosmetic' : 'accessory', form: 'other' }));
  const a = rankScreenshotCatalog(rows, {}), b = rankScreenshotCatalog([...rows].reverse(), {});
  assert.equal(a.length, 100); assert.deepEqual(a, b);
  assert.equal(rankScreenshotCatalog([{ ...rows[0], available: false }], {}).length, 0);
});
test('legacy active visible positive-price inventory needs no publication timestamp', () => {
  const row = { id: 1, sku: 'LEGACY', name: 'Legacy Kit', shopProductId: 'legacy', category: 'Zubehör', stock: 5, sellingPrice: '20', isActive: 1, shopVisible: 1, publishedAt: null, variants: [] };
  assert.equal(screenshotCatalogProjection([row]).length, 1);
  for (const patch of [{ isActive: 0 }, { shopVisible: 0 }, { sellingPrice: '0' }, { name: '[DRAFT] Legacy' }, { notes: 'price_open' }, { description: { draftMeta: {} } }]) assert.equal(screenshotCatalogProjection([{ ...row, ...patch }]).length, 0);
});
test('ready nasal and unapproved blend composition remain excluded without timestamp', () => {
  const row = { id: 1, sku: 'NASAL', name: 'Ready Nasenspray (10 mg)', shopProductId: 'nasal', category: 'Nasensprays', stock: 5, sellingPrice: '20', isActive: 1, shopVisible: 1, publishedAt: null, variants: [] };
  assert.equal(screenshotCatalogProjection([row]).length, 0);
  assert.equal(screenshotCatalogProjection([{ ...row, sku: 'SOMATIDE-15MG', name: 'Somatide (15 mg)', category: 'Vials', shopProductId: 'somatide' }]).length, 0);
});
test('no mutation or stale stock memoization', () => {
  const rows = [structuredClone(catalog[0])], before = structuredClone(rows);
  find('reta'); rankScreenshotCatalog(rows, {}); assert.deepEqual(rows, before);
  rows[0].available = false; assert.equal(rankScreenshotCatalog(rows, {}).length, 0);
});

// Minimal non-private fixtures mirror the locally inspected catalog identities,
// dosages and stock; tests never need a database or the private snapshot file.
const familyCatalog = [
  candidate('NEXUS 4 (24 mg)', 'NEXUS-4-24MG', '24 mg', { shopProductId: 'nexus-4', stock: 10 }),
  candidate('SS-31 Elamipretide (10 mg)', 'SS-31-10MG', '10 mg', { shopProductId: 'ss-31', stock: 2 }),
  candidate('LL-37 (5 mg)', 'LL37-5MG', '5 mg', { shopProductId: 'll-37', stock: 4 }),
  candidate('IGF-1 LR3 (1 mg)', 'IGF1-LR3-1MG', '1 mg', { shopProductId: 'igf-1-lr3', stock: 7 }),
  candidate('MOTS-c (10 mg)', 'MOTS-C-10MG', '10 mg', { shopProductId: 'mots-c', stock: 44 }),
  candidate('MOTS-c (40 mg)', 'MOTS-C-40MG', '40 mg', { shopProductId: 'mots-c', stock: 16 }),
];
const familySkus = (query: string, rows = familyCatalog) => rankScreenshotCatalog(rows, { query }).map(c => c.sku);
test('NEXUS 4 intrinsic number survives compact, spaced, hyphen and exact dose queries', () => {
  for (const q of ['NEXUS 4', 'NEXUS-4', 'NEXUS4', 'NEXUS4 24mg', 'NEXUS-4 24 mg', 'NEXUS424mg'])
    assert.deepEqual(familySkus(q), ['NEXUS-4-24MG'], q);
  for (const q of ['NEXUS4 4mg', 'NEXUS 5', 'NEXUS3', 'Unknown 24', 'Unknown 4']) assert.deepEqual(familySkus(q), [], q);
});
test('SS-31 identity is not parsed as a 31 mg dose or numeric fuzzy prefix', () => {
  for (const q of ['SS-31', 'SS31', 'SS 31', 'SS31 10mg', 'SS3110mg']) assert.deepEqual(familySkus(q), ['SS-31-10MG'], q);
  for (const q of ['SS31 31mg', 'SS-32', 'SS3']) assert.deepEqual(familySkus(q), [], q);
});
test('LL-37 retains 37 as identity and 5 mg as the exact separate dose', () => {
  for (const q of ['LL-37', 'LL37', 'LL 37', 'LL37 5mg', 'LL-37 5 mg', 'LL375mg']) assert.deepEqual(familySkus(q), ['LL37-5MG'], q);
  for (const q of ['LL37 37mg', 'LL37 10mg', 'LL38']) assert.deepEqual(familySkus(q), [], q);
});
test('B7-33 and CBL-514 exact identities work when available, never exposing unavailable stock', () => {
  const rows = [candidate('B7-33 (10 mg)', 'B7-33-10MG', '10 mg'), candidate('CBL-514 (20 mg)', 'CBL-514-20MG', '20 mg')];
  for (const q of ['B7-33', 'B733', 'B7 33', 'B733 10mg']) assert.deepEqual(familySkus(q, rows), ['B7-33-10MG'], q);
  for (const q of ['CBL-514', 'CBL514', 'CBL 514', 'CBL514 20mg']) assert.deepEqual(familySkus(q, rows), ['CBL-514-20MG'], q);
  for (const q of ['B734', 'B733 33mg', 'CBL515', 'CBL514 514mg']) assert.deepEqual(familySkus(q, rows), [], q);
  for (const q of ['B7-33', 'CBL-514']) assert.deepEqual(familySkus(q, rows.map(c => ({ ...c, stock: 0, available: false }))), [], q);
});
test('IGF-1 LR3 keeps both intrinsic numeric parts across known separator variants', () => {
  for (const q of ['IGF-1 LR3', 'IGF1LR3', 'IGF 1 LR3', 'IGF-1-LR3', 'IGF1LR3 1mg']) assert.deepEqual(familySkus(q), ['IGF1-LR3-1MG'], q);
  for (const q of ['IGF-2 LR3', 'IGF1LR4', 'IGF1LR3 3mg']) assert.deepEqual(familySkus(q), [], q);
});
test('MOTS-c separator equivalents preserve all in-stock doses unless dose is explicit', () => {
  for (const q of ['MOTS-c', 'MOTSc', 'MOTS c']) assert.deepEqual(familySkus(q), ['MOTS-C-10MG', 'MOTS-C-40MG'], q);
  for (const q of ['MOTSc 40mg', 'MOTS-c 40 mg', 'MOTSc40mg']) assert.deepEqual(familySkus(q), ['MOTS-C-40MG'], q);
  assert.deepEqual(familySkus('MOTS-c 20mg'), []);
});
