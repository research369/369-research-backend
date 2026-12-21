import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveSubstitution } from './substitutionService.js';

const variants = [
  { label: '10 mg', sku: 'NEUTRAL-10', inventoryArticleId: 136, isActive: true },
  { label: '20 mg', sku: 'NEUTRAL-MASTER', inventoryArticleId: 51, isActive: true },
  { label: '30 mg', sku: 'NEUTRAL-30', inventoryArticleId: 183, isActive: true },
  { label: '50 mg', sku: 'NEUTRAL-50', inventoryArticleId: 160, isActive: true },
];
function inventory(ten = 2) {
  return [
    { id: 51, name: 'Tirzepatide', sku: 'NEUTRAL-MASTER', stock: 8, shopProductId: 'tirzepatide', category: 'GLP-1', isActive: 1, variants },
    { id: 183, name: 'Tirzepatide (30 mg)', sku: 'NEUTRAL-30', stock: 4, shopProductId: 'tirzepatide', category: 'GLP-1', isActive: 1 },
    { id: 136, name: 'Tirzepatide (10 mg)', sku: 'NEUTRAL-10', stock: ten, shopProductId: 'tirzepatide', category: 'GLP-1', isActive: 1 },
    { id: 160, name: 'Tirzepatide (50 mg)', sku: 'NEUTRAL-50', stock: 0, shopProductId: 'tirzepatide', category: 'GLP-1', isActive: 1 },
  ];
}

test('canonical substitution: 50 mg uses 30 + mapped neutral-master 20, not scarce 10 mg stock', () => {
  const catalog = inventory(); const before = structuredClone(catalog);
  const result = resolveSubstitution('TIRZEPATIDE', 50, 1, catalog);
  assert.equal(result.possible, true);
  assert.deepEqual(result.components.map(c => [c.articleId, c.quantity, c.dosageMg]), [[183, 1, 30], [51, 1, 20]]);
  assert.deepEqual(catalog, before);
});

test('canonical substitution: paid two and free one both fit the same real inventory snapshot', () => {
  for (const ten of [0, 2]) {
    const catalog = inventory(ten);
    for (const quantity of [2, 1]) {
      const result = resolveSubstitution('tirzepatide', 50, quantity, catalog);
      assert.equal(result.possible, true);
      assert.equal(result.components.reduce((mg, c) => mg + c.quantity * c.dosageMg, 0), 50 * quantity);
      for (const component of result.components) {
        const row = catalog.find(a => a.id === component.articleId)!;
        assert(row.stock >= component.quantity); row.stock -= component.quantity;
      }
    }
    assert(catalog.every(a => a.stock >= 0));
  }
});

test('canonical substitution: a neutral child can be identified through its canonical family owner', () => {
  const catalog = inventory(0);
  catalog[0].name = 'Tirzepatide (20 mg)';
  catalog[1].name = 'Tirzepatide';
  assert.deepEqual(resolveSubstitution('tirzepatide', 50, 1, catalog).components.map(c => [c.articleId, c.dosageMg]), [[183, 30], [51, 20]]);
});

test('canonical substitution: invalid or disabled bindings do not invent a neutral-master strength', () => {
  for (const replacement of [
    { ...variants[1], sku: 'WRONG' }, { ...variants[1], inventoryArticleId: 999 },
    { ...variants[1], hidden: true }, { ...variants[1], isActive: false },
    { ...variants[1], label: '20 mcg' }, { ...variants[1], inventoryArticleId: 0 },
  ]) {
    const catalog = inventory(0);
    catalog[0].variants = [variants[0], replacement, variants[2], variants[3]];
    assert.equal(resolveSubstitution('tirzepatide', 50, 1, catalog).possible, false);
  }
  const duplicate = inventory(0); duplicate[0].variants = [...variants, variants[1]];
  assert.equal(resolveSubstitution('tirzepatide', 50, 1, duplicate).possible, false);
});

test('canonical substitution: conflicting strengths for the same neutral stock row stay unavailable', () => {
  const catalog = inventory(0);
  catalog[0].variants = [variants[1], { ...variants[1], label: '10 mg' }];
  assert.equal(resolveSubstitution('tirzepatide', 50, 1, catalog).possible, false);
});

test('canonical substitution: other families, prepared forms and insufficient inventory are not borrowed', () => {
  const other = inventory(0); other[0].shopProductId = 'other';
  assert.equal(resolveSubstitution('tirzepatide', 50, 1, other).possible, false);
  const prepared = inventory(0); prepared[0].name = 'Tirzepatide Patrone';
  assert.equal(resolveSubstitution('tirzepatide', 50, 1, prepared).possible, false);
  const catalog = inventory();
  assert.equal(resolveSubstitution('tirzepatide', 50, 7, catalog).possible, false);
});
