import assert from 'node:assert/strict';
import test, { before, after, beforeEach, mock } from 'node:test';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { ENV } from './env.js';
import { closeDb } from './db.js';
import { customerRouter } from './customerRouter.js';
import { router, type Context } from './trpc.js';

const url = process.env.CONTACT_EMAIL_TEST_DATABASE_URL;
if (url !== 'postgres://contact_test@127.0.0.1:56453/postgres' || process.env.DATABASE_URL
  || process.env.DOTENV_CONFIG_PATH !== '/dev/null') throw Error('DEDICATED_CONTACT_EMAIL_DATABASE_REQUIRED');
const schema = `contact_route_${randomUUID().replaceAll('-', '')}`;
const control = new pg.Pool({ connectionString: url });
const fixture = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
const app = router({ customer: customerRouter });
let network = 0;
const caller = (role = 'admin', id = 1, username = 'admin') => app.createCaller({
  req: {} as Context['req'], res: {} as Context['res'],
  user: role === 'none' ? null : { id, username, role, name: null, email: null },
});
const correction = () => ({ customerId: 497, orderId: '369-11420', email: 'francy24@hotmail.de',
  expectedCustomerEmail: 'francy24@hotail.de', expectedOrderEmail: 'francy24@hotail.de',
  reason: 'Freigegebene Korrektur ohne Nachrichten', requestId: randomUUID() });
const rejectCode = (operation: Promise<unknown>, code: string) => assert.rejects(operation, (e: any) => e.code === code);

before(async () => {
  mock.method(globalThis, 'fetch', async () => { network++; throw Error('NETWORK_FORBIDDEN'); });
  await control.query(`CREATE SCHEMA ${schema}`);
  await fixture.query(`CREATE TABLE users(id INTEGER PRIMARY KEY,username TEXT,role TEXT);
    INSERT INTO users VALUES(1,'admin','admin'),(2,'product_manager','product_manager');
    CREATE TABLE customers(id INTEGER PRIMARY KEY,email TEXT,updated_at TIMESTAMPTZ,street TEXT);
    CREATE TABLE orders(order_id TEXT PRIMARY KEY,customer_id INTEGER,email TEXT,updated_at TIMESTAMPTZ,
      total NUMERIC,status TEXT,street TEXT);
    CREATE TABLE customer_communications(id SERIAL PRIMARY KEY,customer_id INTEGER,order_id TEXT,
      recipient_email TEXT,delivery_status TEXT,delivery_issue_resolved_at TIMESTAMPTZ,
      delivery_issue_resolution TEXT,delivery_issue_resolved_by TEXT);
    CREATE TABLE admin_change_events(id SERIAL PRIMARY KEY,actor TEXT,action TEXT,entity TEXT,entity_id TEXT,
      summary TEXT,metadata JSONB,created_at TIMESTAMPTZ DEFAULT NOW());`);
  await fixture.query(readFileSync(new URL('../drizzle/migrations/20261203_contact_email_write.sql', import.meta.url), 'utf8'));
  await closeDb();
  ENV.databaseUrl = `${url}?options=${encodeURIComponent(`-c search_path=${schema}`)}`;
  ENV.resendApiKey = '';
});
beforeEach(async () => {
  await fixture.query(`TRUNCATE customers,orders,customer_order_email_corrections;
    INSERT INTO customers VALUES(497,'francy24@hotail.de','2026-01-01','unchanged'),
      (498,'other@example.invalid','2026-01-01','other');
    INSERT INTO orders VALUES('369-11420',497,'francy24@hotail.de','2026-01-01',133,'offen','unchanged'),
      ('369-11419',497,'francy24@hotail.de','2026-01-01',20,'versendet','history');`);
});
after(async () => {
  assert.equal(network, 0);
  await closeDb(); ENV.databaseUrl = '';
  await fixture.end(); await control.query(`DROP SCHEMA ${schema} CASCADE`); await control.end();
  mock.restoreAll();
});

test('actual tRPC correction/read-back updates both emails and leaves financial/address/history unchanged', async () => {
  const c = caller();
  assert.deepEqual(await c.customer.getOrderEmailContext({ customerId: 497, orderId: '369-11420' }), {
    customerId: 497, orderId: '369-11420', customerEmail: 'francy24@hotail.de', orderEmail: 'francy24@hotail.de',
  });
  const input = correction();
  const result = await c.customer.correctOrderEmail(input);
  assert.equal(result.success, true);
  assert.deepEqual(await c.customer.getOrderEmailContext({ customerId: 497, orderId: '369-11420' }), {
    customerId: 497, orderId: '369-11420', customerEmail: 'francy24@hotmail.de', orderEmail: 'francy24@hotmail.de',
  });
  assert.deepEqual(await c.customer.correctOrderEmail(input), result);
  const rows = (await fixture.query('SELECT order_id,email,total::text,status,street FROM orders ORDER BY order_id')).rows;
  assert.deepEqual(rows, [
    { order_id: '369-11419', email: 'francy24@hotail.de', total: '20', status: 'versendet', street: 'history' },
    { order_id: '369-11420', email: 'francy24@hotmail.de', total: '133', status: 'offen', street: 'unchanged' },
  ]);
});

test('actual route rejects guests/other accounts and unready PM permission rather than role-wide escalation', async () => {
  await rejectCode(caller('none').customer.correctOrderEmail(correction()), 'UNAUTHORIZED');
  await rejectCode(caller('packing', 3, 'packer').customer.correctOrderEmail(correction()), 'FORBIDDEN');
  await rejectCode(caller('product_manager', 3, 'other').customer.getOrderEmailContext({ customerId: 497, orderId: '369-11420' }), 'FORBIDDEN');
  await rejectCode(caller('product_manager', 2, 'product_manager').customer.correctOrderEmail(correction()), 'FORBIDDEN');
  assert.equal((await fixture.query('SELECT count(*)::int n FROM customer_order_email_corrections')).rows[0].n, 0);
});

test('actual route rejects unknown financial/status/send fields and mismatched customer before writing', async () => {
  for (const patch of [{ total: 0 }, { status: 'bezahlt' }, { sendEmail: true }]) {
    await rejectCode(caller().customer.correctOrderEmail({ ...correction(), ...patch } as any), 'BAD_REQUEST');
  }
  await rejectCode(caller().customer.correctOrderEmail({ ...correction(), customerId: 498 }), 'CONFLICT');
  await assert.rejects(caller().customer.getOrderEmailContext({ customerId: 498, orderId: '369-11420' }), /Verknüpfte Bestellung nicht gefunden/);
  assert.equal((await fixture.query('SELECT email FROM orders WHERE order_id=$1', ['369-11420'])).rows[0].email, 'francy24@hotail.de');
});
