import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import express from 'express';
import { createWiseReceiver, createWisePostgresStore, WISE_PRODUCTION_PUBLIC_KEY, WISE_BODY_LIMIT, type WiseEventRecord, type WiseStore } from './wiseWebhookReceiver.js';
import { createWiseWebhookRouter } from './wiseWebhookRouter.js';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const subscription = '01234567-89ab-cdef-0123-456789abcdef';
const delivery = 'f2264fe5-a0f5-4dab-a1b4-6faa87761425';
const envelope = (overrides: Record<string, any> = {}): Record<string, any> => ({
  schema_version: '4.0.0', subscription_id: subscription, event_type: 'balances#credit', sent_at: '2026-12-01T12:34:56.123Z',
  data: { resource: { type: 'balance-account', id: 146183881, profile_id: 82107617 }, transaction_type: 'credit', amount: 1.23, currency: 'EUR', post_transaction_balance_amount: 2.34, occurred_at: '2026-12-01T12:34:56.123Z' },
  ...overrides,
});
const signed = (value = envelope()) => {
  const rawBody = Buffer.from(JSON.stringify(value));
  return { rawBody, signature: sign('RSA-SHA256', rawBody, privateKey).toString('base64') };
};
function fixture(options: { subscriptionIds?: () => string | undefined; store?: WiseStore } = {}) {
  const records = new Map<string, WiseEventRecord>();
  const store: WiseStore = async record => {
    const duplicate = records.has(record.bodySha256);
    if (!duplicate) records.set(record.bodySha256, record);
    return { duplicate };
  };
  return { records, receive: createWiseReceiver({ publicKey, store, ...options }) };
}

test('official production key is pinned RSA-2048; environment cannot substitute generated/SCA/Sandbox key', async () => {
  assert.equal(createPublicKey(WISE_PRODUCTION_PUBLIC_KEY).asymmetricKeyDetails?.modulusLength, 2048);
  process.env.WISE_WEBHOOK_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  try {
    const receive = createWiseReceiver({ store: async () => { throw Error('must not store'); } });
    assert.equal((await receive({ ...signed(), testNotification: 'true' })).status, 401);
  } finally { delete process.env.WISE_WEBHOOK_PUBLIC_KEY; }
});

test('real generated RSA signatures verify raw bytes; forged/mutated/unsigned test notifications fail', async () => {
  const { receive, records } = fixture();
  assert.equal((await receive(signed())).status, 200);
  const original = signed();
  const mutated = Buffer.from(original.rawBody.toString().replace('1.23', '9.23'));
  assert.equal((await receive({ ...original, rawBody: mutated })).status, 401);
  const forged = generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.equal((await receive({ ...original, signature: sign('RSA-SHA256', original.rawBody, forged.privateKey).toString('base64') })).status, 401);
  assert.equal((await receive({ rawBody: original.rawBody, testNotification: 'true' })).status, 401);
  assert.equal((await receive({ ...original, rawBody: {}, testNotification: 'true' })).status, 400);
  assert.equal(records.size, 1);
});

test('Base64 is canonical and strict, not permissive Buffer decoding', async () => {
  const { receive } = fixture(); const original = signed();
  for (const signature of [original.signature.trimEnd().replace(/=$/, ''), original.signature + '\n', '*' + original.signature.slice(1), original.signature.replace('+', '-'), 'a'.repeat(344)]) {
    if (signature !== original.signature) assert.equal((await receive({ ...original, signature })).status, 401);
  }
  const noncanonical = original.signature.slice(0, -3) + 'x==';
  assert.equal((await receive({ ...original, signature: noncanonical })).status, 401);
});

test('signed UI test bypasses placeholder account/subscription only after valid envelope; no persistence', async () => {
  const { receive, records } = fixture({ subscriptionIds: () => delivery });
  const placeholder = signed(envelope({ data: { resource: { type: 'balance-account', id: 111, profile_id: 222 } } }));
  const result = await receive({ ...placeholder, testNotification: 'true' });
  assert.deepEqual(result.body, { ok: true, tracked: false, test: true, mode: 'receive_only' });
  assert.equal(result.status, 200); assert.equal(records.size, 0);
  assert.equal((await receive({ ...signed(envelope({ subscription_id: 'placeholder' })), testNotification: 'true' })).status, 400);
  assert.equal((await receive(placeholder)).status, 403);
});

test('envelope requires UUID, v2/v4, actual date, object data and event type', async () => {
  const { receive } = fixture();
  for (const patch of [{ subscription_id: 'no' }, { schema_version: '3.0.0' }, { sent_at: '2026-02-30T00:00:00Z' }, { sent_at: 'yesterday' }, { sent_at: '2026-13-01T00:00:00Z' }, { data: [] }, { data: null }, { event_type: null }, { event_type: '' }]) {
    assert.equal((await receive(signed(envelope(patch)))).status, 400, JSON.stringify(patch));
  }
  assert.equal((await receive(signed(envelope({ schema_version: '2.0.0' })))).status, 200);
  const rawBody = Buffer.from('{broken');
  assert.equal((await receive({ rawBody, signature: sign('RSA-SHA256', rawBody, privateKey).toString('base64') })).status, 400);
});

test('all known profile/balance resources fail closed for other accounts and currency mismatch', async () => {
  const { receive } = fixture(); const data = envelope().data;
  for (const resource of [{ ...data.resource, profile_id: 222 }, { ...data.resource, profile_id: '82107617' }, { ...data.resource, id: 111 }]) {
    assert.equal((await receive(signed(envelope({ data: { ...data, resource } })))).status, 403);
  }
  assert.equal((await receive(signed(envelope({ data: { ...data, resource: { ...data.resource, id: 146966515 }, currency: 'USD' } })))).status, 200);
  assert.equal((await receive(signed(envelope({ data: { ...data, currency: 'USD' } })))).status, 403);
  assert.equal((await receive(signed(envelope({ data: { ...data, balance_id: 111 } })))).status, 403);
  assert.equal((await receive(signed(envelope({ data: {} })))).status, 400);
  assert.equal((await receive(signed(envelope({ event_type: 'balances#update' })))).status, 200);
  assert.equal((await receive(signed(envelope({ event_type: 'account-details-payment#state-change' })))).status, 200);
  assert.equal((await receive(signed(envelope({ event_type: 'account-details-payment#state-change', data: { ...data, target_account_id: '111' } })))).status, 403);
});

test('subscription allowlist applies to actual events; malformed configured IDs fail closed', async () => {
  let ids: string | undefined;
  const { receive } = fixture({ subscriptionIds: () => ids });
  assert.equal((await receive(signed())).status, 200);
  ids = delivery; assert.equal((await receive(signed())).status, 403);
  ids = `${delivery}, ${subscription.toUpperCase()}`; assert.equal((await receive(signed())).status, 200);
  ids = 'broken'; assert.equal((await receive(signed())).status, 503);
});

test('incoming thin events are stored verified in quarantine, no profile/payment inference', async () => {
  const { receive, records } = fixture();
  const incoming = envelope({ event_type: 'incoming-transfer#credited', data: { incoming_transfer_id: delivery, occurred_at: '2026-12-01T00:00:00Z' } });
  assert.equal((await receive(signed(incoming))).status, 200);
  assert.equal([...records.values()][0].pendingDetails, 'awaiting_profile_and_payment_details');
  assert.equal((await receive(signed({ ...incoming, data: { ...incoming.data, resource: { profile_id: 222 } } }))).status, 403);
  assert.equal((await receive(signed({ ...incoming, data: { incoming_transfer_id: 'bad' } }))).status, 400);
});

test('unknown signed types are ignored without storage but still reject exposed unexpected accounts', async () => {
  const { receive, records } = fixture();
  assert.deepEqual((await receive(signed(envelope({ event_type: 'future#event', data: {} })))).body, { ok: true, tracked: false, mode: 'receive_only' });
  assert.equal(records.size, 0);
  assert.equal((await receive(signed(envelope({ event_type: 'future#event', data: { resource: { profile_id: 222 } } })))).status, 403);
});

test('dedup is signed body hash, never unsigned delivery UUID; altered signed body with same delivery persists separately', async () => {
  const { receive, records } = fixture(); const request = { ...signed(), deliveryId: delivery };
  assert.equal((await receive(request)).body.duplicate, false);
  assert.equal((await receive({ ...request, deliveryId: subscription })).body.duplicate, true);
  assert.equal((await receive({ ...signed(envelope({ sent_at: '2026-12-01T12:35:56Z' })), deliveryId: delivery })).body.duplicate, false);
  assert.equal(records.size, 2);
  for (const record of records.values()) assert.equal(record.bodySha256, createHash('sha256').update(record.rawBody).digest('hex'));
  assert.equal((await receive({ ...signed(envelope({ sent_at: '2026-12-01T12:36:56Z' })), deliveryId: 'untrusted' })).status, 200);
  assert.equal([...records.values()][2].deliveryId, null);
});

test('storage errors return retryable 503; no ACK until commit succeeds; replay after failure works', async () => {
  let shouldFail = true; let logged = 0;
  const receive = createWiseReceiver({ publicKey, logFailure: () => logged++, store: async () => { if (shouldFail) throw Error('private data that must not be logged'); return { duplicate: false }; } });
  assert.deepEqual(await receive(signed()), { status: 503, body: { error: 'storage_unavailable' } });
  assert.equal(logged, 1); shouldFail = false; assert.equal((await receive(signed())).status, 200);
  assert.equal((await createWiseReceiver({ publicKey, store: createWisePostgresStore(async () => null) })(signed())).status, 503);
  let commit!: () => void;
  const pending = createWiseReceiver({ publicKey, store: () => new Promise(resolve => { commit = () => resolve({ duplicate: false }); }) })(signed());
  let settled = false; pending.then(() => { settled = true; }); await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false); commit(); assert.equal((await pending).status, 200);
});

test('SQL errors ROLLBACK before release, use local timeouts; COMMIT failure never reports success', async () => {
  const record = [...(await (async () => { const f = fixture(); await f.receive(signed()); return f.records; })()).values()][0];
  for (const failedSql of ['CREATE TABLE', 'INSERT INTO', 'COMMIT']) {
    const queries: string[] = []; const releases: unknown[] = [];
    const client = { query: async (sql: string) => { queries.push(sql); if (sql.startsWith(failedSql)) throw Error('fixture'); return { rowCount: 1 }; }, release: (destroy: unknown) => releases.push(destroy) };
    const store = createWisePostgresStore(async () => ({ connect: async () => client } as any));
    await assert.rejects(store(record)); assert.equal(queries.at(-1), 'ROLLBACK'); assert.equal(releases.length, 1);
    assert.ok(queries.some(sql => sql.includes("SET LOCAL statement_timeout = '3000ms'")));
    assert.ok(queries.some(sql => sql.includes("lock_timeout = '250ms'")));
    assert.ok(queries.some(sql => sql.includes('synchronous_commit = on')));
  }
});

test('connection waits are bounded, pending acquisitions capped and late clients released without SQL', async () => {
  const f = fixture(); await f.receive(signed()); const record = [...f.records.values()][0];
  const arrivals: Array<(client: any) => void> = []; let queries = 0; let releases = 0;
  const store = createWisePostgresStore(async () => ({ connect: () => new Promise(resolve => arrivals.push(resolve)) } as any));
  const results = await Promise.allSettled([store(record), store(record)]);
  assert.equal(results.every(result => result.status === 'rejected'), true);
  await assert.rejects(store(record)); assert.equal(arrivals.length, 2);
  for (const arrive of arrivals) arrive({ query: async () => { queries++; }, release: () => { releases++; } });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(queries, 0); assert.equal(releases, 2);
});

test('stalled socket destroys dedicated transaction client rather than leaving query_timeout transaction behind', async () => {
  const f = fixture(); await f.receive(signed()); const record = [...f.records.values()][0];
  const releases: unknown[] = [];
  const store = createWisePostgresStore(async () => ({ connect: async () => ({ query: async () => new Promise(() => {}), release: (destroy: unknown) => releases.push(destroy) }) } as any));
  const started = Date.now(); await assert.rejects(store(record));
  assert.ok(Date.now() - started < 4300); assert.deepEqual(releases, [true]);
});

test('HTTP raw-parser ordering preserves Wise bytes and existing Resend/global JSON behavior; strict size/compression and public signal', async () => {
  const { receive, records } = fixture(); const app = express();
  app.use('/api/webhooks/resend', express.raw({ type: 'application/json', limit: '1mb' }));
  app.use('/api/webhooks/wise', createWiseWebhookRouter(receive));
  app.use(express.json({ limit: '50mb' }));
  app.post('/api/webhooks/resend', (req, res) => { res.json({ raw: Buffer.isBuffer(req.body) }); });
  app.post('/normal', (req, res) => { res.json({ object: !Buffer.isBuffer(req.body) && req.body.x === 1 }); });
  const server = createServer(app); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const original = signed(); const headers = { 'content-type': 'application/json', 'x-signature-sha256': original.signature };
  try {
    const signal = await fetch(url + '/api/webhooks/wise');
    assert.equal(signal.status, 200); assert.equal(signal.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await signal.json(), { status: 'ready', mode: 'receive_only', version: 'wise-receiver-v1' });
    const post = (body: Buffer, extra = {}, path = '/api/webhooks/wise') => fetch(url + path, { method: 'POST', headers: { ...headers, ...extra }, body: new Uint8Array(body).buffer });
    assert.equal((await post(original.rawBody)).status, 200); assert.equal(records.size, 1);
    assert.equal((await post(Buffer.from(original.rawBody.toString() + ' '))).status, 401);
    assert.equal((await post(Buffer.alloc(WISE_BODY_LIMIT + 1, 'x'))).status, 413);
    assert.equal((await post(gzipSync(original.rawBody), { 'content-encoding': 'gzip' })).status, 415);
    assert.equal((await post(original.rawBody, { 'content-type': 'text/plain' })).status, 415);
    assert.deepEqual(await (await post(original.rawBody, {}, '/api/webhooks/resend')).json(), { raw: true });
    assert.deepEqual(await (await post(Buffer.from('{"x":1}'), {}, '/normal')).json(), { object: true });
    assert.equal((await fetch(url + '/api/webhooks/wise', { method: 'DELETE' })).status, 405);
    const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    assert.ok(source.indexOf('app.use("/api/webhooks/wise", wiseWebhookRouter)') < source.indexOf('app.use(express.json({ limit: "50mb" }))'));
    assert.ok(source.indexOf('app.use("/api/webhooks/resend", express.raw') < source.indexOf('app.use(express.json({ limit: "50mb" }))'));
    assert.equal(source.includes('ensureWise'), false); // no readiness/startup migration
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
