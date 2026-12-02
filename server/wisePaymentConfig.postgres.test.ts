import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';

const URL = 'postgresql://wise_config_fixture@127.0.0.1:55459/wise_config_fixture';
const enabled = process.env.WISE_CONFIG_PG_FIXTURE === 'true';
test('private Wise credential DB and exact account grant preserve revocation and never contain cleartext', { skip: !enabled }, async () => {
  assert.equal(process.env.DATABASE_URL, URL, 'must use the dedicated empty local fixture');
  assert.equal(process.env.WISE_API_TOKEN, undefined, 'production token must be absent from fixture');
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  const { assertWiseSetupPrincipal, ensureWiseConfigSchema, saveWiseApiToken, getWiseApiTokenForWorker, getWiseCredentialStatus } = await import('./wisePaymentConfig.js');
  const { closeDb } = await import('./db.js');
  const pool = new pg.Pool({ connectionString: URL });
  const originalFetch = globalThis.fetch;
  try {
    await pool.query(`CREATE TABLE users(id integer PRIMARY KEY, username varchar(100) NOT NULL, role text NOT NULL);
      INSERT INTO users VALUES(2,'product_manager','product_manager'),(3,'other','product_manager');
      CREATE TABLE untouched_business_fixture(id integer PRIMARY KEY, status text NOT NULL, stock integer NOT NULL);
      INSERT INTO untouched_business_fixture VALUES(1,'offen',9)`);
    const principal = { id: 2, username: 'product_manager', role: 'product_manager' };
    await assertWiseSetupPrincipal(principal);
    const grants = await pool.query('SELECT * FROM wise_setup_account_grants');
    assert.equal(grants.rows.length, 1);
    assert.equal(grants.rows[0].user_id, 2);
    assert.ok(grants.rows[0].grant_reason.includes('no arbitrary order/payment amounts'));
    const token = 'isolated-wise-db-read-token';
    globalThis.fetch = (async input => {
      const url = String(input);
      const payload = url.endsWith('/profiles') ? [{ id: 82107617, type: 'BUSINESS' }] : url.includes('/accounts/')
        ? { profileId: 82107617, type: 'Balance', isInternal: true, ownedByCustomer: true, currency: 'EUR', details: { targetProfile: '82107617', balanceId: '146183881' } } : [];
      return new Response(JSON.stringify(payload), { status: 200 });
    }) as typeof fetch;
    await saveWiseApiToken(token, 'product_manager');
    const stored = await pool.query('SELECT * FROM wise_api_credentials');
    assert.equal(stored.rows.length, 1);
    assert.ok(!JSON.stringify(stored.rows).includes(token));
    assert.equal(await getWiseApiTokenForWorker(), token);
    assert.deepEqual(await getWiseCredentialStatus(), { configured: true, source: 'encrypted_database' });
    const acl = await pool.query("SELECT COALESCE(array_to_string(relacl,','),'') AS acl FROM pg_class WHERE relname='wise_api_credentials'");
    assert.ok(!String(acl.rows[0].acl).includes('=r/'));
    await pool.query('UPDATE wise_setup_account_grants SET revoked_at=now() WHERE user_id=2');
    await ensureWiseConfigSchema();
    await assert.rejects(assertWiseSetupPrincipal(principal), error => (error as any).code === 'FORBIDDEN');
    await pool.query('UPDATE wise_setup_account_grants SET revoked_at=NULL WHERE user_id=2; UPDATE users SET role=\'packing\' WHERE id=2');
    await assert.rejects(assertWiseSetupPrincipal(principal), error => (error as any).code === 'FORBIDDEN');
    const business = await pool.query('SELECT * FROM untouched_business_fixture');
    assert.deepEqual(business.rows, [{ id: 1, status: 'offen', stock: 9 }]);
  } finally {
    globalThis.fetch = originalFetch;
    await closeDb();
    await pool.end();
  }
});
