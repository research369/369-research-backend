import test from 'node:test';
import assert from 'node:assert/strict';
import { withBundleStock } from './bundleVariantStock.js';

const ten = { inventoryArticleId: 35, dosage: '10 mg', sku: '23AB10CD', price: 70 };
const twenty = { inventoryArticleId: 135, dosage: '20 mg', sku: '23AB20CD', price: 99, stock: 7 };
const master = { id: 35, name: 'Example', sku: ten.sku, shopProductId: 'example',
  variants: [ten, twenty], isActive: 1, stock: 9 };
const other = { ...master, name: 'Example (20 mg)', id: 135, sku: twenty.sku, stock: 0, variants: null };

test('only the exact stock row controls a bundle option, even if siblings or old generated SKUs have stock', () => {
  const unrelated = { ...other, id: 400, shopProductId: 'unrelated', sku: '23AB10CD-20MG', stock: 99 };
  const result = withBundleStock(master, [master, other, unrelated], 1);
  assert.deepEqual(result?.variants, [
    { ...ten, label: '10 mg', variantSku: ten.sku, inStock: true },
    { ...twenty, label: '20 mg', variantSku: twenty.sku, stock: 0, inStock: false },
  ]);
  assert.equal(twenty.stock, 7);
  const empty = { ...master, stock: 0 };
  const restocked = { ...other, stock: 2 };
  for (const quantity of [1, 2, 3]) {
    const result = withBundleStock(empty, [empty, restocked], quantity);
    assert.deepEqual(result?.variants.map(v => 'inStock' in v && v.inStock), [false, quantity <= 2]);
  }
});

test('missing, contradictory, inactive, hidden and ambiguous variants never get the master stock', () => {
  const owner = { ...master, variants: [twenty] };
  for (const candidate of [
    {...other, isActive: 0}, {...other, sku: 'STALE'}, {...other, id: 99},
    {...other, shopProductId: 'other'}, {...other, name: 'Example (30 mg)'},
  ]) assert.equal(withBundleStock(owner, [owner, {...candidate, stock: 9}], 1), null);
  for (const variants of [[twenty,twenty], [{...twenty,hidden:true}], [{...twenty,isActive:false}], [null]]) {
    const broken = { ...master, variants };
    assert.equal(withBundleStock(broken, [broken, other], 1), null);
  }
  assert.equal(withBundleStock(owner, [owner], 1), null);
});

test('fixed lines are preserved, legacy labels use the checkout resolver, and malformed entries are isolated', () => {
  assert.equal(withBundleStock(other, [other], 1), other);
  const legacy = { ...master, variants: [null, { label:'20mg', price: 99 }] };
  const row = { ...other, sku: 'EXAMPLE-20MG', stock: 1 };
  assert.deepEqual(withBundleStock(legacy, [legacy, row], 1)?.variants, [
    { label:'20mg', dosage:'20mg', price:99, sku:row.sku, variantSku:row.sku, inStock:true },
  ]);
});
