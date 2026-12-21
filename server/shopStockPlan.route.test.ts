import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { getTableName, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

// Actual articleRouter + central switch + planner; only DB/environment are mocked.
// Never opens a pool, reads .env, submits an order or contacts a provider.
const catalog = [10, 20, 30, 50].map(mg => ({ id: mg, name: `Tirzepatide (${mg} mg)`,
  sku: `TIRZEPATIDE-${mg}MG`, shopProductId: 'tirzepatide', stock: mg === 10 ? 1 : mg === 50 ? 0 : 3,
  category: 'Vials', isActive: 1, variants: null }));
let enabled = true;
let dbAvailable = true;
let dbCalls = 0;
const reads: string[] = [];
const dialect = new PgDialect();
const db = {
  select: () => ({ from: (table: any) => ({ where: async (condition: any) => {
    assert.equal(getTableName(table), 'articles');
    const query = dialect.sqlToQuery(sql`SELECT * FROM ${table} WHERE ${condition}`);
    assert.match(query.sql, /is_active.*= \$1/); assert.deepEqual(query.params, [1]);
    reads.push('full-active-catalog'); return structuredClone(catalog);
  } }) }),
  execute: async (query: any) => {
    const rendered = dialect.sqlToQuery(query);
    assert.match(rendered.sql, /^SELECT enabled FROM substitution_config WHERE id = 1 LIMIT 1$/);
    reads.push('central-substitution-switch'); return { rows: [{ enabled }] };
  },
};
mock.module(new URL('./db.ts', import.meta.url).href, { namedExports: {
  getDb: async () => { dbCalls++; return dbAvailable ? db : null; }, getPool: async () => { throw Error('pool forbidden'); },
  closeDb: async () => {}, withReadOnlyDatabase: async (work: () => unknown) => work(),
} });
mock.module(new URL('./env.ts', import.meta.url).href, { namedExports: {
  ENV: { databaseUrl: '', jwtSecret: 'synthetic-only', resendApiKey: '' },
} });
const { articleRouter } = await import('./articleRouter.js');
const caller = articleRouter.createCaller({ user: null, req: { headers: {} } as any, res: {} as any });
const item = (quantity: number, dosage = '10 mg', isFreeGift = false) => ({
  name: 'Tirzepatide', shopProductId: 'tirzepatide', dosage, quantity, type: 'peptide' as const, isFreeGift,
});

test('anonymous actual query blocks Adrian four paid + two gift with stock one, reads only', async () => {
  const before = structuredClone(catalog); reads.length = 0;
  const result = await caller.shopStockPlan({ items: [item(4), item(2, '10 mg', true)] });
  assert.equal(result.available, false); assert.equal(result.reservation, false);
  assert.match(result.lines[0].reason!, /Gesamtbedarf: 6.*physischer Bestand: 1/);
  assert.deepEqual(reads, ['full-active-catalog', 'central-substitution-switch']);
  assert.deepEqual(catalog, before);
  assert.equal(articleRouter._def.procedures.shopStockPlan._def.type, 'query');
});
test('anonymous actual query permits one unit and 50mg paid plus gift using shared 30+20', async () => {
  assert.equal((await caller.shopStockPlan({ items: [item(1)] })).available, true);
  // The required regression has no 10mg inventory; preserve central largest-first
  // whole-line substitution rather than adding a different cross-cart optimizer.
  catalog[0].stock = 0;
  try {
    const result = await caller.shopStockPlan({ items: [item(2, '50 mg'), item(1, '50 mg', true)] });
    assert.equal(result.available, true); assert.deepEqual(result.lines.map(l => l.substituted), [true, true]);
  } finally { catalog[0].stock = 1; }
});
test('actual query obeys central disabled switch rather than client-supplied availability', async () => {
  enabled = false;
  try { assert.equal((await caller.shopStockPlan({ items: [item(1, '50 mg')] })).available, false); }
  finally { enabled = true; }
});
test('actual query excludes Plug&Play from vial stock confirmations', async () => {
  const result = await caller.shopStockPlan({ items: [{ ...item(6), isPlugPlay: true }, item(1)] });
  assert.equal(result.available, true); assert.equal(result.lines[0].checked, false);
  assert.equal(result.lines[1].directStock, 1);
});
test('actual query rejects malformed, oversized or price input before any DB read', async () => {
  const before = dbCalls;
  for (const input of [{ items: [{ ...item(1), price: 0 }] }, { items: [item(0)] },
    { items: Array.from({ length: 81 }, () => item(1)) }, { items: [item(1)], discount: 100 }]) {
    await assert.rejects(caller.shopStockPlan(input as any), (error: any) => error.code === 'BAD_REQUEST');
  }
  assert.equal(dbCalls, before);
});
test('actual query fails closed when DB unavailable, no false empty success', async () => {
  dbAvailable = false;
  try { await assert.rejects(caller.shopStockPlan({ items: [item(1)] }), (error: any) => error.code === 'INTERNAL_SERVER_ERROR'); }
  finally { dbAvailable = true; }
});
