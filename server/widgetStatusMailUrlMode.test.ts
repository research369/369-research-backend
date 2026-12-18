import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { buildWidgetSnapshot, type WidgetUrlMode } from './widgetStatusMailProjection.js';
import { runWidgetStatusMail, widgetConfig, type WidgetConfig } from './widgetStatusMailRunner.js';
import {
  WIDGET_SUBJECT,
  type WidgetSnapshot,
  type WidgetSourceDetail,
  type WidgetSourceOrder,
  type WidgetState,
  type WidgetStore,
  type WidgetTransport,
} from './widgetStatusMailContract.js';

// Synthetic fixtures only: no job startup, database, provider or network.
const NOW = new Date('2026-12-18T05:00:00.123Z');
const ORIGIN = 'https://widget.example.test';
const BASE: NodeJS.ProcessEnv = {
  WIDGET_STATUS_MAIL_ENABLED: 'true',
  WIDGET_STATUS_MAIL_FROM: 'noreply@example.test',
  WIDGET_STATUS_MAIL_TO: 'operator@example.test',
  WIDGET_STATUS_MAIL_SENDER_VERIFIED: 'true',
  WIDGET_STATUS_MAIL_EXCLUDED_STATUSES: 'versendet,zugestellt,abgeholt,storniert',
};
const ROUTE: NodeJS.ProcessEnv = {
  WIDGET_STATUS_MAIL_WAWI_ORIGIN: ORIGIN,
  WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE: `${ORIGIN}/wawi/orders?orderId={orderId}`,
  WIDGET_STATUS_MAIL_ROUTE_SOURCE_SHA: 'a'.repeat(40),
};
function config(extra: NodeJS.ProcessEnv = {}) {
  return widgetConfig({ ...BASE, ...extra })!;
}
function source(orderId: unknown = 'ORDER-001', index = 0): WidgetSourceOrder {
  return { orderId, orderDate: new Date(NOW.getTime() - index * 60_000),
    firstName: 'Ada', lastName: 'Beispiel', total: '1.00', status: 'offen' };
}
function detail(order: WidgetSourceOrder): WidgetSourceDetail {
  return { ...order, items: [{ name: 'Stored product', quantity: 2 }] };
}
function project(orders = [source()], extra: Partial<Parameters<typeof buildWidgetSnapshot>[0]> = {}) {
  return buildWidgetSnapshot({ orders, details: orders.map(detail), excludedStatuses: [], now: NOW,
    urlMode: 'empty', ...extra });
}
function forConfig(c: WidgetConfig): WidgetSnapshot {
  return project([source()], { excludedStatuses: c.excludedStatuses, urlMode: c.urlMode, orderUrl: c.orderUrl });
}
function memory() {
  const state: WidgetState = { fingerprint: null, lastDailyDay: null, pending: null };
  let stages = 0, acks = 0;
  const store: WidgetStore = { async withLease(work) {
    return { acquired: true, value: await work({
      async readState() { return structuredClone(state); },
      async stage(input) {
        assert.equal(state.pending, null);
        state.pending = { ...input, id: `fixture-${++stages}`, createdAt: NOW.toISOString() };
        return structuredClone(state.pending);
      },
      async acknowledge(id, providerId) {
        assert.equal(state.pending?.id, id);
        assert.ok(providerId);
        state.fingerprint = state.pending!.fingerprint;
        if (state.pending!.dailyDay) state.lastDailyDay = state.pending!.dailyDay;
        state.pending = null;
        acks++;
      },
    }) };
  } };
  return { state, store, counts: () => ({ stages, acks }) };
}
const accepted: WidgetTransport = async () => ({ accepted: true, providerId: 'synthetic-provider' });
function run(c: WidgetConfig, m: ReturnType<typeof memory>, transport: WidgetTransport,
  snapshot: () => Promise<WidgetSnapshot> = async () => forConfig(c)) {
  return runWidgetStatusMail({ config: c, store: m.store, snapshot, transport, now: NOW, clock: () => NOW });
}

for (const [label, variables] of [
  ['missing route variables', {}],
  ['malformed and malicious variables', { WIDGET_STATUS_MAIL_WAWI_ORIGIN: 'not a URL',
    WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE: 'javascript:alert(1)?token={orderId}',
    WIDGET_STATUS_MAIL_ROUTE_SOURCE_SHA: 'unverified' }],
  ['configured fake detail URL', { WIDGET_STATUS_MAIL_WAWI_ORIGIN: 'https://fake.example.test',
    WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE: 'https://fake.example.test/wawi/orders?orderId={orderId}',
    WIDGET_STATUS_MAIL_ROUTE_SOURCE_SHA: 'f'.repeat(40) }],
] as const) {
  test(`explicit empty permits ${label} and produces only present empty URL fields`, () => {
    const c = config({ WIDGET_STATUS_MAIL_URL_MODE: 'empty', ...variables });
    assert.equal(c.urlMode, 'empty');
    assert.equal(c.orderUrl('ANY'), '');
    const result = forConfig(c);
    for (const row of JSON.parse(JSON.stringify(result.payload)).orders) {
      assert.ok(Object.hasOwn(row, 'url'));
      assert.equal(row.url, '');
    }
  });
}

test('empty projection never executes even a throwing URL callback, including all 41 orders', () => {
  const orders = Array.from({ length: 41 }, (_, index) => source(`ORDER-${String(index).padStart(3, '0')}`, index));
  let calls = 0;
  const result = project(orders, { orderUrl: () => { calls++; throw Error('must not execute'); } });
  assert.equal(calls, 0);
  assert.equal(result.payload.orders.length, 40);
  assert.equal(result.payload.totalOpenValue, 41);
  assert.ok(result.payload.orders.every(row => Object.hasOwn(row, 'url') && row.url === ''));
  const all = project(orders, { orderUrl: () => { calls++; return 'https://fake.example.test/login?token=secret'; } });
  assert.deepEqual(all, result);
  assert.equal(calls, 0);
});

test('empty mode retains exact DTO, subject and JSON block without adding mode to payload', async () => {
  const c = config({ WIDGET_STATUS_MAIL_URL_MODE: 'empty' });
  const result = forConfig(c);
  assert.deepEqual(Object.keys(result.payload), ['generatedAt', 'currency', 'totalOpenValue', 'orders']);
  assert.deepEqual(Object.keys(result.payload.orders[0]), ['number', 'createdAt', 'customer', 'total', 'status', 'url', 'items']);
  assert.deepEqual(result.payload.orders[0].items, [{ name: 'Stored product', qty: 2 }]);
  const m = memory();
  assert.equal(await run(c, m, async input => {
    assert.equal(input.subject, WIDGET_SUBJECT);
    assert.equal(input.text, `===WIDGET-JSON===\n${JSON.stringify(result.payload)}\n===END===`);
    return accepted(input);
  }), 'accepted');
  assert.deepEqual(m.counts(), { stages: 1, acks: 1 });
});

test('empty full fingerprint includes 41st detail even though Top40 and full sum are unchanged', () => {
  const orders = Array.from({ length: 41 }, (_, index) => source(`ORDER-${String(index).padStart(3, '0')}`, index));
  const before = project(orders);
  const details = orders.map(detail);
  details[40] = { ...details[40], items: [{ name: 'Changed invisible product', quantity: 3 }] };
  const after = project(orders, { details });
  assert.equal(before.payload.totalOpenValue, 41);
  assert.equal(before.payload.orders.length, 40);
  assert.deepEqual(before.payload, after.payload);
  assert.notEqual(before.fingerprint, after.fingerprint);
  const full = { currency: 'EUR', totalOpenValue: 41,
    orders: orders.map(order => ({ number: order.orderId, createdAt: (order.orderDate as Date).toISOString(),
      customer: 'Ada Beispiel', total: 1, status: 'offen', url: '', items: [{ name: 'Stored product', qty: 2 }] })) };
  assert.equal(before.fingerprint, createHash('sha256').update(JSON.stringify(full)).digest('hex'));
  const removed = project(orders.slice(0, 40));
  assert.deepEqual(before.payload.orders, removed.payload.orders);
  assert.equal(removed.payload.totalOpenValue, 40);
  assert.notEqual(before.fingerprint, removed.fingerprint);
});

test('empty still rejects missing or invalid invisible details instead of partially projecting', () => {
  const orders = Array.from({ length: 41 }, (_, index) => source(`ORDER-${index}`, index));
  const details = orders.map(detail);
  assert.throws(() => project(orders, { details: details.slice(0, 40) }), /missing detail/);
  details[40] = { ...details[40], items: [] };
  assert.throws(() => project(orders, { details }), /items/);
});

for (const mode of ['', 'EMPTY', 'DETAIL', 'auto', 'disabled', ' empty ', 'detail ', 'null']) {
  test(`unknown configured or snapshot mode fails closed: ${JSON.stringify(mode)}`, () => {
    assert.throws(() => config({ ...ROUTE, WIDGET_STATUS_MAIL_URL_MODE: mode }), /URL_MODE/);
    let calls = 0;
    assert.throws(() => project([], { urlMode: mode as WidgetUrlMode, orderUrl: () => { calls++; return ''; } }), /url mode/);
    assert.equal(calls, 0);
  });
}

test('null runtime snapshot mode is not absence and fails closed', () => {
  assert.throws(() => project([], { urlMode: null as unknown as WidgetUrlMode }), /url mode/);
});

for (const mode of [undefined, 'detail'] as const) {
  test(`${mode === undefined ? 'absent mode' : 'explicit detail'} requires a route and never auto-switches to empty`, () => {
    assert.throws(() => config({ WIDGET_STATUS_MAIL_URL_MODE: mode }), /DETAIL_ROUTE/);
    for (const key of Object.keys(ROUTE)) {
      assert.throws(() => config({ ...ROUTE, [key]: undefined, WIDGET_STATUS_MAIL_URL_MODE: mode }), /DETAIL_ROUTE/);
    }
    const c = config({ ...ROUTE, WIDGET_STATUS_MAIL_URL_MODE: mode });
    assert.equal(c.urlMode, 'detail');
    assert.equal(forConfig(c).payload.orders[0].url, `${ORIGIN}/wawi/orders?orderId=ORDER-001`);
  });
}

test('absent mode and explicit detail have identical active configuration hashes', () => {
  assert.equal(config(ROUTE).configurationHash, config({ ...ROUTE, WIDGET_STATUS_MAIL_URL_MODE: 'detail' }).configurationHash);
});

for (const sha of ['', 'a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), 'g'.repeat(40), ` ${'a'.repeat(40)}`]) {
  test(`detail requires the exact lowercase SHA40hex: ${JSON.stringify(sha)}`, () => {
    assert.throws(() => config({ ...ROUTE, WIDGET_STATUS_MAIL_URL_MODE: 'detail', WIDGET_STATUS_MAIL_ROUTE_SOURCE_SHA: sha }), /DETAIL_ROUTE/);
  });
}

for (const [label, variables] of [
  ['list route', { WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE: `${ORIGIN}/wawi/orders` }],
  ['path ID', { WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE: `${ORIGIN}/wawi/orders/{orderId}` }],
  ['other wawi route', { WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE: `${ORIGIN}/wawi/invoices?orderId={orderId}` }],
  ['two placeholders', { WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE: `${ORIGIN}/wawi/orders?orderId={orderId}&again={orderId}` }],
  ['extra parameter', { WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE: `${ORIGIN}/wawi/orders?orderId={orderId}&view=compact` }],
  ['fragment', { WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE: `${ORIGIN}/wawi/orders?orderId={orderId}#details` }],
  ['foreign origin', { WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE: `https://other.example.test/wawi/orders?orderId={orderId}` }],
  ['encoded route alias', { WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE: `${ORIGIN}/wawi/%6frders?orderId={orderId}` }],
  ['HTTP', { WIDGET_STATUS_MAIL_WAWI_ORIGIN: 'http://widget.example.test', WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE: 'http://widget.example.test/wawi/orders?orderId={orderId}' }],
  ['credential origin', { WIDGET_STATUS_MAIL_WAWI_ORIGIN: 'https://user:pass@widget.example.test', WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE: 'https://user:pass@widget.example.test/wawi/orders?orderId={orderId}' }],
  ['origin trailing slash', { WIDGET_STATUS_MAIL_WAWI_ORIGIN: `${ORIGIN}/`, WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE: `${ORIGIN}//wawi/orders?orderId={orderId}` }],
  ['malformed origin', { WIDGET_STATUS_MAIL_WAWI_ORIGIN: 'not a URL', WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE: 'not a URL/wawi/orders?orderId={orderId}' }],
] as const) {
  test(`configured detail rejects ${label}, including absent-mode compatibility`, () => {
    for (const mode of [undefined, 'detail']) {
      assert.throws(() => config({ ...ROUTE, ...variables, WIDGET_STATUS_MAIL_URL_MODE: mode }), /DETAIL_ROUTE/);
    }
  });
}

for (const id of [17, 'ORDER-A/B &C?D#E%F', 'ORDER-A%2FB', 'ORDER-Ä-α', "ORDER-quote'", 'ORDER-!()*']) {
  test(`detail encodes the canonical ID once and preserves exact URL: ${JSON.stringify(id)}`, () => {
    const c = config({ ...ROUTE, WIDGET_STATUS_MAIL_URL_MODE: 'detail' });
    const canonical = String(id);
    const expected = `${ORIGIN}/wawi/orders?orderId=${encodeURIComponent(canonical)}`;
    let calls = 0;
    const result = project([source(id)], { urlMode: c.urlMode, orderUrl: value => {
      calls++;
      assert.equal(value, canonical);
      return c.orderUrl(value);
    } });
    assert.equal(calls, 1);
    assert.equal(c.orderUrl(canonical), expected);
    assert.equal(result.payload.orders[0].number, canonical);
    assert.equal(result.payload.orders[0].url, expected);
    assert.equal(new URL(expected).searchParams.get('orderId'), canonical);
  });
}

for (const url of ['', `${ORIGIN}/wawi/orders`, `${ORIGIN}/orders/ORDER-001`,
  `${ORIGIN}/wawi/orders?orderId=OTHER`, `${ORIGIN}/wawi/orders?orderId=ORDER-001&view=compact`,
  `${ORIGIN}/wawi/orders?orderId=ORDER-001#details`]) {
  test(`explicit detail projection rejects nonexact URL: ${JSON.stringify(url)}`, () => {
    assert.throws(() => project([source()], { urlMode: 'detail', orderUrl: () => url }), /url/);
  });
}

test('empty is not globally allowed: default detail requires a callback and rejects empty URLs', () => {
  assert.throws(() => project([source()], { urlMode: undefined }), /input/);
  assert.throws(() => project([source()], { urlMode: undefined, orderUrl: () => '' }), /url/);
  assert.throws(() => project([source()], { urlMode: 'detail', orderUrl: () => '' }), /url/);
  const old = project([source()], { urlMode: undefined, orderUrl: id => `${ORIGIN}/orders/${id}?view=compact#details` });
  assert.equal(old.payload.orders[0].url, `${ORIGIN}/orders/ORDER-001?view=compact#details`);
});

test('explicit detail enforces common origin even for the invisible 41st order', () => {
  const orders = Array.from({ length: 41 }, (_, index) => source(`ORDER-${index}`, index));
  assert.throws(() => project(orders, { urlMode: 'detail', orderUrl: id =>
    `${id === 'ORDER-40' ? 'https://other.example.test' : ORIGIN}/wawi/orders?orderId=${encodeURIComponent(id)}` }), /url origin/);
});

test('empty hash binds mode and only active sender, recipient and status settings', () => {
  const c = config({ WIDGET_STATUS_MAIL_URL_MODE: 'empty' });
  assert.equal(c.configurationHash, config({ ...ROUTE, WIDGET_STATUS_MAIL_URL_MODE: 'empty' }).configurationHash);
  assert.equal(c.configurationHash, config({ WIDGET_STATUS_MAIL_URL_MODE: 'empty',
    WIDGET_STATUS_MAIL_WAWI_ORIGIN: 'javascript:evil', WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE: 'malicious',
    WIDGET_STATUS_MAIL_ROUTE_SOURCE_SHA: 'bad', UNRELATED: 'ignored' }).configurationHash);
  assert.notEqual(c.configurationHash, config({ ...ROUTE, WIDGET_STATUS_MAIL_URL_MODE: 'detail' }).configurationHash);
  for (const changes of [
    { WIDGET_STATUS_MAIL_FROM: 'other@example.test' }, { WIDGET_STATUS_MAIL_TO: 'other@example.test' },
    { WIDGET_STATUS_MAIL_EXCLUDED_STATUSES: 'versendet,storniert' },
  ]) assert.notEqual(c.configurationHash, config({ WIDGET_STATUS_MAIL_URL_MODE: 'empty', ...changes }).configurationHash);
  assert.match(c.configurationHash, /^[a-f0-9]{64}$/);
});

test('detail hash binds the active route source and exact origin/template', () => {
  const c = config({ ...ROUTE, WIDGET_STATUS_MAIL_URL_MODE: 'detail' });
  assert.notEqual(c.configurationHash, config({ ...ROUTE, WIDGET_STATUS_MAIL_ROUTE_SOURCE_SHA: 'b'.repeat(40) }).configurationHash);
  assert.notEqual(c.configurationHash, config({ ...ROUTE, WIDGET_STATUS_MAIL_WAWI_ORIGIN: 'https://other.example.test',
    WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE: 'https://other.example.test/wawi/orders?orderId={orderId}' }).configurationHash);
});

for (const [beforeMode, afterMode] of [['detail', 'empty'], ['empty', 'detail']] as const) {
  test(`${beforeMode} to ${afterMode} blocks old pending without restage, rewrite, ACK or transport`, async () => {
    const before = config({ ...ROUTE, WIDGET_STATUS_MAIL_URL_MODE: beforeMode });
    const after = config({ ...ROUTE, WIDGET_STATUS_MAIL_URL_MODE: afterMode });
    const m = memory();
    const attempts: Parameters<WidgetTransport>[0][] = [];
    assert.equal(await run(before, m, async input => { attempts.push(input); return { accepted: false }; }), 'retry');
    const persisted = structuredClone(m.state);
    assert.equal(await run(after, m, async () => { throw Error('must not transport'); },
      async () => { throw Error('must not snapshot'); }), 'blocked');
    assert.deepEqual(m.state, persisted);
    assert.deepEqual(m.counts(), { stages: 1, acks: 0 });
    assert.equal(await run(before, m, async input => { attempts.push(input); return accepted(input); },
      async () => { throw Error('must use pending'); }), 'accepted');
    assert.deepEqual(attempts[0], attempts[1]);
    assert.deepEqual(m.counts(), { stages: 1, acks: 1 });
  });
}

test('pre-mode configuration hash pending remains blocked rather than migrated or erased', async () => {
  const c = config(ROUTE);
  const m = memory();
  assert.equal(await run(c, m, async () => ({ accepted: false })), 'retry');
  const { from, to, excludedStatuses } = c;
  m.state.pending!.configurationHash = createHash('sha256').update(JSON.stringify({ from, to, excludedStatuses,
    template: ROUTE.WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE, origin: ROUTE.WIDGET_STATUS_MAIL_WAWI_ORIGIN,
    routeSource: ROUTE.WIDGET_STATUS_MAIL_ROUTE_SOURCE_SHA })).digest('hex');
  const persisted = structuredClone(m.state);
  assert.notEqual(m.state.pending!.configurationHash, c.configurationHash);
  assert.equal(await run(c, m, async () => { throw Error('must not transport'); },
    async () => { throw Error('must not snapshot'); }), 'blocked');
  assert.deepEqual(m.state, persisted);
  assert.deepEqual(m.counts(), { stages: 1, acks: 0 });
});

test('empty pending retries with identical keys and body despite inactive route configuration changes', async () => {
  const c = config({ WIDGET_STATUS_MAIL_URL_MODE: 'empty' });
  const m = memory();
  const attempts: Parameters<WidgetTransport>[0][] = [];
  assert.equal(await run(c, m, async input => { attempts.push(input); throw Error('unknown outcome'); }), 'retry');
  const after = config({ ...ROUTE, WIDGET_STATUS_MAIL_URL_MODE: 'empty' });
  assert.equal(await run(after, m, async input => { attempts.push(input); return accepted(input); },
    async () => { throw Error('must not rebuild pending'); }), 'accepted');
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(JSON.parse(attempts[0].text.split('\n')[1]).orders[0].url, '');
  assert.deepEqual(m.counts(), { stages: 1, acks: 1 });
});
