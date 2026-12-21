import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import type { ShopStockPlanArticle, ShopStockPlanItem } from './shopStockPlan.js';

// No env/config load and no real DB connection, even when a production .env exists.
mock.module(new URL('./db.ts', import.meta.url).href, { namedExports: {
  getDb: async () => { throw Error('pure test must not access database'); },
} });
const { planShopStock, shopStockPlanInput } = await import('./shopStockPlan.js');
const line = (quantity: number, dosage = '10 mg', extra: Partial<ShopStockPlanItem> = {}): ShopStockPlanItem => ({
  name: 'Tirzepatide', shopProductId: 'tirzepatide', dosage, quantity, type: 'peptide', ...extra,
});
const article = (mg: number, stock: number, extra: Partial<ShopStockPlanArticle> = {}): ShopStockPlanArticle => ({
  id: mg, name: `Tirzepatide (${mg} mg)`, sku: `TIRZEPATIDE-${mg}MG`,
  shopProductId: 'tirzepatide', category: 'Vials', isActive: 1, stock, ...extra,
});

// AdrianGorski FEHLER-369-1797877649094, synthetic stock fixture only.
test('four paid + two gift 10mg, physical stock one: blocked, aggregated explanation', () => {
  const result = planShopStock([line(4), line(2, '10 mg', { isFreeGift: true })], [article(10, 1)], true);
  assert.equal(result.available, false); assert.equal(result.reservation, false);
  assert.equal(result.lines.length, 2);
  for (const item of result.lines) {
    assert.equal(item.checked, true); assert.equal(item.available, false);
    assert.equal(item.directStock, 1); assert.match(item.reason!, /Gesamtbedarf: 6.*physischer Bestand: 1/);
  }
});
test('one unit with stock one is available', () => {
  const result = planShopStock([line(1)], [article(10, 1)], true);
  assert.equal(result.available, true); assert.equal(result.lines[0].substituted, false);
});
test('two paid + one gift requires three physical units, not two', () => {
  const result = planShopStock([line(2), line(1, '10 mg', { isFreeGift: true })], [article(10, 2)], true);
  assert.deepEqual(result.lines.map(l => l.available), [true, false]);
  assert.equal(result.available, false); assert.equal(result.lines[1].directStock, 0);
  assert.match(result.lines[1].reason!, /Gesamtbedarf: 3.*physischer Bestand: 2/);
  assert.equal(planShopStock([line(2), line(1, '10 mg', { isFreeGift: true })], [article(10, 3)], true).available, true);
});
test('50mg two paid + one gift uses shared 30mg + 20mg without requiring 10mg', () => {
  const catalog = [article(50, 0), article(30, 3), article(20, 3), article(10, 0)];
  const before = structuredClone(catalog);
  const result = planShopStock([line(2, '50 mg'), line(1, '50 mg', { isFreeGift: true })], catalog, true);
  assert.equal(result.available, true); assert.deepEqual(result.lines.map(l => l.substituted), [true, true]);
  assert.deepEqual(catalog, before);
});
test('shared 50mg and directly ordered smaller variant cannot spend the same stock twice, either order', () => {
  const catalog = [article(50, 0), article(30, 1), article(20, 1)];
  for (const items of [[line(1, '50 mg'), line(1, '30 mg')], [line(1, '30 mg'), line(1, '50 mg')]]) {
    const result = planShopStock(items, catalog, true);
    assert.equal(result.available, false); assert.deepEqual(result.lines.map(l => l.available), [true, false]);
  }
});
test('separate large paid and gift positions share one substitute snapshot', () => {
  const result = planShopStock([line(2, '50 mg'), line(1, '50 mg', { isFreeGift: true })],
    [article(50, 0), article(30, 2), article(20, 2)], true);
  assert.equal(result.available, false); assert.deepEqual(result.lines.map(l => l.available), [true, false]);
});
test('10mg cannot use larger 20mg or 30mg', () => {
  assert.equal(planShopStock([line(6)], [article(10, 1), article(20, 90), article(30, 90)], true).available, false);
});
test('disabled central substitution blocks 50mg even with 30mg and 20mg', () => {
  assert.equal(planShopStock([line(1, '50 mg')], [article(50, 0), article(30, 3), article(20, 3)], false).available, false);
});
test('substitute the whole line as order.create does, not direct stock plus remainder', () => {
  assert.equal(planShopStock([line(2, '50 mg')], [article(50, 1), article(30, 1), article(20, 1)], true).available, false);
});
test('active SKU and family + dosage must be exact; unknown variants cannot borrow family stock', () => {
  const catalog = [article(10, 2), article(20, 9)];
  assert.equal(planShopStock([line(1, '10mg', { shopProductId: 'TIRZEPATIDE-10MG' })], catalog, false).available, true);
  for (const item of [line(1, '100 mg'), line(1, '20 mg', { shopProductId: 'TIRZEPATIDE-10MG' }),
    line(1, '10 mg', { shopProductId: 'other' }), line(1, '')]) {
    assert.equal(planShopStock([item], catalog, true).available, false);
  }
  assert.equal(planShopStock([line(1)], [article(10, 20, { isActive: 0 })], true).available, false);
  assert.equal(planShopStock([line(1, '50 mg')], [article(50, 0), article(30, 1, { isActive: 0 }), article(20, 1)], true).available, false);
});
test('configured inventory binding handles neutral SKU strength and rejects hidden/broken bindings', () => {
  const owner = article(20, 3, { name: 'Tirzepatide', sku: 'NEUTRAL', variants: [
    { dosage: '20 mg', sku: 'NEUTRAL', inventoryArticleId: 20 },
    { dosage: '30 mg', sku: 'TIRZEPATIDE-30MG', inventoryArticleId: 30 },
    { dosage: '50 mg', sku: 'TIRZEPATIDE-50MG', inventoryArticleId: 50 },
  ] });
  assert.equal(planShopStock([line(2, '50 mg'), line(1, '50 mg', { isFreeGift: true })],
    [owner, article(30, 3), article(50, 0)], true).available, true);
  for (const variant of [{ dosage: '20 mg', sku: 'WRONG', inventoryArticleId: 20 },
    { dosage: '20 mg', sku: 'NEUTRAL', inventoryArticleId: 20, hidden: true }]) {
    assert.equal(planShopStock([line(1, '20 mg')], [{ ...owner, variants: [variant] }], true).available, false);
  }
});
test('accessories and explicit prepared/DIY forms are unchecked and do not consume vial stock', () => {
  for (const extra of [{ type: 'accessory' as const }, { isPlugPlay: true }, { isNasalSpray: true },
    { isNasalDiySet: true }, { variant: 'Plug & Play' }, { name: 'Tirzepatide Patrone' },
    { shopProductId: 'tirzepatide-nasal-spray' }]) {
    const result = planShopStock([line(99, '10 mg', extra), line(1)], [article(10, 1)], true);
    assert.equal(result.available, true); assert.equal(result.lines[0].checked, false);
    assert.equal(result.lines[1].directStock, 1);
  }
});
test('catalogued non-vial forms are unchecked, never used as vial substitutes', () => {
  for (const extra of [{ name: 'Tirzepatide Patrone (10 mg)' }, { category: 'Kapseln / Tabletten' },
    { name: 'Tirzepatide Nasenspray (10 mg)' }, { sku: 'TIRZEPATIDE-PLUG-PLAY-10MG' }]) {
    const result = planShopStock([line(2)], [article(10, 1, extra)], true);
    assert.equal(result.lines[0].checked, false); assert.equal(result.available, true);
  }
  assert.equal(planShopStock([line(1, '50 mg')], [article(50, 0),
    article(30, 1, { name: 'Tirzepatide Patrone (30 mg)' }), article(20, 1)], true).available, false);
});
test('bounded strict input rejects malformed quantities, oversized strings/arrays and authorization data', () => {
  assert.equal(shopStockPlanInput.safeParse({ items: [line(1)] }).success, true);
  for (const items of [[], Array.from({ length: 81 }, () => line(1)),
    ...[0, -1, 1.5, 1001, Infinity, NaN].map(q => [line(q)]),
    [line(1, '10 mg', { name: 'x'.repeat(241) })], [line(1, 'x'.repeat(81))],
    [line(1, '10 mg', { shopProductId: 'x'.repeat(161) })],
    [line(1, '10 mg', { variant: 'x'.repeat(161) })], [{ ...line(1), price: 0 }],
    [{ ...line(1), isFreeGift: 'true' }], [{ ...line(1), type: 'untrusted' }]]) {
    assert.equal(shopStockPlanInput.safeParse({ items }).success, false);
  }
  assert.equal(shopStockPlanInput.safeParse({ items: [line(1)], discount: 100 }).success, false);
});
