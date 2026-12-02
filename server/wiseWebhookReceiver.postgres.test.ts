import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import pg from 'pg';
import { createWisePostgresStore, createWiseReceiver, type WiseEventRecord } from './wiseWebhookReceiver.js';

const enabled = process.env.WISE_ISOLATED_POSTGRES === 'true';
function fixtureUrl() {
  const value = process.env.WISE_TEST_DATABASE_URL ?? 'postgresql://wise_fixture@127.0.0.1:55448/wise_webhook_fixture';
  const url = new URL(value);
  if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || url.port !== '55448' ||
      url.username !== 'wise_fixture' || url.pathname !== '/wise_webhook_fixture' || url.password || url.search || url.hash) throw Error('Only disposable Wise loopback fixture is allowed');
  return value;
}

test('isolated PostgreSQL: lazy table, raw durability, repeat/body identity, rollback/lock retry and no business writes', { skip: !enabled }, async () => {
  const pool = new pg.Pool({ connectionString: fixtureUrl(), max: 4, connectionTimeoutMillis: 500 });
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const subscription = '01234567-89ab-cdef-0123-456789abcdef';
  const delivery = 'f2264fe5-a0f5-4dab-a1b4-6faa87761425';
  const event = (amount = 1.23) => ({ schema_version: '4.0.0', subscription_id: subscription, event_type: 'balances#credit', sent_at: '2026-12-01T00:00:00Z', data: { resource: { type: 'balance-account', id: 146183881, profile_id: 82107617 }, currency: 'EUR', amount } });
  const signed = (value: Record<string, any>) => { const rawBody = Buffer.from(JSON.stringify(value)); return { rawBody, signature: sign('RSA-SHA256', rawBody, privateKey).toString('base64'), deliveryId: delivery }; };
  const store = createWisePostgresStore(async () => pool);
  const receive = createWiseReceiver({ publicKey, store });
  const idleSessions = async () => Number((await pool.query("SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND state LIKE 'idle in transaction%'" )).rows[0].count);
  try {
    // This guard is checked before *any* writes, even when enabled accidentally.
    assert.equal((await pool.query('SELECT current_database() AS name')).rows[0].name, 'wise_webhook_fixture');
    await pool.query('DROP TABLE IF EXISTS wise_webhook_events');
    await pool.query('CREATE TABLE IF NOT EXISTS fixture_orders(id integer PRIMARY KEY, state text); TRUNCATE fixture_orders; INSERT INTO fixture_orders VALUES(1,\'unpaid\')');
    const original = signed(event());
    assert.equal((await receive({ ...original, testNotification: 'true' })).status, 200);
    assert.equal((await pool.query("SELECT to_regclass('public.wise_webhook_events') AS name")).rows[0].name, null);
    assert.equal((await receive(original)).body.duplicate, false);
    assert.equal((await receive({ ...original, deliveryId: subscription })).body.duplicate, true);
    assert.equal((await receive(signed(event(2.34)))).body.duplicate, false); // same delivery ID, altered signed body
    const fresh = await pool.connect();
    try {
      const rows = (await fresh.query('SELECT * FROM wise_webhook_events ORDER BY received_at')).rows;
      assert.equal(rows.length, 2); assert.deepEqual(rows[0].raw_body, original.rawBody);
      assert.equal(rows[0].body_sha256, createHash('sha256').update(original.rawBody).digest('hex'));
      assert.equal(rows[0].receive_only, true); assert.equal(rows[0].signature_verified, true);
      assert.equal(rows[0].pending_details, 'awaiting_payment_details');
      assert.equal(rows[0].delivery_id, delivery); assert.equal(rows[1].delivery_id, delivery);
      const acl = (await fresh.query("SELECT coalesce(relacl::text,'') AS acl FROM pg_class WHERE oid='public.wise_webhook_events'::regclass")).rows[0].acl;
      assert.doesNotMatch(acl, /[,{]=/); // no PUBLIC grant
    } finally { fresh.release(); }
    const incoming = signed({ ...event(), event_type: 'incoming-transfer#credited', data: { incoming_transfer_id: delivery, occurred_at: '2026-12-01T00:00:00Z' } });
    assert.equal((await receive(incoming)).status, 200);
    assert.equal((await pool.query("SELECT pending_details FROM wise_webhook_events WHERE event_type='incoming-transfer#credited'")).rows[0].pending_details, 'awaiting_profile_and_payment_details');

    // Real lock_timeout -> transaction rollback -> retry succeeds, no abandoned tx.
    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN; LOCK TABLE wise_webhook_events IN ACCESS EXCLUSIVE MODE');
      const started = Date.now();
      assert.equal((await receive(signed(event(3.45)))).status, 503);
      assert.ok(Date.now() - started < 1500);
      await blocker.query('ROLLBACK');
    } finally { blocker.release(); }
    assert.equal(await idleSessions(), 0);
    assert.equal((await receive(signed(event(3.45)))).status, 200);

    // Force an actual statement failure after table creation. No partial table survives.
    await pool.query('DROP TABLE wise_webhook_events');
    const failedStore = createWisePostgresStore(async () => pool);
    const invalid: WiseEventRecord = { rawBody: Buffer.from('{}'), bodySha256: '0'.repeat(64), eventType: 'balances#credit', subscriptionId: 'not-a-uuid', schemaVersion: '4.0.0', deliveryId: null, sentAt: '2026-12-01T00:00:00Z', pendingDetails: 'awaiting_payment_details' };
    await assert.rejects(failedStore(invalid));
    assert.equal((await pool.query("SELECT to_regclass('public.wise_webhook_events') AS name")).rows[0].name, null);
    assert.equal(await idleSessions(), 0);
    assert.equal((await createWiseReceiver({ publicKey, store: failedStore })(original)).status, 200);
    const settings = (await pool.query("SELECT current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock")).rows[0];
    assert.deepEqual(settings, { statement: '0', lock: '0' }); // SET LOCAL never leaks
    assert.deepEqual((await pool.query('SELECT * FROM fixture_orders')).rows, [{ id: 1, state: 'unpaid' }]);
    assert.equal(await idleSessions(), 0);
  } finally { await pool.end(); }
});
