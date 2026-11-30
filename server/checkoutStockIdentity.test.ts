import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { articleVariantDosage, findOrderVariantArticles, normalizeVariantDosage } from './orderItemIdentity.js';
import { resolveSubstitution } from './substitutionService.js';
const inventory = [
  { id: 161, sku: 'TIRZEPATIDE-40mg', name: 'Tirzepatide (40mg)', shopProductId: 'tirzepatide', stock: 0, category: 'Peptide' },
  { id: 51, sku: 'TIRZEPATIDE-20mg', name: 'Tirzepatide', shopProductId: 'tirzepatide', stock: 19, category: 'Peptide' },
  { id: 23, sku: 'MOTS-C-10MG', name: 'MOTS-c (10 mg)', shopProductId: 'mots-c', stock: 45, category: 'Peptide' },
  { id: 171, sku: 'BAC-WASSER-3ML', name: 'BAC Wasser 3ml', shopProductId: 'bac-wasser-3ml', stock: 308, category: 'Zubehör' },
];
test('40mg/40 mg aliases select the exact 40 mg row; suffixless 20 mg resolves by SKU', () => {
  for (const dosage of ['40mg', '40 mg', '40 MG']) {
    assert.deepEqual(findOrderVariantArticles({ name: 'Tirzepatide', shopProductId: 'tirzepatide', dosage }, inventory).map(a => a.id), [161]);
  }
  assert.equal(articleVariantDosage(inventory[1]), '20 mg');
  assert.equal(normalizeVariantDosage('40mcg'), '40 mcg');
});
test('out-of-stock 40 mg decomposes to 2x real suffixless 20 mg without mutating input', () => {
  const before = structuredClone(inventory);
  const sub = resolveSubstitution('TIRZEPATIDE', 40, 1, inventory, inventory[0]);
  assert.equal(sub.possible, true);
  assert.deepEqual(sub.components.map(c => [c.articleId, c.quantity, c.dosageMg]), [[51, 2, 20]]);
  assert.match(sub.internalNote, /1× 40mg/);
  assert.deepEqual(inventory, before);
});
test('MOTS and free BAC resolve only their unrelated inventory, never replacement candidates', () => {
  assert.deepEqual(findOrderVariantArticles({ name: 'MOTS-c', shopProductId: 'mots-c', dosage: '10mg' }, inventory).map(a => a.id), [23]);
  assert.deepEqual(findOrderVariantArticles({ name: 'BAC Wasser', shopProductId: 'bac-wasser-3ml', dosage: '3 ml' }, inventory).map(a => a.id), [171]);
  assert.equal(resolveSubstitution('mots-c', 20, 1, inventory).components[0].articleId, 23);
});
test('wrong dosage/unit/SKU and substring family do not false-match', () => {
  for (const dosage of ['4 mg', '40 mcg', '400 mg']) {
    assert.deepEqual(findOrderVariantArticles({ name: 'Tirzepatide', shopProductId: 'tirzepatide', dosage }, inventory), []);
  }
  assert.deepEqual(findOrderVariantArticles({ name: 'Tirzepatide', shopProductId: 'TIRZEPATIDE-40mg', dosage: '20 mg' }, inventory), []);
  assert.deepEqual(findOrderVariantArticles({ name: 'MOTS', dosage: '10 mg' }, inventory), []);
});
test('uncovered stock, different form, invalid quantities and no exact mg solution fail closed', () => {
  const low = inventory.map(a => ({ ...a, stock: a.id === 51 ? 1 : a.stock }));
  assert.equal(resolveSubstitution('tirzepatide', 40, 1, low).possible, false);
  const nasal = [{ ...inventory[1], name: 'Tirzepatide Nasenspray (20 mg)', stock: 2 }];
  assert.equal(resolveSubstitution('tirzepatide', 40, 1, nasal, inventory[0]).possible, false);
  const mcg = [{ ...inventory[1], sku: 'TIRZEPATIDE-20MCG', name: 'Tirzepatide (20 mcg)', stock: 2 }];
  assert.equal(resolveSubstitution('tirzepatide', 40, 1, mcg).possible, false);
  assert.equal(resolveSubstitution('tirzepatide', 40, Infinity, inventory).possible, false);
  assert.equal(resolveSubstitution('tirzepatide', 40, -1, inventory).possible, false);
  assert.equal(resolveSubstitution('tirzepatide', 30, 1, inventory).possible, false);
});
test('exact non-greedy decomposition remains supported', () => {
  const candidates = [20, 15].map((dose, i) => ({ ...inventory[1], id: i + 1, sku: `SYNTH-${dose}MG`, name: `Synthetic (${dose} mg)`, stock: 2 }));
  assert.deepEqual(resolveSubstitution('tirzepatide', 30, 1, candidates).components.map(c => [c.dosageMg, c.quantity]), [[15, 2]]);
});
test('canonical checkout reserves shared stock and validates locked aggregate BEFORE any movement', () => {
  const source = readFileSync(new URL('./orderRouter.ts', import.meta.url), 'utf8');
  assert.match(source, /availableForPlan\.find\(a => a\.id === c\.articleId\)!\.stock -= c\.quantity/);
  const guard = source.indexOf('for (const [id, quantity] of demand)');
  const firstMovement = source.indexOf('await applyStockMovement(db,', source.indexOf('const availableForPlan'));
  assert(guard > 0 && guard < firstMovement);
  assert.match(source, /a\.stock < quantity\) throw Error\('ORDER_STOCK_DEMAND_NOT_COVERED'\)/);
  assert.match(source, /checkoutIdempotencyKey: checkoutIdempotencyKey \|\| null/);
});
