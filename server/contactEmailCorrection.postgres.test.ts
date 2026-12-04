import assert from 'node:assert/strict';
import test, { before, after, beforeEach } from 'node:test';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import {
  assertContactEmailCorrectionCapability, correctCustomerOrderEmail,
  type ContactEmailCorrectionInput,
} from './contactEmailCorrectionService.js';

// Dedicated local disposable PostgreSQL only: never silently skip or use ENV DB.
const url = process.env.CONTACT_EMAIL_TEST_DATABASE_URL;
if (url !== 'postgres://contact_test@127.0.0.1:56453/postgres'
  || process.env.DATABASE_URL || process.env.RAILWAY_DB_URL
  || process.env.DOTENV_CONFIG_PATH !== '/dev/null') throw Error('DEDICATED_CONTACT_EMAIL_DATABASE_REQUIRED');
const schema = `contact_email_${randomUUID().replaceAll('-', '')}`;
const control = new pg.Pool({ connectionString: url });
const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 12 });
const migration = readFileSync(new URL('../drizzle/migrations/20261203_contact_email_write.sql', import.meta.url), 'utf8');
const actor = { id: 2, username: 'product_manager' };
const principal = { ...actor, role: 'product_manager' };
const input = (patch: Partial<ContactEmailCorrectionInput> = {}): ContactEmailCorrectionInput => ({
  customerId: 497, orderId: '369-11420', email: 'francy24@hotmail.de',
  expectedCustomerEmail: 'francy24@hotail.de', expectedOrderEmail: 'francy24@hotail.de',
  reason: 'Pakko: explizite Kontaktkorrektur, KEIN weiterer Versand', requestId: randomUUID(), ...patch,
});
const run = (value = input(), who = actor) => correctCustomerOrderEmail(value, who, pool);
const auth = (user: any = principal, ready = true) => assertContactEmailCorrectionCapability(user, { pool, isSchemaReady: () => ready });
const rejectsCode = (operation: Promise<unknown>, code: string) => assert.rejects(operation, (e: any) => e.code === code);
const snapshot = async () => ({
  customers: (await pool.query('SELECT * FROM customers ORDER BY id')).rows,
  orders: (await pool.query('SELECT * FROM orders ORDER BY order_id')).rows,
  mail: (await pool.query('SELECT * FROM customer_communications ORDER BY id')).rows,
});

before(async () => {
  await control.query(`CREATE SCHEMA ${schema}`);
  await pool.query(`CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT, role TEXT);
    INSERT INTO users VALUES(2,'product_manager','product_manager'),(3,'other','product_manager');
    CREATE TABLE customers(id INTEGER PRIMARY KEY, email VARCHAR(320), updated_at TIMESTAMPTZ, name TEXT, phone TEXT, street TEXT, tags TEXT);
    CREATE TABLE orders(order_id VARCHAR(32) PRIMARY KEY, customer_id INTEGER, email VARCHAR(320), updated_at TIMESTAMPTZ,
      status TEXT, total NUMERIC, paid_at TIMESTAMPTZ, tracking_number TEXT, street TEXT, stock INTEGER);
    CREATE TABLE customer_communications(id INTEGER PRIMARY KEY, customer_id INTEGER, order_id TEXT,
      recipient_email TEXT, delivery_status TEXT, delivery_issue_resolved_at TIMESTAMPTZ,
      delivery_issue_resolution TEXT, delivery_issue_resolved_by TEXT, body TEXT);
    CREATE TABLE operations_account_capability_grants(user_id INTEGER, capability TEXT CHECK(capability='operations_read'));
    INSERT INTO operations_account_capability_grants VALUES(2,'operations_read');`);
  await pool.query(migration);
});
beforeEach(async () => {
  await pool.query(`DROP TRIGGER IF EXISTS fail_receipt ON customer_order_email_corrections;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
    TRUNCATE customers,orders,customer_order_email_corrections,customer_communications;
    UPDATE users SET username='product_manager',role='product_manager' WHERE id=2;
    UPDATE operations_contact_email_grants SET revoked_at=NULL;
    INSERT INTO customers VALUES(497,'francy24@hotail.de','2026-01-01','Francy','555','Original address','vip'),
      (498,'francy24@hotmail.de','2026-01-01','Other','999','Other address','other');
    INSERT INTO orders(order_id,customer_id,email,updated_at,status,total,paid_at,tracking_number,street,stock)
      VALUES('369-11420',497,'francy24@hotail.de','2026-01-01','zugestellt',199.95,'2026-01-01','DELIVERED','Original address',7),
      ('369-11419',497,'francy24@hotail.de','2026-01-01','zugestellt',9.95,'2026-01-01','KEEP','Historical address',4),
      ('369-11421',498,'other@example.invalid','2026-01-01','bezahlt',10.00,'2026-01-01',NULL,'Other address',2);
    INSERT INTO customer_communications VALUES
      (1,497,'369-11420','francy24@hotail.de','delayed',NULL,NULL,NULL,'original sent mail'),
      (2,497,'369-11420','francy24@hotmail.de','delivered',NULL,NULL,NULL,'already delivered resend'),
      (3,497,'369-11419','francy24@hotail.de','delayed',NULL,NULL,NULL,'other order'),
      (4,497,'369-11420','unknown@example.invalid','bounced',NULL,NULL,NULL,'unknown recipient'),
      (5,497,'369-11420','francy24@hotail.de','failed','2026-01-02','already resolved','old-actor','preserved resolved'),
      (6,497,'369-11420','francy24@hotail.de','suppressed',NULL,NULL,NULL,'original body');`);
});
after(async () => {
  await pool.end();
  await control.query(`DROP SCHEMA ${schema} CASCADE`);
  await control.end();
});

test('migration grants only existing exact account, preserves revocation and old capability constraint', async () => {
  const grants = (await pool.query('SELECT * FROM operations_contact_email_grants')).rows;
  assert.equal(grants.length, 1); assert.equal(grants[0].user_id, 2);
  await pool.query("UPDATE operations_contact_email_grants SET revoked_at='2026-12-03',grant_reason='keep original revoke'");
  const revoked = (await pool.query('SELECT * FROM operations_contact_email_grants')).rows;
  await pool.query(migration); await pool.query(migration);
  assert.deepEqual((await pool.query('SELECT * FROM operations_contact_email_grants')).rows, revoked);
  await rejectsCode(auth(), 'FORBIDDEN');
  await assert.rejects(pool.query("INSERT INTO operations_account_capability_grants VALUES(2,'contact_email_write')"), /check constraint/);
  await assert.rejects(pool.query("INSERT INTO operations_contact_email_grants(user_id,username,required_role,grant_reason) VALUES(3,'product_manager','product_manager','forbidden')"), /check constraint/);
});

test('authorization rejects null/wrong id/name/role/readiness and joins current unrevoked DB account', async () => {
  await rejectsCode(auth(null), 'UNAUTHORIZED');
  for (const p of [{ ...principal, id: 3 }, { ...principal, username: 'other' },
    { ...principal, role: 'packing' }, { ...principal, role: 'user' }]) await rejectsCode(auth(p), 'FORBIDDEN');
  await rejectsCode(auth(principal, false), 'FORBIDDEN');
  await auth();
  await pool.query("UPDATE users SET username='renamed' WHERE id=2");
  await rejectsCode(auth(), 'FORBIDDEN');
  await pool.query("UPDATE users SET username='product_manager',role='packing' WHERE id=2");
  await rejectsCode(auth(), 'FORBIDDEN');
  await auth({ id: 1, username: 'admin', role: 'admin' }, false);
  await pool.query('DELETE FROM operations_contact_email_grants');
  await rejectsCode(auth(), 'FORBIDDEN');
  await pool.query("UPDATE users SET role='product_manager' WHERE id=2");
  await pool.query(migration);
});

test('delivered-order correction updates only exact customer/target email and timestamps; mail history untouched', async () => {
  const before = await snapshot();
  const value = input();
  const result = await run(value);
  assert.deepEqual(result, { success: true, customerId: 497, orderId: '369-11420', email: value.email, unchanged: false, deliveryIssuesResolved: 2 });
  const after = await snapshot();
  const strip = (row: any) => { const { email, updated_at, ...rest } = row; return rest; };
  assert.deepEqual(after.customers.map(strip), before.customers.map(strip));
  assert.deepEqual(after.orders.map(strip), before.orders.map(strip));
  assert.equal(after.customers[0].email, value.email);
  assert.equal(after.orders.find(o => o.order_id === value.orderId)!.email, value.email);
  assert.deepEqual(after.customers[1], before.customers[1]);
  assert.deepEqual(after.orders.filter(o => o.order_id !== value.orderId), before.orders.filter(o => o.order_id !== value.orderId));
  const mailImmutable = (row: any) => { const { delivery_issue_resolved_at, delivery_issue_resolution, delivery_issue_resolved_by, ...rest } = row; return rest; };
  assert.deepEqual(after.mail.map(mailImmutable), before.mail.map(mailImmutable));
  assert.equal(after.mail.find(m => m.id === 1)!.delivery_issue_resolved_by, actor.username);
  assert.equal(after.mail.find(m => m.id === 1)!.delivery_issue_resolution, value.reason);
  assert.equal(after.mail.find(m => m.id === 6)!.delivery_issue_resolved_by, actor.username);
  assert.equal(after.mail.find(m => m.id === 3)!.delivery_issue_resolved_at, null);
  assert.equal(after.mail.find(m => m.id === 4)!.delivery_issue_resolved_at, null);
  assert.equal(after.mail.find(m => m.id === 5)!.delivery_issue_resolved_by, 'old-actor');
  const receipt = (await pool.query('SELECT * FROM customer_order_email_corrections')).rows[0];
  assert.equal(receipt.old_customer_email, value.expectedCustomerEmail);
  assert.equal(receipt.old_order_email, value.expectedOrderEmail);
  assert.equal(receipt.new_email, value.email); assert.equal(receipt.actor_id, actor.id);
  assert.deepEqual(receipt.result, result);
});

test('customer-order mismatch and stale customer/order expectations reject without any mutation', async () => {
  const before = await snapshot();
  for (const patch of [{ customerId: 498 }, { expectedCustomerEmail: null },
    { expectedOrderEmail: null }, { expectedCustomerEmail: '' }, { expectedOrderEmail: 'stale@example.invalid' }]) {
    await rejectsCode(run(input(patch)), 'CONFLICT');
    assert.deepEqual(await snapshot(), before);
  }
  await rejectsCode(run(input({ customerId: 999 })), 'NOT_FOUND');
  await rejectsCode(run(input({ orderId: 'missing' })), 'NOT_FOUND');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM customer_order_email_corrections')).rows[0].n, 0);
});

test('replay returns original deterministic result before stale checks; changed payload or actor conflicts', async () => {
  const value = input(); const first = await run(value);
  await pool.query("UPDATE customers SET email='subsequent@example.invalid' WHERE id=497");
  const current = await snapshot();
  assert.deepEqual(await run(value), first);
  assert.deepEqual(await snapshot(), current);
  await rejectsCode(run({ ...value, email: 'different@example.invalid' }), 'CONFLICT');
  await rejectsCode(run({ ...value, reason: 'different reason' }), 'CONFLICT');
  await rejectsCode(run(value, { id: 1, username: 'admin' }), 'CONFLICT');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM customer_order_email_corrections')).rows[0].n, 1);
});

test('concurrent duplicate request commits exactly once; competing stale request cannot overwrite', async () => {
  const value = input();
  const results = await Promise.all(Array.from({ length: 8 }, () => run(value)));
  for (const result of results) assert.deepEqual(result, results[0]);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM customer_order_email_corrections')).rows[0].n, 1);
  await rejectsCode(run(input({ email: 'competing@example.invalid' })), 'CONFLICT');
  const receipt = (await pool.query('SELECT result FROM customer_order_email_corrections')).rows[0];
  assert.deepEqual(receipt.result, results[0]);
});

test('new unchanged request resolves a later obsolete incident using committed ledger proof', async () => {
  const first = await run();
  assert.equal(first.deliveryIssuesResolved, 2);
  await pool.query(`INSERT INTO customer_communications
    VALUES(7,497,'369-11420','francy24@hotail.de','bounced',NULL,NULL,NULL,'late original')`);
  const replay = await run(input({
    expectedCustomerEmail: 'francy24@hotmail.de', expectedOrderEmail: 'francy24@hotmail.de',
    requestId: randomUUID(),
  }));
  assert.deepEqual(replay, { success: true, customerId: 497, orderId: '369-11420',
    email: 'francy24@hotmail.de', unchanged: false, deliveryIssuesResolved: 1 });
  assert.equal((await pool.query('SELECT delivery_issue_resolved_by FROM customer_communications WHERE id=7')).rows[0].delivery_issue_resolved_by, actor.username);
});

test('receipt-write failure rolls both customer and order updates back', async () => {
  await pool.query(`CREATE OR REPLACE FUNCTION reject_email_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'isolated receipt failure'; END $$;
    CREATE TRIGGER fail_receipt BEFORE INSERT ON customer_order_email_corrections FOR EACH ROW EXECUTE FUNCTION reject_email_receipt();`);
  const before = await snapshot();
  await assert.rejects(run(), /isolated receipt failure/);
  assert.deepEqual(await snapshot(), before);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM customer_order_email_corrections')).rows[0].n, 0);
});

test('null and empty expectations compare exactly; unchanged correction leaves timestamps unchanged', async () => {
  await pool.query("UPDATE customers SET email=NULL WHERE id=497; UPDATE orders SET email='' WHERE order_id='369-11420'");
  await rejectsCode(run(input({ expectedCustomerEmail: '', expectedOrderEmail: null })), 'CONFLICT');
  const result = await run(input({ expectedCustomerEmail: null, expectedOrderEmail: '' }));
  assert.equal(result.unchanged, false);
  const before = await snapshot();
  const unchanged = await run(input({ expectedCustomerEmail: 'francy24@hotmail.de', expectedOrderEmail: 'francy24@hotmail.de' }));
  assert.equal(unchanged.unchanged, true);
  assert.deepEqual(await snapshot(), before);
});

test('legacy order schema without updated_at is supported without adding any schema', async () => {
  await pool.query('ALTER TABLE orders DROP COLUMN updated_at');
  await run();
  assert.equal((await pool.query("SELECT email FROM orders WHERE order_id='369-11420'")).rows[0].email, 'francy24@hotmail.de');
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM pg_attribute
    WHERE attrelid='orders'::regclass AND attname='updated_at' AND NOT attisdropped`)).rows[0].n, 0);
});

test('service validates strict input and actor before any SQL mutation', async () => {
  const before = await snapshot();
  await rejectsCode(run(input({ email: 'not-an-email' })), 'BAD_REQUEST');
  await rejectsCode(run({ ...input(), sendEmail: true } as any), 'BAD_REQUEST');
  await rejectsCode(run(input(), { id: 0, username: 'invalid' }), 'BAD_REQUEST');
  assert.deepEqual(await snapshot(), before);
  assert.equal((await run(input({ reason: 'x' }))).success, true);
});
