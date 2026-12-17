import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import type { Pool } from 'pg';
import type { WidgetLease, WidgetPending } from './widgetStatusMailContract.js';
import { createWidgetStatusMailStore, ensureWidgetStatusMailSchema } from './widgetStatusMailStore.js';

const compact = (sql: string) => sql.replace(/\s+/g, ' ').trim();
const INPUT = { fingerprint: 'snapshot-a', body: 'Persistierter Text €', dailyDay: '2026-12-17', configurationHash: 'config-a' };
type Outbox = {
  id: string; fingerprint: string; text_body: string; daily_day: string | null;
  configuration_hash: string; created_at: Date; provider_id: string | null; state: 'pending' | 'accepted';
};
type Data = { state: { fingerprint: string | null; last_daily_day: string | null } | null; outbox: Outbox[] };
type Call = { client: number; sql: string; values: unknown[] };
type Failure = { match: (call: Call) => boolean; error: Error; after?: boolean };

/** No permissive fallback: every non-DDL SQL statement must match the contract. */
class FakePool {
  data: Data = { state: { fingerprint: null, last_daily_day: null }, outbox: [] };
  calls: Call[] = [];
  clients: FakeClient[] = [];
  locks = new Map<string, FakeClient>();
  failures: Failure[] = [];
  ddl: string[] = [];
  connectCalls = 0;
  connectError: Error | null = null;
  onQuery?: (call: Call) => Promise<void> | void;
  asPool(): Pool { return this as unknown as Pool; }
  async connect() {
    this.connectCalls++;
    if (this.connectError) throw this.connectError;
    const client = new FakeClient(this, this.clients.length + 1);
    this.clients.push(client);
    return client;
  }
  async query(): Promise<never> { throw new Error('pool.query is forbidden: lease must bind its client'); }
  failOnce(match: Failure['match'], error = new Error('injected SQL failure'), after = false) {
    this.failures.push({ match, error, after });
  }
  get pending() { return this.data.outbox.find(row => row.state === 'pending'); }
}
class FakeClient extends EventEmitter {
  transaction: Data | null = null;
  releaseCalls: boolean[] = [];
  closed = false;
  constructor(readonly pool: FakePool, readonly id: number) { super(); }
  get data() { return this.transaction ?? this.pool.data; }
  async query(sql: string, values: unknown[] = []) {
    assert.equal(this.closed, false, 'no query after release');
    const call = { client: this.id, sql: compact(sql), values };
    this.pool.calls.push(call);
    await this.pool.onQuery?.(call);
    const index = this.pool.failures.findIndex(failure => failure.match(call));
    const failure = index < 0 ? undefined : this.pool.failures.splice(index, 1)[0];
    if (failure && !failure.after) throw failure.error;
    const result = this.execute(call);
    if (failure?.after) throw failure.error;
    return result;
  }
  execute({ sql, values }: Call) {
    const result = (rows: Record<string, unknown>[] = [], rowCount = rows.length) => ({ rows, rowCount });
    if (sql === 'SELECT pg_try_advisory_lock($1::integer, $2::integer) AS acquired') {
      assert.equal(values.length, 2);
      assert.equal(values[0], 369202612);
      assert.ok(values[1] === 1 || values[1] === 2);
      const key = values.join(':');
      if (this.pool.locks.has(key)) return result([{ acquired: false }]);
      this.pool.locks.set(key, this);
      return result([{ acquired: true }]);
    }
    if (sql === 'SELECT pg_advisory_unlock($1::integer, $2::integer) AS unlocked') {
      const key = values.join(':');
      if (this.pool.locks.get(key) !== this) return result([{ unlocked: false }]);
      this.pool.locks.delete(key);
      return result([{ unlocked: true }]);
    }
    if (sql === 'BEGIN') {
      assert.equal(this.transaction, null, 'no nested/long-lived transaction');
      this.transaction = structuredClone(this.pool.data);
      return result();
    }
    if (sql === 'COMMIT') {
      assert.notEqual(this.transaction, null);
      this.pool.data = this.transaction!;
      this.transaction = null;
      return result();
    }
    if (sql === 'ROLLBACK') { this.transaction = null; return result(); }
    if (/^SET LOCAL (lock_timeout = '2s'|statement_timeout = '5s')$/.test(sql)) {
      assert.notEqual(this.transaction, null);
      return result();
    }
    if (/^SET (lock_timeout = '2s'|statement_timeout = '10s')$/.test(sql)) return result();
    if (/^RESET (lock_timeout|statement_timeout)$/.test(sql)) return result();
    if (sql === 'SELECT s.fingerprint, s.last_daily_day, o.id AS pending_id, o.fingerprint AS pending_fingerprint, o.text_body, o.daily_day, o.configuration_hash, o.created_at FROM public.widget_status_mail_state s LEFT JOIN public.widget_status_mail_outbox o ON o.state = \'pending\' WHERE s.id = 1') {
      if (!this.data.state) return result();
      const row = this.data.outbox.find(row => row.state === 'pending');
      return result([{ ...this.data.state, pending_id: row?.id ?? null, pending_fingerprint: row?.fingerprint ?? null,
        text_body: row?.text_body ?? null, daily_day: row?.daily_day ?? null,
        configuration_hash: row?.configuration_hash ?? null, created_at: row?.created_at ?? null }]);
    }
    if (sql === 'SELECT id, fingerprint, text_body, daily_day, configuration_hash, created_at FROM public.widget_status_mail_outbox WHERE state = \'pending\' FOR UPDATE') {
      assert.notEqual(this.transaction, null);
      return result(this.data.outbox.filter(row => row.state === 'pending'));
    }
    if (sql === 'INSERT INTO public.widget_status_mail_outbox (id, fingerprint, text_body, daily_day, configuration_hash, state) VALUES ($1::uuid, $2, $3, $4, $5, \'pending\') ON CONFLICT DO NOTHING RETURNING id, fingerprint, text_body, daily_day, configuration_hash, created_at') {
      assert.notEqual(this.transaction, null);
      assert.equal(values.length, 5);
      assert.match(String(values[0]), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      assert.ok(values.slice(1).every(value => value === null || typeof value === 'string'));
      if (this.data.outbox.some(row => row.state === 'pending' || row.id === values[0])) return result();
      const row: Outbox = { id: String(values[0]), fingerprint: String(values[1]), text_body: String(values[2]),
        daily_day: values[3] as string | null, configuration_hash: String(values[4]),
        created_at: new Date('2026-12-17T09:00:00Z'), provider_id: null, state: 'pending' };
      this.data.outbox.push(row);
      return result([row]);
    }
    if (sql === 'UPDATE public.widget_status_mail_outbox SET state = \'accepted\', provider_id = $2 WHERE id = $1::uuid AND state = \'pending\' RETURNING fingerprint, daily_day') {
      assert.notEqual(this.transaction, null);
      assert.equal(values.length, 2);
      assert.ok(typeof values[1] === 'string' && values[1].trim());
      const row = this.data.outbox.find(row => row.id === values[0] && row.state === 'pending');
      if (!row) return result();
      row.state = 'accepted'; row.provider_id = values[1] as string;
      return result([{ fingerprint: row.fingerprint, daily_day: row.daily_day }]);
    }
    if (sql === 'UPDATE public.widget_status_mail_state SET fingerprint = $1, last_daily_day = COALESCE($2::text, last_daily_day) WHERE id = 1') {
      assert.notEqual(this.transaction, null);
      assert.equal(values.length, 2);
      if (!this.data.state) return result([], 0);
      this.data.state.fingerprint = values[0] as string;
      this.data.state.last_daily_day = (values[1] as string | null) ?? this.data.state.last_daily_day;
      return result([], 1);
    }
    if (sql === 'INSERT INTO public.widget_status_mail_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING') {
      assert.notEqual(this.transaction, null);
      this.data.state ??= { fingerprint: null, last_daily_day: null };
      this.pool.ddl.push(sql);
      return result();
    }
    if (/^(CREATE TABLE IF NOT EXISTS public\.widget_status_mail_(state|outbox) \(|CREATE UNIQUE INDEX IF NOT EXISTS widget_status_mail_one_pending |CREATE OR REPLACE FUNCTION public\.widget_status_mail_notify_changed\(\)|DO \$widget_status_mail_triggers\$)/.test(sql)) {
      assert.notEqual(this.transaction, null);
      assert.deepEqual(values, []);
      this.pool.ddl.push(sql);
      return result();
    }
    assert.fail(`Unexpected SQL: ${sql}`);
  }
  release(discard = false) {
    assert.equal(this.closed, false, 'exactly one release');
    this.releaseCalls.push(discard);
    this.closed = true;
    if (discard) {
      this.transaction = null;
      for (const [key, owner] of this.pool.locks) if (owner === this) this.pool.locks.delete(key);
    } else {
      assert.equal(this.transaction, null, 'no transaction returned to pool');
      assert.ok(![...this.pool.locks.values()].includes(this), 'no session lock returned to pool');
    }
  }
}
function store(pool: FakePool) { return createWidgetStatusMailStore(pool.asPool()); }
async function staged(pool: FakePool, input: Omit<WidgetPending, 'id' | 'createdAt'> = INPUT): Promise<WidgetPending> {
  const result = await store(pool).withLease(lease => lease.stage(input));
  assert.equal(result.acquired, true);
  return result.acquired ? result.value : assert.fail('lease not acquired');
}
function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function noTransaction(pool: FakePool) { assert.ok(pool.clients.every(client => client.transaction === null)); }

// Native PG is intentionally not contacted by this suite. Root may separately
// run integration tests against an explicitly supplied LOCAL disposable fixture.
test('import/factory are lazy, do not read DB secrets, and never auto-install schema', async () => {
  const source = await readFile(new URL('./widgetStatusMailStore.ts', import.meta.url), 'utf8');
  const pool = new FakePool();
  const module = await import('./widgetStatusMailStore.js');
  module.createWidgetStatusMailStore(pool.asPool());
  assert.equal(pool.connectCalls, 0);
  assert.equal(pool.calls.length, 0);
  assert.doesNotMatch(source, /getPool|new Pool|process\.env|DATABASE_URL|from ['"]\.\/db|dotenv|fetch\(/);
  const factory = source.slice(source.indexOf('export function createWidgetStatusMailStore'), source.indexOf('const SCHEMA_STATEMENTS'));
  assert.doesNotMatch(factory, /ensureWidgetStatusMailSchema|CREATE TABLE|CREATE TRIGGER/);
});

test('initial state is read with one snapshot on the lease client, without business transaction', async () => {
  const pool = new FakePool();
  const result = await store(pool).withLease(async lease => {
    assert.deepEqual(await lease.readState(), { fingerprint: null, lastDailyDay: null, pending: null });
    noTransaction(pool);
    return 'ok';
  });
  assert.deepEqual(result, { acquired: true, value: 'ok' });
  assert.deepEqual(new Set(pool.calls.map(call => call.client)), new Set([1]));
  assert.equal(pool.calls.some(call => call.sql === 'BEGIN'), false);
  assert.deepEqual(pool.clients[0].releaseCalls, [false]);
});

test('uninitialized singleton rejects instead of silently treating schema failure as empty state', async () => {
  const pool = new FakePool(); pool.data.state = null;
  await assert.rejects(store(pool).withLease(lease => lease.readState()), /not initialized/);
  assert.deepEqual(pool.clients[0].releaseCalls, [false]);
});

test('stage commits UUID/body/configuration before simulated provider; lease held through send without open TX', async () => {
  const pool = new FakePool();
  let providerCalls = 0;
  await store(pool).withLease(async lease => {
    const row = await lease.stage(INPUT);
    assert.equal(pool.pending?.id, row.id);
    assert.equal(pool.pending?.text_body, INPUT.body);
    assert.equal(pool.pending?.configuration_hash, INPUT.configurationHash);
    assert.equal(row.createdAt, '2026-12-17T09:00:00.000Z');
    noTransaction(pool);
    assert.equal(pool.locks.size, 1);
    providerCalls++;
    const text = row.body, idempotencyKey = row.id;
    assert.equal(text, INPUT.body); assert.equal(idempotencyKey, pool.pending!.id);
    assert.deepEqual(pool.data.state, { fingerprint: null, last_daily_day: null });
    const read = await lease.readState(); assert.deepEqual(read.pending, row);
    await lease.acknowledge(row.id, 'provider-accepted-1');
  });
  assert.equal(providerCalls, 1);
  assert.equal(pool.pending, undefined);
  assert.equal(pool.data.outbox[0].provider_id, 'provider-accepted-1');
  assert.deepEqual(pool.data.state, { fingerprint: INPUT.fingerprint, last_daily_day: INPUT.dailyDay });
  assert.equal(pool.calls.filter(call => call.sql === 'COMMIT').length, 2);
  assert.equal(pool.locks.size, 0);
});

test('pending is immutable across restart, changed snapshot/configuration and caller object mutation', async () => {
  const pool = new FakePool();
  const first = await staged(pool);
  first.body = 'caller mutation'; first.fingerprint = 'caller mutation';
  const second = await staged(pool, { ...INPUT, body: 'new text', fingerprint: 'new fingerprint', configurationHash: 'new config', dailyDay: null });
  assert.equal(second.id, first.id);
  assert.equal(second.body, INPUT.body);
  assert.equal(second.fingerprint, INPUT.fingerprint);
  assert.equal(second.configurationHash, INPUT.configurationHash);
  assert.equal(second.dailyDay, INPUT.dailyDay);
  assert.equal(pool.data.outbox.length, 1);
  assert.equal(pool.calls.filter(call => call.sql.startsWith('INSERT INTO public.widget_status_mail_outbox')).length, 1);
  assert.equal(pool.calls.some(call => call.sql.startsWith('UPDATE public.widget_status_mail_outbox')), false);
});

test('provider accepted:false, unknown response and throw never acknowledge; retry uses same persisted id/body', async () => {
  for (const outcome of ['rejected', 'unknown', 'throw'] as const) {
    const pool = new FakePool();
    await assert.rejects(store(pool).withLease(async lease => {
      const row = await lease.stage(INPUT);
      assert.equal(pool.pending?.id, row.id);
      noTransaction(pool);
      throw new Error(`provider ${outcome}`);
    }), new RegExp(`provider ${outcome}`));
    const persisted = structuredClone(pool.pending);
    const retry = await staged(pool, { ...INPUT, body: 'must not replace' });
    assert.equal(retry.id, persisted?.id); assert.equal(retry.body, persisted?.text_body);
    assert.equal(pool.calls.some(call => call.sql.startsWith('UPDATE ')), false);
    assert.deepEqual(pool.data.state, { fingerprint: null, last_daily_day: null });
    assert.equal(pool.locks.size, 0);
  }
});

test('acknowledge updates only accepted id/state and singleton atomically; preserves last daily on event mail', async () => {
  const pool = new FakePool();
  pool.data.state!.last_daily_day = '2026-12-16';
  const row = await staged(pool, { ...INPUT, dailyDay: null });
  const original = structuredClone(pool.pending!);
  await store(pool).withLease(lease => lease.acknowledge(row.id, 'accepted-provider'));
  assert.deepEqual(pool.data.state, { fingerprint: INPUT.fingerprint, last_daily_day: '2026-12-16' });
  assert.deepEqual(pool.data.outbox[0], { ...original, state: 'accepted', provider_id: 'accepted-provider' });
  const next = await staged(pool, { ...INPUT, fingerprint: 'next' });
  assert.notEqual(next.id, row.id); assert.equal(pool.data.outbox.length, 2);
});

test('acknowledge rejects absent/blank provider id or wrong/nonpending outbox id', async () => {
  const pool = new FakePool(); const row = await staged(pool);
  for (const provider of ['', '   ', undefined as unknown as string]) {
    await assert.rejects(store(pool).withLease(lease => lease.acknowledge(row.id, provider)), /accepted provider id is required/);
  }
  await assert.rejects(store(pool).withLease(lease => lease.acknowledge('00000000-0000-4000-8000-000000000000', 'accepted')), /not found/);
  assert.equal(pool.pending?.id, row.id);
  await store(pool).withLease(lease => lease.acknowledge(row.id, 'accepted'));
  await assert.rejects(store(pool).withLease(lease => lease.acknowledge(row.id, 'other-id')), /not found/);
  assert.equal(pool.data.outbox[0].provider_id, 'accepted');
});

test('ack failure at singleton UPDATE or COMMIT rolls back outbox and fingerprint/dailyDay', async () => {
  for (const failureSql of ['UPDATE public.widget_status_mail_state', 'COMMIT']) {
    const pool = new FakePool(); const row = await staged(pool);
    const before = structuredClone(pool.data);
    pool.failOnce(call => call.sql.startsWith(failureSql));
    await assert.rejects(store(pool).withLease(lease => lease.acknowledge(row.id, 'accepted')), /database operation failed/);
    assert.deepEqual(pool.data, before);
    assert.ok(pool.calls.some(call => call.sql === 'ROLLBACK'));
    assert.deepEqual(pool.clients.at(-1)!.releaseCalls, [false]);
  }
});

test('missing singleton at ack rolls back pending acceptance', async () => {
  const pool = new FakePool(); const row = await staged(pool); pool.data.state = null;
  await assert.rejects(store(pool).withLease(lease => lease.acknowledge(row.id, 'accepted')), /singleton state is missing/);
  assert.equal(pool.pending?.id, row.id); assert.equal(pool.pending?.provider_id, null);
});

test('stage INSERT/COMMIT failures persist nothing and remain errors even when callback catches them', async () => {
  for (const failureSql of ['INSERT INTO public.widget_status_mail_outbox', 'COMMIT']) {
    const pool = new FakePool(); pool.failOnce(call => call.sql.startsWith(failureSql));
    await assert.rejects(store(pool).withLease(async lease => {
      try { await lease.stage(INPUT); } catch { /* root must not turn SQL failure into PASS */ }
      return 'not success';
    }), /database operation failed/);
    assert.equal(pool.data.outbox.length, 0);
    assert.equal(pool.calls.filter(call => call.sql === 'ROLLBACK').length, 1);
    noTransaction(pool);
  }
});

test('partial unique pending race returns the stored winner, never overwrites or stages a second pending', async () => {
  const pool = new FakePool();
  const winner: Outbox = { id: '11111111-1111-4111-8111-111111111111', fingerprint: 'winner', text_body: 'winner body',
    daily_day: null, configuration_hash: 'winner config', created_at: new Date('2026-12-17T08:00:00Z'), provider_id: null, state: 'pending' };
  pool.onQuery = call => {
    if (call.sql.startsWith('INSERT INTO public.widget_status_mail_outbox')) {
      pool.clients[0].transaction!.outbox.push(structuredClone(winner));
    }
  };
  const row = await staged(pool);
  assert.equal(row.id, winner.id); assert.equal(row.body, winner.text_body);
  assert.equal(pool.data.outbox.length, 1);
  assert.equal(pool.calls.filter(call => call.sql.startsWith('SELECT id, fingerprint')).length, 2);
});

test('two stores contend on same session lease during provider send; second does not execute callback', async () => {
  const pool = new FakePool(); const sending = deferred(); const finishSend = deferred();
  let callback2 = false;
  const first = store(pool).withLease(async lease => {
    const row = await lease.stage(INPUT); noTransaction(pool); sending.resolve();
    await finishSend.promise;
    assert.equal(pool.locks.size, 1);
    await lease.acknowledge(row.id, 'accepted'); return 'sent';
  });
  await sending.promise;
  const second = await store(pool).withLease(async () => { callback2 = true; });
  assert.deepEqual(second, { acquired: false }); assert.equal(callback2, false);
  assert.deepEqual(pool.clients[1].releaseCalls, [false]);
  assert.equal(pool.calls.filter(call => call.client === 2).length, 1);
  finishSend.resolve(); assert.deepEqual(await first, { acquired: true, value: 'sent' });
  assert.deepEqual(await store(pool).withLease(async () => 'next'), { acquired: true, value: 'next' });
});

test('concurrent stage calls in one callback serialize short transactions and share pending id', async () => {
  const pool = new FakePool();
  const result = await store(pool).withLease(async lease => {
    const [a, b] = await Promise.all([lease.stage(INPUT), lease.stage({ ...INPUT, body: 'different' })]);
    assert.equal(a.id, b.id); assert.equal(b.body, INPUT.body);
  });
  assert.equal(result.acquired, true); assert.equal(pool.data.outbox.length, 1);
  assert.equal(pool.calls.filter(call => call.sql === 'BEGIN').length, 2);
});

test('escaped lease handle rejects after callback and performs no query', async () => {
  const pool = new FakePool(); let escaped!: WidgetLease;
  await store(pool).withLease(async lease => { escaped = lease; });
  const count = pool.calls.length;
  await assert.rejects(escaped.readState(), /lease has expired/);
  await assert.rejects(escaped.stage(INPUT), /lease has expired/);
  await assert.rejects(escaped.acknowledge('id', 'provider'), /lease has expired/);
  assert.equal(pool.calls.length, count);
});

test('unawaited queued stage drains before release, and unawaited SQL failure cannot report success', async () => {
  const pool = new FakePool(); const insertStarted = deferred(); const proceed = deferred();
  pool.onQuery = async call => {
    if (call.sql.startsWith('INSERT INTO public.widget_status_mail_outbox')) {
      insertStarted.resolve(); await proceed.promise;
    }
  };
  const work = store(pool).withLease(async lease => { void lease.stage(INPUT); return 'queued'; });
  await insertStarted.promise;
  assert.equal(pool.clients[0].closed, false); assert.equal(pool.locks.size, 1);
  proceed.resolve(); await work;
  assert.ok(pool.pending); assert.deepEqual(pool.clients[0].releaseCalls, [false]);
  const failed = new FakePool(); failed.failOnce(call => call.sql.startsWith('INSERT INTO public.widget_status_mail_outbox'));
  await assert.rejects(store(failed).withLease(async lease => { void lease.stage(INPUT); return 'not PASS'; }), /database operation failed/);
});

test('callback failure propagates, always unlocks its same client, no business writes', async () => {
  const pool = new FakePool(); const error = new Error('provider timeout');
  await assert.rejects(store(pool).withLease(async () => { throw error; }), value => value === error);
  assert.equal(pool.calls.length, 2);
  assert.equal(pool.calls[0].client, pool.calls[1].client);
  assert.ok(pool.calls[1].sql.includes('pg_advisory_unlock'));
  assert.deepEqual(pool.clients[0].releaseCalls, [false]);
});

test('unlock throw or false result rejects success and discards client', async () => {
  for (const falseResult of [false, true]) {
    const pool = new FakePool();
    if (falseResult) {
      pool.onQuery = call => { if (call.sql.includes('pg_advisory_unlock')) pool.locks.clear(); };
    } else pool.failOnce(call => call.sql.includes('pg_advisory_unlock'));
    await assert.rejects(store(pool).withLease(async () => 'not success'), falseResult ? /advisory unlock failed/ : /database operation failed/);
    assert.deepEqual(pool.clients[0].releaseCalls, [true]); assert.equal(pool.locks.size, 0);
  }
});

test('rollback error discards client; later finally still attempts rollback and unlock', async () => {
  const pool = new FakePool();
  pool.failOnce(call => call.sql.startsWith('INSERT INTO public.widget_status_mail_outbox'));
  pool.failOnce(call => call.sql === 'ROLLBACK');
  await assert.rejects(store(pool).withLease(lease => lease.stage(INPUT)), error => error instanceof AggregateError);
  assert.deepEqual(pool.clients[0].releaseCalls, [true]);
  assert.equal(pool.calls.filter(call => call.sql === 'ROLLBACK').length, 2);
  assert.ok(pool.calls.at(-1)!.sql.includes('pg_advisory_unlock'));
  assert.equal(pool.pending, undefined);
});

test('uncertain advisory-lock response destroys possibly locked session; no callback PASS', async () => {
  const pool = new FakePool(); pool.failOnce(call => call.sql.includes('pg_try_advisory_lock'), new Error('lost response'), true);
  let called = false;
  await assert.rejects(store(pool).withLease(async () => { called = true; }), /database operation failed/);
  assert.equal(called, false); assert.deepEqual(pool.clients[0].releaseCalls, [true]); assert.equal(pool.locks.size, 0);
});

test('DB connection/query error credentials and raw causes are not forwarded', async () => {
  const secret = 'postgres://user:super-secret@private.example/database';
  for (const atConnect of [true, false]) {
    const pool = new FakePool();
    if (atConnect) pool.connectError = new Error(secret);
    else pool.failOnce(call => call.sql.startsWith('SELECT s.fingerprint'), new Error(secret));
    await assert.rejects(store(pool).withLease(lease => lease.readState()), error => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.stack ?? '', /super-secret|private\.example/);
      assert.equal(error.cause, undefined); return true;
    });
  }
});

const CLIENT_ERROR_SECRET = 'postgres://user:super-secret@private.example/database persisted mail body';
function genericSessionFailure(error: unknown): boolean {
  assert.ok(error instanceof Error);
  assert.doesNotMatch(error.stack ?? '', /super-secret|private\.example|persisted mail body/);
  assert.equal(error.cause, undefined);
  if (error instanceof AggregateError) {
    assert.ok(error.errors.length > 0);
    for (const nested of error.errors) genericSessionFailure(nested);
  } else assert.equal(error.message, 'Widget status mail database session is unusable');
  return true;
}
function discardedWithoutLeaks(pool: FakePool) {
  assert.deepEqual(pool.clients.at(-1)!.releaseCalls, [true]);
  assert.equal(pool.clients.at(-1)!.closed, true);
  assert.equal(pool.clients.at(-1)!.listenerCount('error'), 0);
  assert.equal(pool.locks.size, 0);
  noTransaction(pool);
}

test('client error while callback awaits provider cannot be uncaught or turn callback success into PASS', async () => {
  const pool = new FakePool(); const sending = deferred(); const complete = deferred();
  const operation = store(pool).withLease(async lease => {
    await lease.stage(INPUT);
    noTransaction(pool);
    sending.resolve();
    await complete.promise;
    return 'must not PASS';
  });
  await sending.promise;
  const client = pool.clients[0];
  assert.equal(client.listenerCount('error'), 1);
  assert.doesNotThrow(() => client.emit('error', new Error(CLIENT_ERROR_SECRET)));
  complete.resolve();
  await assert.rejects(operation, genericSessionFailure);
  assert.equal(pool.pending?.text_body, INPUT.body);
  assert.equal(pool.pending?.provider_id, null);
  assert.equal(pool.calls.some(call => call.sql.startsWith('UPDATE ')), false);
  discardedWithoutLeaks(pool);
});

test('client error invalidates all further lease operations even when callback catches their failures', async () => {
  const pool = new FakePool();
  await assert.rejects(store(pool).withLease(async lease => {
    const row = await lease.stage(INPUT);
    const count = pool.calls.length;
    assert.doesNotThrow(() => pool.clients[0].emit('error', new Error(CLIENT_ERROR_SECRET)));
    await assert.rejects(lease.readState(), genericSessionFailure);
    await assert.rejects(lease.stage(INPUT), genericSessionFailure);
    await assert.rejects(lease.acknowledge(row.id, 'provider-id'), genericSessionFailure);
    assert.equal(pool.calls.length, count, 'unusable session must not issue further queries');
    return 'caught errors must not PASS';
  }), genericSessionFailure);
  assert.equal(pool.pending?.provider_id, null);
  discardedWithoutLeaks(pool);
});

test('client error during in-flight snapshot query rejects even if the query resolves successfully', async () => {
  const pool = new FakePool();
  pool.onQuery = call => {
    if (call.sql.startsWith('SELECT s.fingerprint')) {
      assert.doesNotThrow(() => pool.clients[0].emit('error', new Error(CLIENT_ERROR_SECRET)));
    }
  };
  await assert.rejects(store(pool).withLease(async lease => {
    await assert.rejects(lease.readState(), genericSessionFailure);
    return 'caught snapshot error must not PASS';
  }), genericSessionFailure);
  assert.equal(pool.calls.length, 2, 'only the lock and in-flight snapshot queries reach the client');
  discardedWithoutLeaks(pool);
});

test('client error during schema timeout setup, DDL or COMMIT rejects generically and discards without leaks', async () => {
  for (const target of ["SET lock_timeout = '2s'", 'CREATE TABLE', 'COMMIT']) {
    const pool = new FakePool();
    pool.onQuery = call => {
      if (call.sql.startsWith(target)) {
        assert.equal(pool.clients[0].listenerCount('error'), 1);
        assert.doesNotThrow(() => pool.clients[0].emit('error', new Error(CLIENT_ERROR_SECRET)));
      }
    };
    await assert.rejects(ensureWidgetStatusMailSchema(pool.asPool()), genericSessionFailure);
    assert.ok(pool.calls.at(-1)!.sql.startsWith(target), 'no subsequent SQL reaches the unusable client');
    discardedWithoutLeaks(pool);
  }
});

test('own client listener stays through secured release and never removes foreign listeners', async () => {
  for (const discard of [false, true]) {
    const pool = new FakePool(); let foreignCalls = 0;
    const foreign = () => { foreignCalls++; };
    const operation = store(pool).withLease(async () => {
      const client = pool.clients[0];
      const own = client.listeners('error')[0];
      assert.ok(own);
      client.on('error', foreign);
      const release = client.release.bind(client);
      client.release = destroy => {
        assert.deepEqual(client.listeners('error'), [own, foreign]);
        assert.equal(destroy, discard);
        if (discard) assert.doesNotThrow(() => client.emit('error', new Error(CLIENT_ERROR_SECRET)));
        release(destroy);
      };
      if (discard) assert.doesNotThrow(() => client.emit('error', new Error(CLIENT_ERROR_SECRET)));
      return 'ok';
    });
    if (discard) await assert.rejects(operation, genericSessionFailure);
    else assert.deepEqual(await operation, { acquired: true, value: 'ok' });
    assert.deepEqual(pool.clients[0].listeners('error'), [foreign]);
    assert.equal(foreignCalls, discard ? 2 : 0);
    assert.deepEqual(pool.clients[0].releaseCalls, [discard]);
    assert.equal(pool.locks.size, 0);
    noTransaction(pool);
  }
});

test('uncertain throwing release retains own error handler rather than exposing an unowned live client', async () => {
  const pool = new FakePool();
  await assert.rejects(store(pool).withLease(async () => {
    pool.clients[0].release = () => { throw new Error(CLIENT_ERROR_SECRET); };
  }), /database client release failed/);
  assert.equal(pool.clients[0].listenerCount('error'), 1);
  assert.doesNotThrow(() => pool.clients[0].emit('error', new Error(CLIENT_ERROR_SECRET)));
  assert.equal(pool.locks.size, 0);
});

test('invalid stage input is rejected before any transaction/write', async () => {
  const cases = [
    { ...INPUT, fingerprint: '' }, { ...INPUT, body: ' ' },
    { ...INPUT, configurationHash: '' }, { ...INPUT, dailyDay: '17/12/2026' },
  ];
  for (const input of cases) {
    const pool = new FakePool();
    await assert.rejects(store(pool).withLease(lease => lease.stage(input)), /required|YYYY-MM-DD/);
    assert.equal(pool.calls.some(call => call.sql === 'BEGIN'), false);
  }
});

test('explicit schema installation is bounded, additive, uses exactly two tables, own names and empty native NOTIFY', async () => {
  const pool = new FakePool();
  await ensureWidgetStatusMailSchema(pool.asPool());
  const ddl = pool.ddl.join('\n');
  assert.equal(pool.ddl.filter(sql => sql.startsWith('CREATE TABLE')).length, 2);
  assert.match(ddl, /widget_status_mail_state \( id integer PRIMARY KEY CHECK \(id = 1\), fingerprint text, last_daily_day text \)/);
  assert.match(ddl, /id uuid PRIMARY KEY/);
  for (const column of ['fingerprint', 'text_body', 'daily_day', 'configuration_hash', 'created_at', 'provider_id', 'state']) assert.ok(ddl.includes(column));
  assert.match(ddl, /CREATE UNIQUE INDEX IF NOT EXISTS widget_status_mail_one_pending ON public\.widget_status_mail_outbox \(\(1\)\) WHERE state = 'pending'/);
  assert.match(ddl, /state IN \('pending', 'accepted'\)/);
  assert.match(ddl, /state = 'pending' AND provider_id IS NULL/);
  assert.match(ddl, /state = 'accepted' AND provider_id IS NOT NULL/);
  assert.match(ddl, /pg_notify\('widget_status_mail_changed', ''\)/);
  assert.match(ddl, /AFTER INSERT OR DELETE ON public\.orders/);
  assert.match(ddl, /AFTER INSERT OR DELETE ON public\.order_items/);
  assert.match(ddl, /AFTER UPDATE OF order_id, status, order_date, first_name, last_name, total ON public\.orders/);
  assert.match(ddl, /AFTER UPDATE OF name, quantity, order_id ON public\.order_items/);
  for (const column of ['order_id', 'status', 'order_date', 'first_name', 'last_name', 'total', 'name', 'quantity']) {
    assert.ok(ddl.includes(`OLD.${column} IS DISTINCT FROM NEW.${column}`));
  }
  assert.doesNotMatch(ddl, /\bDROP\b|\bTRUNCATE\b|\bALTER TABLE\b|UPDATE public\.(?:orders|order_items)\s+(?:SET|WHERE)|CREATE EXTENSION|\bstatus\s*=|\bNOTIFY\s+widget_status_mail_changed/);
  assert.equal(pool.calls.filter(call => call.sql === 'BEGIN').length, 1);
  assert.equal(pool.calls.filter(call => call.sql === 'COMMIT').length, 1);
  assert.ok(pool.calls.some(call => call.sql === "SET lock_timeout = '2s'"));
  assert.ok(pool.calls.some(call => call.sql === "SET statement_timeout = '10s'"));
  assert.deepEqual(pool.calls.slice(-3).map(call => call.sql), ['RESET lock_timeout', 'RESET statement_timeout', 'SELECT pg_advisory_unlock($1::integer, $2::integer) AS unlocked']);
  assert.deepEqual(pool.clients[0].releaseCalls, [false]);
  assert.equal(new Set(pool.calls.map(call => call.client)).size, 1);
  await ensureWidgetStatusMailSchema(pool.asPool());
  assert.equal(pool.data.outbox.length, 0);
  assert.match(ddl, /IF NOT EXISTS \( SELECT 1 FROM pg_trigger WHERE tgrelid = 'public\.orders'::regclass AND tgname = 'widget_status_mail_orders_update' AND NOT tgisinternal \) THEN CREATE TRIGGER/);
});

test('DDL failure rolls back before both resets/unlock; never becomes PASS', async () => {
  const pool = new FakePool(); pool.failOnce(call => call.sql.startsWith('DO $widget_status_mail_triggers$'));
  await assert.rejects(ensureWidgetStatusMailSchema(pool.asPool()), /database operation failed/);
  assert.deepEqual(pool.calls.slice(-4).map(call => call.sql), ['ROLLBACK', 'RESET lock_timeout', 'RESET statement_timeout', 'SELECT pg_advisory_unlock($1::integer, $2::integer) AS unlocked']);
  assert.deepEqual(pool.clients[0].releaseCalls, [false]); noTransaction(pool);
});

test('DDL rollback/reset/unlock errors force discard and continue all cleanup attempts', async () => {
  for (const cleanupSql of ['ROLLBACK', 'RESET lock_timeout', 'RESET statement_timeout', 'pg_advisory_unlock']) {
    const pool = new FakePool(); pool.failOnce(call => call.sql.startsWith('CREATE TABLE'));
    pool.failOnce(call => call.sql.includes(cleanupSql));
    await assert.rejects(ensureWidgetStatusMailSchema(pool.asPool()), error => error instanceof AggregateError);
    assert.deepEqual(pool.clients[0].releaseCalls, [true]);
    assert.ok(pool.calls.some(call => call.sql === 'RESET lock_timeout'));
    assert.ok(pool.calls.some(call => call.sql === 'RESET statement_timeout'));
    assert.ok(pool.calls.some(call => call.sql.includes('pg_advisory_unlock')));
    assert.equal(pool.locks.size, 0);
  }
});

test('DDL timeout setup/BEGIN/COMMIT failures still reset, rollback where needed, unlock/discard safely', async () => {
  for (const target of ["SET lock_timeout = '2s'", "SET statement_timeout = '10s'", 'BEGIN', 'COMMIT']) {
    const pool = new FakePool(); pool.failOnce(call => call.sql === target);
    await assert.rejects(ensureWidgetStatusMailSchema(pool.asPool()), /database operation failed/);
    assert.ok(pool.calls.some(call => call.sql === 'RESET lock_timeout'));
    assert.ok(pool.calls.some(call => call.sql === 'RESET statement_timeout'));
    if (target === 'BEGIN' || target === 'COMMIT') {
      assert.ok(pool.calls.some(call => call.sql === 'ROLLBACK'));
      assert.ok(pool.calls.some(call => call.sql.includes('pg_advisory_unlock')));
    }
    assert.deepEqual(pool.clients[0].releaseCalls, [false]);
  }
});

test('schema lock busy rejects boundedly, does not touch DDL, resets and releases its client', async () => {
  const pool = new FakePool(); const owner = new FakeClient(pool, 99);
  pool.locks.set('369202612:2', owner);
  await assert.rejects(ensureWidgetStatusMailSchema(pool.asPool()), /schema lease is unavailable/);
  assert.equal(pool.ddl.length, 0);
  assert.equal(pool.calls.some(call => call.sql === 'BEGIN'), false);
  assert.deepEqual(pool.calls.slice(-2).map(call => call.sql), ['RESET lock_timeout', 'RESET statement_timeout']);
  assert.deepEqual(pool.clients[0].releaseCalls, [false]);
  assert.equal(pool.locks.get('369202612:2'), owner);
});

test('schema and send use different keys within private namespace; schema does not consume send lease', async () => {
  const pool = new FakePool();
  const sending = deferred(); const finishSend = deferred();
  const running = store(pool).withLease(async () => { sending.resolve(); await finishSend.promise; });
  await sending.promise;
  await ensureWidgetStatusMailSchema(pool.asPool());
  assert.equal(pool.locks.size, 1);
  finishSend.resolve(); await running;
  const locks = pool.calls.filter(call => call.sql.includes('pg_try_advisory_lock'));
  assert.deepEqual(locks.map(call => call.values), [[369202612, 1], [369202612, 2]]);
});

test('returned provider rejection or unknown outcome leaves durable pending without acknowledgement', async () => {
  for (const outcome of [{ accepted: false }, undefined]) {
    const pool = new FakePool();
    const result = await store(pool).withLease(async lease => {
      const row = await lease.stage(INPUT);
      noTransaction(pool);
      assert.equal(pool.pending?.id, row.id);
      // Same root rule as a real transport: only confirmed accepted:true with
      // a provider id is eligible for acknowledgement. The store never sends.
      assert.notEqual(outcome?.accepted, true);
      return 'deferred';
    });
    assert.deepEqual(result, { acquired: true, value: 'deferred' });
    assert.equal(pool.pending?.text_body, INPUT.body);
    assert.equal(pool.pending?.provider_id, null);
    assert.deepEqual(pool.data.state, { fingerprint: null, last_daily_day: null });
    assert.equal(pool.calls.some(call => call.sql.startsWith('UPDATE ')), false);
  }
});

test('ambiguous stage COMMIT remains error but retry safely discovers durable same id/body', async () => {
  const pool = new FakePool();
  pool.failOnce(call => call.sql === 'COMMIT', new Error('response lost after server commit'), true);
  let providerCalls = 0;
  await assert.rejects(store(pool).withLease(async lease => {
    await lease.stage(INPUT);
    providerCalls++;
  }), /database operation failed/);
  assert.equal(providerCalls, 0);
  const persisted = structuredClone(pool.pending!);
  assert.ok(persisted.id);
  const retry = await staged(pool, { ...INPUT, fingerprint: 'changed', body: 'changed' });
  assert.equal(retry.id, persisted.id); assert.equal(retry.body, persisted.text_body);
  assert.deepEqual(pool.data.state, { fingerprint: null, last_daily_day: null });
});

test('ambiguous acknowledge COMMIT is never reported as success and state/outbox are still atomic', async () => {
  const pool = new FakePool(); const row = await staged(pool);
  pool.failOnce(call => call.sql === 'COMMIT', new Error('response lost after server commit'), true);
  await assert.rejects(store(pool).withLease(lease => lease.acknowledge(row.id, 'accepted-id')), /database operation failed/);
  assert.equal(pool.pending, undefined);
  assert.equal(pool.data.outbox[0].provider_id, 'accepted-id');
  assert.deepEqual(pool.data.state, { fingerprint: INPUT.fingerprint, last_daily_day: INPUT.dailyDay });
  assert.equal(pool.locks.size, 0);
});

test('successful DDL plus failed RESET/unlock still rejects, discards and attempts remaining cleanup', async () => {
  for (const target of ['RESET lock_timeout', 'RESET statement_timeout', 'pg_advisory_unlock']) {
    const pool = new FakePool(); pool.failOnce(call => call.sql.includes(target));
    await assert.rejects(ensureWidgetStatusMailSchema(pool.asPool()), /database operation failed/);
    assert.ok(pool.calls.some(call => call.sql === 'COMMIT'));
    assert.ok(pool.calls.some(call => call.sql === 'RESET lock_timeout'));
    assert.ok(pool.calls.some(call => call.sql === 'RESET statement_timeout'));
    assert.ok(pool.calls.some(call => call.sql.includes('pg_advisory_unlock')));
    assert.deepEqual(pool.clients[0].releaseCalls, [true]);
    assert.equal(pool.locks.size, 0);
  }
});

test('uncertain schema lock response attempts both resets then discards possibly locked client', async () => {
  const pool = new FakePool();
  pool.failOnce(call => call.sql.includes('pg_try_advisory_lock'), new Error('lost lock response'), true);
  await assert.rejects(ensureWidgetStatusMailSchema(pool.asPool()), /database operation failed/);
  assert.equal(pool.ddl.length, 0);
  assert.ok(pool.calls.some(call => call.sql === 'RESET lock_timeout'));
  assert.ok(pool.calls.some(call => call.sql === 'RESET statement_timeout'));
  assert.deepEqual(pool.clients[0].releaseCalls, [true]);
  assert.equal(pool.locks.size, 0);
});
