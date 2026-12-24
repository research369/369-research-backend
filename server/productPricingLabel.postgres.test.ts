import assert from 'node:assert/strict';
import test, { before, after, beforeEach, mock } from 'node:test';
import { readFileSync, realpathSync } from 'node:fs';
import { Socket } from 'node:net';
import pg from 'pg';

const socket = process.env.ACETYL_TEST_PG_SOCKET;
if (!socket || !/^\/tmp\/369-acetyl-pricing\.[A-Za-z0-9]+\/socket$/.test(socket)
  || realpathSync(socket) !== socket || process.env.DATABASE_URL || process.env.RAILWAY_DB_URL
  || process.env.DOTENV_CONFIG_PATH !== '/dev/null' || process.env.ACETYL_TEST_SANITIZED !== '1') {
  throw Error('DEDICATED_SECRET_FREE_ACETYL_FIXTURE_REQUIRED');
}
const port = 55465, pgSocket = `${socket}/.s.PGSQL.${port}`;
const ddl = readFileSync(`${socket}/../schema.sql`, 'utf8');
const pool = new pg.Pool({ host: socket, port, user: 'acetyl_local', database: 'acetyl_local', max: 4 });
const manager = { id: 2, username: 'local_product_manager', role: 'product_manager', name: null, email: null };
let app: any, pricing: typeof import('./kwkCheckoutPricing.js');
let networkCalls = 0, blockedSockets = 0, forbiddenQueries = 0;
const caller = (user: any = manager) => app.createCaller({ req: { headers: {} }, res: {}, user });
const row = async (id = 296) => (await pool.query('SELECT * FROM articles WHERE id=$1', [id])).rows[0];
const audits = async () => (await pool.query('SELECT * FROM product_audit_log ORDER BY id')).rows;
const snapshot = async () => ({ articles: (await pool.query('SELECT * FROM articles ORDER BY id')).rows, audits: await audits() });
const catalog = (rows: any[]) => rows.map(a => ({ ...a, shopProductId: a.shop_product_id, sellingPrice: a.selling_price,
  salePrice: a.sale_price, shopVisible: a.shop_visible, isActive: a.is_active }));

before(async () => {
  mock.method(globalThis, 'fetch', async () => { networkCalls++; throw Error('HTTP_FORBIDDEN'); });
  const connect = Socket.prototype.connect;
  mock.method(Socket.prototype, 'connect', function (this: Socket, ...args: any[]) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const path = typeof first === 'string' ? first : first?.path;
    if (path !== pgSocket) { blockedSockets++; throw Error('NON_FIXTURE_SOCKET_FORBIDDEN'); }
    return Reflect.apply(connect, this, args);
  } as any);
  const query = pg.Client.prototype.query;
  mock.method(pg.Client.prototype, 'query', function (this: pg.Client, ...args: any[]) {
    const statement = typeof args[0] === 'string' ? args[0] : args[0]?.text ?? '';
    if (statement !== ddl && /\b(?:orders|order_items|payments|payment_transactions|invoices|customers|users|stock_history)\b/i.test(statement)) {
      forbiddenQueries++; throw Error('NON_PRODUCT_TABLE_FORBIDDEN');
    }
    return Reflect.apply(query, this, args);
  } as any);
  const { ENV } = await import('./env.js');
  for (const key of Object.keys(ENV)) if (/key|password|secret/i.test(key)) (ENV as any)[key] = '';
  await (await import('./db.js')).closeDb();
  ENV.databaseUrl = `postgresql://acetyl_local@localhost:${port}/acetyl_local?host=${encodeURIComponent(socket!)}`;
  const [{ router }, { productAdminRouter }, { articleRouter }] = await Promise.all([
    import('./trpc.js'), import('./productAdminRouter.js'), import('./articleRouter.js'),
  ]);
  app = router({ productAdmin: productAdminRouter, article: articleRouter });
  pricing = await import('./kwkCheckoutPricing.js');
  assert.deepEqual((await pool.query("SELECT current_user,current_database(),inet_server_addr() AS address,current_setting('listen_addresses') AS listening")).rows[0],
    { current_user: 'acetyl_local', current_database: 'acetyl_local', address: null, listening: '' });
});
beforeEach(async () => {
  await pool.query('TRUNCATE product_audit_log,articles RESTART IDENTITY CASCADE');
  // All catalog values are synthetic. Only the requested identifiers and prices model the contract.
  await pool.query(`INSERT INTO articles(id,sku,name,shop_product_id,selling_price,sale_price,sale_price_label,stock,is_active,shop_visible,category,categories,variants) VALUES
    (296,'LOCAL-CEREVIA','CEREVIA (10 mg)','cerevia',150,NULL,NULL,8,1,1,'Vials','["Vials"]','[]'),
    (294,'63EF10GH','N-Acetyl Selank Amidate (10 mg)','n-acetyl-selank-amidate',55,NULL,NULL,4,1,1,'Cognitive & Neuroprotective','["Cognitive & Neuroprotective","Nasensprays"]','[]'),
    (295,'64EF10GH','N-Acetyl Semax Amidate (10 mg)','n-acetyl-semax-amidate',55,NULL,NULL,16,1,1,'Cognitive & Neuroprotective','["Cognitive & Neuroprotective","Nasensprays"]','[]'),
    (111,'LOCAL-BAC-10ML','BAC Wasser (10 ml)','bac-wasser',10,NULL,NULL,20,1,1,'Zubehör','["Zubehör"]','[]'),
    (900,'LOCAL-OTHER','Unrelated offer (10 mg)','local-other',80,60,'Existing offer',12,1,1,'Vials','["Vials"]','[]')`);
});
after(async () => {
  try {
    assert.equal(networkCalls, 0); assert.equal(blockedSockets, 0); assert.equal(forbiddenQueries, 0);
    console.log(`Acetyl isolation: HTTP=${networkCalls}; nonfixture sockets=${blockedSockets}; non-product queries=${forbiddenQueries}; fresh unix-only PostgreSQL.`);
  } finally {
    await (await import('./db.js')).closeDb();
    (await import('./env.js')).ENV.databaseUrl = '';
    await pool.end(); mock.restoreAll();
  }
});

test('CEREVIA retains regular150; sale120/intro label persist to the real column with exact audit and rollback', async () => {
  const before = await snapshot();
  assert.equal((await pool.query("SELECT count(*)::int n FROM information_schema.columns WHERE table_name='articles' AND column_name='sale_active'")).rows[0].n, 0);
  const result = await caller().productAdmin.updatePricing({ shopProductId: 'cerevia', salePrice: 120, salePriceLabel: 'Einführungspreis' });
  assert.deepEqual(result, { success: true, articleId: 296 });
  const updated = await row();
  assert.deepEqual(updated, { ...before.articles.find(a => a.id === 296), sale_price: '120.00', sale_price_label: 'Einführungspreis' });
  const log = (await audits())[0];
  assert.equal(log.action, 'UPDATE_PRICING'); assert.equal(log.article_id, 296);
  assert.equal(log.changed_by, 'product_manager');
  assert.deepEqual(JSON.parse(log.old_value), { sellingPrice: '150.00', salePrice: null, salePriceLabel: null });
  assert.deepEqual(JSON.parse(log.new_value), { salePrice: '120', salePriceLabel: 'Einführungspreis' });
  assert.deepEqual(log.rollback_data, { sellingPrice: '150.00', salePrice: null, salePriceLabel: null });
  assert(!Object.hasOwn(JSON.parse(log.new_value), 'saleActive'));
  assert.deepEqual((await snapshot()).articles.filter(a => a.id !== 296), before.articles.filter(a => a.id !== 296));
  const publicProduct = (await caller(null).article.shopProducts()).find((p: any) => p.id === 'cerevia');
  assert.equal(publicProduct.price, 150); assert.equal(publicProduct.salePrice, 120); assert.equal(publicProduct.salePriceLabel, 'Einführungspreis');
  const detail = await caller(null).article.shopArticle({ shopProductId: 'cerevia' });
  assert.equal(detail.sellingPrice, 150); assert.equal(detail.salePrice, 120); assert.equal(detail.salePriceLabel, 'Einführungspreis');
  assert.equal(pricing.resolveAuthoritativeItemPrice({ shopProductId: 'cerevia', price: 1, quantity: 1, dosage: '10 mg' }, catalog((await snapshot()).articles)), 120);
  const rollback = await caller().productAdmin.rollback({ auditLogId: log.id });
  assert(rollback.restoredFields.includes('salePriceLabel'));
  assert.deepEqual((await snapshot()).articles, before.articles);
  assert.equal((await audits())[1].action, 'ROLLBACK');
});

test('label is optional, nullable, string max100; invalid values reject without product/audit writes', async () => {
  for (const salePriceLabel of ['x'.repeat(101), 1, true, {}, []]) {
    const before = await snapshot();
    await assert.rejects(caller().productAdmin.updatePricing({ shopProductId: 'cerevia', salePrice: 120, salePriceLabel }), (e: any) => e.code === 'BAD_REQUEST');
    assert.deepEqual(await snapshot(), before);
  }
  for (const salePriceLabel of ['x'.repeat(100), '', 'Einführungspreis', null]) {
    await caller().productAdmin.updatePricing({ shopProductId: 'cerevia', salePriceLabel });
    assert.equal((await row()).sale_price_label, salePriceLabel);
    assert.equal((await row()).selling_price, '150.00'); assert.equal((await row()).sale_price, null);
  }
});

test('omitting label preserves existing offer label; null clears it and rollback restores it', async () => {
  const before = await row(900);
  await caller().productAdmin.updatePricing({ shopProductId: 'local-other', salePrice: 50 });
  assert.deepEqual(await row(900), { ...before, sale_price: '50.00' });
  assert.deepEqual(JSON.parse((await audits())[0].new_value), { salePrice: '50' });
  await caller().productAdmin.updatePricing({ shopProductId: 'local-other', salePriceLabel: null });
  assert.equal((await row(900)).sale_price_label, null);
  assert.equal((await row(900)).sale_price, '50.00');
  const log = (await audits())[1];
  assert.equal(log.rollback_data.salePriceLabel, 'Existing offer');
  await caller().productAdmin.rollback({ auditLogId: log.id });
  assert.equal((await row(900)).sale_price_label, 'Existing offer');
  assert.equal((await row(900)).sale_price, '50.00');
});

test('existing selling/sale validation, no-op and finalized-draft family guard are unchanged', async () => {
  for (const payload of [{ salePrice: 150 }, { salePrice: 151 }, { sellingPrice: -1 }, { sellingPrice: 10000 }, { salePrice: -1 }, { salePrice: 10000 }]) {
    const before = await snapshot();
    await assert.rejects(caller().productAdmin.updatePricing({ shopProductId: 'cerevia', salePriceLabel: 'Einführungspreis', ...payload }));
    assert.deepEqual(await snapshot(), before);
  }
  const before = await snapshot();
  assert.deepEqual(await caller().productAdmin.updatePricing({ shopProductId: 'cerevia' }), { success: true, message: 'Keine Änderungen' });
  assert.deepEqual(await snapshot(), before);
  await caller().productAdmin.updatePricing({ shopProductId: 'cerevia', sellingPrice: 150, salePrice: 120, salePriceLabel: 'Einführungspreis' });
  assert.equal((await row()).selling_price, '150.00');
  await caller().productAdmin.updatePricing({ shopProductId: 'cerevia', salePrice: null });
  assert.equal((await row()).sale_price, null); assert.equal((await row()).sale_price_label, 'Einführungspreis');
  await pool.query(`UPDATE articles SET variants='[{"publicationStatus":"finalized-draft"}]' WHERE id=296`);
  const guarded = await snapshot();
  await assert.rejects(caller().productAdmin.updatePricing({ shopProductId: 'cerevia', salePriceLabel: 'Blocked' }), /atomaren Preisvertrag/);
  assert.deepEqual(await snapshot(), guarded);
});

test('authentication/role guards and unrelated price resolver offers are unchanged', async () => {
  const before = await snapshot();
  for (const user of [null, { ...manager, role: 'packing' }, { ...manager, role: 'user' }]) {
    await assert.rejects(caller(user).productAdmin.updatePricing({ shopProductId: 'cerevia', salePrice: 120, salePriceLabel: 'Einführungspreis' }), (e: any) => ['UNAUTHORIZED', 'FORBIDDEN'].includes(e.code));
  }
  assert.deepEqual(await snapshot(), before);
  await caller().productAdmin.updatePricing({ shopProductId: 'cerevia', salePrice: 120, salePriceLabel: 'Einführungspreis' });
  const rows = catalog((await snapshot()).articles);
  assert.equal(pricing.resolveAuthoritativeItemPrice({ shopProductId: 'local-other', price: 1, quantity: 1 }, rows), 60);
  assert.equal(pricing.resolveAuthoritativeItemPrice({ shopProductId: '63EF10GH', price: 1, quantity: 1 }, rows), 55);
  assert.equal(pricing.resolveAuthoritativeItemPrice({ shopProductId: '64EF10GH', price: 1, quantity: 1 }, rows), 55);
  assert.deepEqual(await row(900), before.articles.find(a => a.id === 900));
});

test('real public availability resolver exposes both exact acetyl SKUs with shared BAC demands and +7', async () => {
  const before = await snapshot(), availability = await caller(null).article.shopAvailability();
  for (const [sku, slug, stock] of [['63EF10GH', 'n-acetyl-selank-amidate', 4], ['64EF10GH', 'n-acetyl-semax-amidate', 16]] as const) {
    const selected = availability.find((a: any) => a.inventorySku === sku);
    assert.equal(selected.shopProductId, slug); assert.equal(selected.stock, stock);
    assert.deepEqual(selected.nasalDiySet, { eligible: true, inStock: true, stock, surcharge: 7,
      stockDemands: [{ sku, quantity: 1, stock }, { sku: 'LOCAL-BAC-10ML', quantity: 1, stock: 20 }] });
  }
  assert(!availability.find((a: any) => a.inventorySku === 'LOCAL-OTHER').nasalDiySet);
  assert.deepEqual(await snapshot(), before);
  await pool.query('UPDATE articles SET stock=0 WHERE id=111');
  const unavailable = await caller(null).article.shopAvailability();
  for (const sku of ['63EF10GH', '64EF10GH']) {
    const selected = unavailable.find((a: any) => a.inventorySku === sku);
    assert.equal(selected.inStock, true); assert.equal(selected.nasalDiySet.inStock, false);
    assert.equal(selected.nasalDiySet.stock, 0);
  }
});

test('rollback permits salePriceLabel but never stock, purchase price or arbitrary snapshot fields', async () => {
  const before = await row();
  await pool.query(`INSERT INTO product_audit_log(article_id,action,changed_by,rollback_data)
    VALUES(296,'LOCAL_TEST','local',$1::jsonb)`, [JSON.stringify({ salePriceLabel: 'Restored label', stock: 999, purchasePrice: '999', unknown: 'forbidden' })]);
  const result = await caller().productAdmin.rollback({ auditLogId: (await audits())[0].id });
  assert.deepEqual(result.restoredFields, ['salePriceLabel']);
  assert.deepEqual(await row(), { ...before, sale_price_label: 'Restored label' });
});

test('native Agent API registry validates then invokes canonical updatePricing without stripping the label', async () => {
  const operation = (await (await import('./externalAgentRegistry.js')).getExternalAgentRegistry()).get('productAdmin.updatePricing')!;
  assert.equal(operation.type, 'mutation'); assert.deepEqual(operation.scopes, ['catalog.write']);
  const properties = operation.inputSchema.properties as any;
  assert.equal(properties.salePriceLabel.type, 'string'); assert.equal(properties.salePriceLabel.maxLength, 100);
  assert.equal(properties.salePriceLabel.nullable, true);
  assert(!(operation.inputSchema.required as string[]).includes('salePriceLabel'));
  const input = { shopProductId: 'cerevia', salePrice: 120, salePriceLabel: 'Einführungspreis' };
  await operation.validateInput(input);
  await operation.invoke(caller(), input);
  assert.equal((await row()).selling_price, '150.00'); assert.equal((await row()).sale_price, '120.00');
  assert.equal((await row()).sale_price_label, 'Einführungspreis');
  assert.equal(JSON.parse((await audits())[0].new_value).salePriceLabel, 'Einführungspreis');
});

test('bound 10mg variants with zero inventory stay selectable identities but vial and DIY are out of stock', async () => {
  for (const [id, sku] of [[294, '63EF10GH'], [295, '64EF10GH']] as const) {
    await pool.query('UPDATE articles SET stock=0,variants=$2::jsonb WHERE id=$1', [id, JSON.stringify([
      { label: '10 mg', dosage: '10 mg', sku, inventoryArticleId: id, price: 55, stock: 0 },
    ])]);
  }
  const before = await snapshot(), availability = await caller(null).article.shopAvailability();
  for (const [id, sku, slug] of [[294, '63EF10GH', 'n-acetyl-selank-amidate'], [295, '64EF10GH', 'n-acetyl-semax-amidate']] as const) {
    const selected = availability.find((a: any) => a.inventorySku === sku);
    assert.equal(selected.shopProductId, slug); assert.equal(selected.inStock, false); assert.equal(selected.stock, 0);
    assert.equal(selected.nasalDiySet.eligible, true); assert.equal(selected.nasalDiySet.inStock, false);
    assert.equal(selected.nasalDiySet.stock, 0); assert.equal(selected.nasalDiySet.surcharge, 7);
    const detail = await caller(null).article.shopArticle({ shopProductId: slug });
    assert.equal(detail.variants[0].sku, sku); assert.equal(detail.variants[0].stock, 0);
    const request = { shopProductId: sku, name: 'Research vial', dosage: '10 mg', price: 1, quantity: 1, type: 'peptide', isNasalDiySet: true };
    const { assertNewNasalSale } = await import('./nasalSalesPolicy.js');
    const { normalizePublicCheckoutPricingOptions } = await import('./coldShippingCatalog.js');
    const rows = catalog(before.articles);
    assert.doesNotThrow(() => assertNewNasalSale([request], rows));
    assert.equal(pricing.resolveAuthoritativeItemPrice(normalizePublicCheckoutPricingOptions([request], rows)[0], rows), 62);
    const { screenshotCatalogProjection, screenshotSelection } = await import('./screenshotOrderInventory.js');
    const offers = screenshotCatalogProjection(rows), vial = offers.find(a => a.sku === sku && a.form === 'vial')!;
    assert.equal(vial.articleId, id); assert.equal(vial.available, false);
    assert.throws(() => screenshotSelection(offers, [{ sku, form: 'nasal', quantity: 1 }]), /STOCK_UNAVAILABLE/);
  }
  assert.deepEqual(await snapshot(), before);
});
