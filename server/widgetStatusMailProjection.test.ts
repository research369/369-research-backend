import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildWidgetSnapshot,
  widgetBody,
  berlinTimestamp,
  berlinDailyDay,
  nextBerlinSix,
} from './widgetStatusMailProjection.js';
import {
  WIDGET_SUBJECT,
  WIDGET_STATUSES,
  type WidgetOrderStatus,
  type WidgetSourceDetail,
  type WidgetSourceOrder,
} from './widgetStatusMailContract.js';

// Synthetic fixtures only; no router, customer source, database, transport or network.
const NOW = new Date('2026-12-17T05:00:00.123Z');
const orderUrl = (id: string) => `https://widget.example.test/orders/${encodeURIComponent(id)}`;
function order(overrides: Partial<WidgetSourceOrder> = {}): WidgetSourceOrder {
  return {
    orderId: 'ORDER-001', orderDate: '2026-12-16T12:00:00+01:00',
    firstName: 'Ada', lastName: 'Beispiel', total: '12.30', status: 'offen',
    ...overrides,
  };
}
function detail(source: WidgetSourceOrder, overrides: Partial<WidgetSourceDetail> = {}): WidgetSourceDetail {
  return { ...source, items: [{ name: 'BPC-157', quantity: 2 }], ...overrides };
}
function snapshot(orders = [order()], details = orders.map(source => detail(source)), extra: {
  excludedStatuses?: WidgetOrderStatus[]; now?: Date; orderUrl?: (id: string) => string;
} = {}) {
  return buildWidgetSnapshot({ orders, details, excludedStatuses: [], now: NOW, orderUrl, ...extra });
}
function rejectOrder(overrides: Partial<WidgetSourceOrder>): void {
  assert.throws(() => snapshot([order(overrides)]), /Invalid widget source/);
}
function fortyOne(): WidgetSourceOrder[] {
  return Array.from({ length: 41 }, (_, index) => order({
    orderId: `ORDER-${String(index + 1).padStart(3, '0')}`,
    orderDate: new Date(Date.UTC(2026, 11, 17, 0, 0, 0) - index * 60000),
    total: '1.00',
  }));
}

test('projects exactly the public DTO fields and keeps source orderId/date/name/status', () => {
  const source = order({ orderId: 17, orderDate: new Date('2026-12-16T11:00:00Z') });
  const result = snapshot([source]);
  assert.deepEqual(result.payload, {
    generatedAt: '2026-12-17T06:00:00.123+01:00', currency: 'EUR', totalOpenValue: 12.3,
    orders: [{
      number: '17', createdAt: '2026-12-16T11:00:00.000Z', customer: 'Ada Beispiel',
      total: 12.3, status: 'offen', url: orderUrl('17'), items: [{ name: 'BPC-157', qty: 2 }],
    }],
  });
  assert.match(result.fingerprint, /^[a-f0-9]{64}$/);
});

test('items are read from get details, never list items; dosage is not appended', () => {
  const source = order({ items: [{ name: 'Wrong list product', quantity: 99 }], dosage: '10 mg' });
  const result = snapshot([source], [detail(source, {
    firstName: 'Different', lastName: 'Detail', items: [{ name: 'Produkt wie gespeichert', quantity: '3', dosage: '5 mg' }],
  })]);
  assert.deepEqual(result.payload.orders[0].items, [{ name: 'Produkt wie gespeichert', qty: 3 }]);
  assert.equal(result.payload.orders[0].customer, 'Ada Beispiel');
});

test('no implicit delivered, picked-up or cancelled exclusions', () => {
  const sources = WIDGET_STATUSES.map((status, index) => order({ orderId: String(index), status }));
  assert.equal(snapshot(sources).payload.orders.length, WIDGET_STATUSES.length);
});

test('only explicit excluded statuses are filtered and need no detail', () => {
  const a = order();
  const b = order({ orderId: 'ORDER-002', status: 'zugestellt', total: '999.00' });
  const result = snapshot([a, b], [detail(a)], { excludedStatuses: ['zugestellt'] });
  assert.deepEqual(result.payload.orders.map(row => row.number), ['ORDER-001']);
  assert.equal(result.payload.totalOpenValue, 12.3);
});

test('0.1 + 0.2 uses exact integer cents, never floating point addition', () => {
  const sources = [order({ total: 0.1 }), order({ orderId: 'ORDER-002', total: '0.20' })];
  assert.equal(snapshot(sources).payload.totalOpenValue, 0.3);
});

test('zero total is a valid value, including decimal zero', () => {
  for (const total of [0, '0', '0.00']) {
    const result = snapshot([order({ total })]);
    assert.equal(result.payload.orders[0].total, 0);
    assert.equal(result.payload.totalOpenValue, 0);
  }
});

for (const [label, total] of [
  ['null', null], ['undefined', undefined], ['NaN', NaN], ['infinite', Infinity],
  ['exponent', '1e2'], ['negative exponent', '1e-2'], ['three decimals', '1.001'],
  ['comma decimal', '1,20'], ['empty', ''], ['whitespace', ' 1.00 '],
  ['boolean', false], ['unsafe cent range', '90071992547409.92'],
] as const) {
  test(`rejects ${label} total instead of coercing or rounding`, () => rejectOrder({ total }));
}

test('aggregate cent range is checked even when individual totals fit', () => {
  const sources = [order({ total: '90071992547409.90' }), order({ orderId: 'ORDER-002', total: '0.02' })];
  assert.throws(() => snapshot(sources), /totalOpenValue range/);
});

test('41st order item change affects fingerprint although payload is capped at 40', () => {
  const sources = fortyOne();
  const before = snapshot(sources);
  const details = sources.map(source => detail(source));
  details[40] = detail(sources[40], { items: [{ name: 'Changed final product', quantity: 2 }] });
  const after = snapshot(sources, details);
  assert.equal(before.payload.orders.length, 40);
  assert.equal(before.payload.totalOpenValue, 41);
  assert.deepEqual(before.payload, after.payload);
  assert.notEqual(before.fingerprint, after.fingerprint);
});

test('disappearance of the 41st order changes full fingerprint and aggregate', () => {
  const sources = fortyOne();
  const before = snapshot(sources);
  const after = snapshot(sources.slice(0, 40));
  assert.deepEqual(before.payload.orders, after.payload.orders);
  assert.equal(after.payload.totalOpenValue, 40);
  assert.notEqual(before.fingerprint, after.fingerprint);
});

test('invalid detail in the 41st order aborts the whole snapshot, not just the visible page', () => {
  const sources = fortyOne();
  const details = sources.map(source => detail(source));
  details[40] = detail(sources[40], { items: [] });
  assert.throws(() => snapshot(sources, details), /items/);
});

test('last order disappearing produces empty orders and exact zero, with new fingerprint', () => {
  const before = snapshot();
  const after = snapshot([]);
  assert.deepEqual(after.payload.orders, []);
  assert.equal(after.payload.totalOpenValue, 0);
  assert.notEqual(before.fingerprint, after.fingerprint);
});

test('deterministic date-descending orderId tie sort ignores input and detail order', () => {
  const sources = [
    order({ orderId: 'B' }), order({ orderId: 'A' }),
    order({ orderId: 'Z', orderDate: '2026-12-17T00:00:00Z' }),
    order({ orderId: 'C', orderDate: '2026-12-15T00:00:00Z' }),
  ];
  const before = snapshot(sources);
  const after = snapshot([...sources].reverse(), sources.map(source => detail(source)).reverse());
  assert.deepEqual(before.payload.orders.map(row => row.number), ['Z', 'A', 'B', 'C']);
  assert.deepEqual(before, after);
});

test('item order is stable without dropping duplicate items', () => {
  const source = order();
  const rows = [{ name: 'Zeta', quantity: 1 }, { name: 'Alpha', quantity: 2 }, { name: 'Alpha', quantity: 1 }];
  const before = snapshot([source], [detail(source, { items: rows })]);
  const after = snapshot([source], [detail(source, { items: [...rows].reverse() })]);
  assert.deepEqual(before, after);
  assert.deepEqual(before.payload.orders[0].items, [
    { name: 'Alpha', qty: 1 }, { name: 'Alpha', qty: 2 }, { name: 'Zeta', qty: 1 },
  ]);
});

test('fingerprint excludes generatedAt but includes all public order properties', () => {
  const before = snapshot();
  const later = snapshot([order()], undefined, { now: new Date('2027-01-01T00:00:00Z') });
  assert.notEqual(before.payload.generatedAt, later.payload.generatedAt);
  assert.equal(before.fingerprint, later.fingerprint);
  for (const changes of [
    { firstName: 'Bea' }, { status: 'bezahlt' }, { total: '12.31' },
    { orderDate: '2026-12-16T12:00:01+01:00' }, { orderId: 'NEW' },
  ]) assert.notEqual(before.fingerprint, snapshot([order(changes)]).fingerprint);
  assert.notEqual(before.fingerprint, snapshot([order()], undefined, {
    orderUrl: id => `https://widget.example.test/orders/${id}?view=compact`,
  }).fingerprint);
});

test('unknown status fails closed even if caller tries to exclude it', () => {
  rejectOrder({ status: 'pending' });
  assert.throws(() => snapshot([order({ status: 'pending' })], [], {
    excludedStatuses: ['pending' as WidgetOrderStatus],
  }), /status/);
  assert.throws(() => snapshot([order({ status: 'pending' })], [], {
    excludedStatuses: ['zugestellt'],
  }), /status/);
});

test('missing detail never becomes empty items or a partial mail', () => {
  assert.throws(() => snapshot([order()], []), /missing detail/);
});

test('mismatched detail identity and unlisted details fail closed', () => {
  const source = order();
  assert.throws(() => snapshot([source], [detail(source, { orderId: 'OTHER' })]), /identity/);
  assert.throws(() => snapshot([], [detail(source)]), /identity/);
});

test('duplicate list IDs, including canonical numeric/string identity, are rejected', () => {
  assert.throws(() => snapshot([order(), order()]), /duplicate orderId/);
  assert.throws(() => snapshot([order({ orderId: 1 }), order({ orderId: '1' })]), /duplicate orderId/);
});

test('duplicate get details are rejected rather than arbitrarily selected', () => {
  const source = order();
  assert.throws(() => snapshot([source], [detail(source), detail(source)]), /duplicate detail/);
});

for (const [label, changes] of [
  ['status', { status: 'bezahlt' }], ['unknown status', { status: 'pending' }],
  ['total', { total: '12.31' }], ['date', { orderDate: '2026-12-16T12:00:01+01:00' }],
  ['null total', { total: null }], ['invalid date', { orderDate: 'not-a-date' }],
] as const) {
  test(`rejects inconsistent or invalid detail ${label}`, () => {
    const source = order();
    assert.throws(() => snapshot([source], [detail(source, changes)]), /Invalid widget source/);
  });
}

test('equivalent detail amount/date representations preserve source list projection', () => {
  const source = order();
  assert.deepEqual(snapshot([source]), snapshot([source], [detail(source, {
    total: 12.3, orderDate: new Date('2026-12-16T11:00:00.000Z'),
  })]));
});

for (const [label, items] of [
  ['empty', []], ['null', null], ['missing', undefined], ['not array', {}],
  ['null item', [null]], ['missing name', [{ quantity: 1 }]],
  ['empty name', [{ name: '', quantity: 1 }]], ['missing quantity', [{ name: 'Product' }]],
  ['negative qty', [{ name: 'Product', quantity: -1 }]],
  ['zero qty', [{ name: 'Product', quantity: 0 }]],
  ['NaN qty', [{ name: 'Product', quantity: NaN }]],
  ['fractional qty', [{ name: 'Product', quantity: 1.5 }]],
  ['exponent qty', [{ name: 'Product', quantity: '1e2' }]],
] as const) {
  test(`rejects ${label} items and never sends a partly valid detail`, () => {
    const source = order();
    assert.throws(() => snapshot([source], [detail(source, { items })]), /items/);
  });
}

test('sparse item arrays and a bad row after a good row are not silently dropped', () => {
  const source = order();
  const sparse = new Array(1);
  assert.throws(() => snapshot([source], [detail(source, { items: sparse })]), /items/);
  assert.throws(() => snapshot([source], [detail(source, {
    items: [{ name: 'Good', quantity: 1 }, { name: 'Bad', quantity: -1 }],
  })]), /items/);
});

test('privacy projection excludes emails, addresses, phone, notes, internal IDs and SKUs', () => {
  const source = order({
    email: 'private@example.test', address: 'Private Street', phone: '+4900000', notes: 'internal-note',
    id: 'internal-id', customerId: 'private-customer-id', sku: 'private-sku',
  });
  const result = snapshot([source], [detail(source, {
    items: [{ name: 'BPC-157', quantity: 2, id: 'item-id', sku: 'item-sku', notes: 'private-item-note' }],
  })]);
  const serialized = JSON.stringify(result);
  for (const forbidden of ['private@', 'Private Street', '+4900000', 'internal-note', 'internal-id',
    'private-customer-id', 'private-sku', 'item-id', 'item-sku', 'private-item-note']) {
    assert.ok(!serialized.includes(forbidden));
  }
  assert.equal(result.fingerprint, snapshot().fingerprint);
});

for (const [label, value] of [
  ['CRLF header injection', 'Ada\r\nBcc: attacker@example.test'],
  ['tab', 'Ada\tBeispiel'], ['null byte', 'Ada\u0000'], ['bidi control', 'Ada\u202e'],
  ['embedded email', 'Ada person@example.test'], ['embedded HTTPS URL', 'Ada https://example.test'],
  ['bare URL', 'Ada example.test'], ['www URL', 'Ada www.example.test'],
  ['secret marker', 'Ada api_key=abc'], ['bearer marker', 'Ada Bearer abc'],
  ['token marker', 'Ada token=abc'], ['private-key marker', 'Ada -----BEGIN PRIVATE KEY-----'],
] as const) {
  test(`rejects ${label} in both names and product names without echoing source`, () => {
    rejectOrder({ firstName: value });
    rejectOrder({ lastName: value });
    const source = order();
    assert.throws(() => snapshot([source], [detail(source, { items: [{ name: value, quantity: 1 }] })]),
      error => error instanceof Error && !error.message.includes(value));
  });
}

test('normalizes only outer name whitespace without mutating orders or their fingerprint', () => {
  const source = order({ firstName: '  Ada\u00a0', lastName: '\u00a0Beispiel  ' });
  const before = { ...source };
  const result = snapshot([source]);
  assert.equal(result.payload.orders[0].customer, 'Ada Beispiel');
  assert.equal(result.fingerprint, snapshot().fingerprint);
  assert.deepEqual(source, before);
  assert.equal(snapshot([order({ firstName: '  ', lastName: ' Beispiel ' })]).payload.orders[0].customer, 'Beispiel');
  rejectOrder({ firstName: '  ', lastName: '\u00a0' });
});

test('rejects boundary control characters before name trimming', () => {
  for (const value of ['\tAda', 'Ada\n', '\rAda', 'Ada\u202e', ' Ada\r\n ']) {
    rejectOrder({ firstName: value });
    rejectOrder({ lastName: value });
  }
});

test('product names retain strict padding validation', () => {
  const source = order();
  assert.throws(() => snapshot([source], [detail(source, { items: [{ name: ' Ada', quantity: 1 }] })]), /items.name/);
});

test('does not invent, concatenate dosage or truncate stored names', () => {
  const source = order({ firstName: 'Éva-Marie', lastName: 'von Beispiel' });
  const name = 'Produkt „wie gespeichert“ ' + 'x'.repeat(400);
  const result = snapshot([source], [detail(source, { items: [{ name, quantity: 1, dosage: '10 mg' }] })]);
  assert.equal(result.payload.orders[0].customer, 'Éva-Marie von Beispiel');
  assert.equal(result.payload.orders[0].items[0].name, name);
  assert.equal(snapshot([order({ firstName: '', lastName: 'Beispiel' })]).payload.orders[0].customer, 'Beispiel');
  rejectOrder({ firstName: '', lastName: '' });
  rejectOrder({ firstName: null });
});

for (const [label, value] of [
  ['no offset', '2026-12-16T12:00:00'], ['date only', '2026-12-16'],
  ['non-ISO', 'December 16, 2026'], ['invalid Date', new Date(NaN)], ['null', null],
  ['numeric epoch', 1797422400000], ['February rollover', '2026-02-30T12:00:00Z'],
  ['non-leap February', '2026-02-29T12:00:00Z'], ['invalid month', '2026-13-01T00:00:00Z'],
  ['invalid hour', '2026-12-16T24:00:00Z'], ['invalid offset', '2026-12-16T12:00:00+25:00'],
] as const) {
  test(`rejects malformed source date: ${label}`, () => rejectOrder({ orderDate: value }));
}

test('accepts explicit offset ISO and valid leap day, canonicalized to UTC', () => {
  const result = snapshot([order({ orderDate: '2024-02-29T12:00:00.123+02:00' })]);
  assert.equal(result.payload.orders[0].createdAt, '2024-02-29T10:00:00.123Z');
});

for (const [label, url] of [
  ['HTTP', 'http://widget.example.test/orders/1'], ['relative', '/orders/1'],
  ['credentials', 'https://user:pass@widget.example.test/orders/1'],
  ['login path', 'https://widget.example.test/login'],
  ['encoded login path', 'https://widget.example.test/%6cogin'],
  ['login subpath', 'https://widget.example.test/account/sign-in/1'],
  ['token query', 'https://widget.example.test/orders/1?token=abc'],
  ['encoded secret key', 'https://widget.example.test/orders/1?api%5Fkey=abc'],
  ['signed query', 'https://widget.example.test/orders/1?X-Amz-Signature=abc'],
  ['session query', 'https://widget.example.test/orders/1?sessionId=abc'],
  ['login code query', 'https://widget.example.test/orders/1?code=abc'],
  ['secret value', 'https://widget.example.test/orders/1?view=Bearer%20abc'],
  ['email query', 'https://widget.example.test/orders/1?email=person%40example.test'],
  ['header injection', 'https://widget.example.test/orders/1\r\n'],
  ['encoded control', 'https://widget.example.test/orders/%0A'],
  ['nested URL', 'https://widget.example.test/orders/1?next=https%3A%2F%2Fother.example.test'],
  ['fragment secret', 'https://widget.example.test/orders/1#token=abc'],
  ['backslash', 'https://widget.example.test\\@other.example.test/orders/1'],
] as const) {
  test(`rejects unsafe URL: ${label}`, () => {
    assert.throws(() => snapshot([order()], undefined, { orderUrl: () => url }), /url/);
  });
}

test('all generated URLs must share one HTTPS origin, including the invisible 41st', () => {
  const sources = fortyOne();
  assert.throws(() => snapshot(sources, undefined, {
    orderUrl: id => id === 'ORDER-041' ? 'https://other.example.test/orders/41' : orderUrl(id),
  }), /origin/);
});

test('safe same-origin URLs may use non-secret query parameters', () => {
  const result = snapshot([order()], undefined, {
    orderUrl: id => `${orderUrl(id)}?view=compact&orderId=${id}#details`,
  });
  assert.equal(result.payload.orders[0].url, `${orderUrl('ORDER-001')}?view=compact&orderId=ORDER-001#details`);
});

test('invalid IDs and invalid now fail closed', () => {
  for (const orderId of [null, undefined, {}, '', NaN, 1.5, 'id\n', 'id@private.test']) rejectOrder({ orderId });
  assert.throws(() => snapshot([order()], undefined, { now: new Date(NaN) }), /now/);
});

test('exact body contains only the single JSON block, never the subject', () => {
  const payload = snapshot().payload;
  assert.equal(widgetBody(payload), `===WIDGET-JSON===\n${JSON.stringify(payload)}\n===END===`);
  assert.ok(!widgetBody(payload).includes(WIDGET_SUBJECT));
  assert.equal(JSON.parse(widgetBody(payload).split('\n')[1]).currency, 'EUR');
});

test('JSON.stringify escapes block/header injection instead of interpolating free text', () => {
  const payload = snapshot().payload;
  payload.orders[0].items[0].name = 'x\n===END===\n===WIDGET-JSON===\n{"injected":true}';
  const body = widgetBody(payload);
  assert.equal(body.split('\n').length, 3);
  assert.equal(JSON.parse(body.split('\n')[1]).orders[0].items[0].name, payload.orders[0].items[0].name);
});

test('Berlin timestamps use real winter and summer offsets and retain milliseconds', () => {
  assert.equal(berlinTimestamp(NOW), '2026-12-17T06:00:00.123+01:00');
  assert.equal(berlinTimestamp(new Date('2026-07-01T04:00:00Z')), '2026-07-01T06:00:00.000+02:00');
  assert.equal(berlinTimestamp(new Date('2026-03-29T00:59:59Z')), '2026-03-29T01:59:59.000+01:00');
  assert.equal(berlinTimestamp(new Date('2026-03-29T01:00:00Z')), '2026-03-29T03:00:00.000+02:00');
  assert.equal(berlinTimestamp(new Date('2026-10-25T01:00:00Z')), '2026-10-25T02:00:00.000+01:00');
});

test('daily day is null before 06 and local YYYY-MM-DD at or after 06', () => {
  assert.equal(berlinDailyDay(new Date('2026-12-17T04:59:59.999Z')), null);
  assert.equal(berlinDailyDay(new Date('2026-12-17T05:00:00Z')), '2026-12-17');
  assert.equal(berlinDailyDay(new Date('2026-07-01T03:59:59.999Z')), null);
  assert.equal(berlinDailyDay(new Date('2026-07-01T04:00:00Z')), '2026-07-01');
  assert.equal(berlinDailyDay(new Date('2026-12-17T23:30:00Z')), null);
  assert.equal(berlinDailyDay(new Date('2026-12-17T22:30:00Z')), '2026-12-17');
});

for (const [label, now, expected] of [
  ['winter before six', '2026-12-17T04:59:59.999Z', '2026-12-17T05:00:00.000Z'],
  ['winter exactly six, strictly future', '2026-12-17T05:00:00Z', '2026-12-18T05:00:00.000Z'],
  ['summer before six', '2026-07-01T03:59:59.999Z', '2026-07-01T04:00:00.000Z'],
  ['summer exactly six', '2026-07-01T04:00:00Z', '2026-07-02T04:00:00.000Z'],
  ['spring next day is 23 hours', '2026-03-28T05:00:00Z', '2026-03-29T04:00:00.000Z'],
  ['spring before transition', '2026-03-29T00:30:00Z', '2026-03-29T04:00:00.000Z'],
  ['spring after transition', '2026-03-29T01:30:00Z', '2026-03-29T04:00:00.000Z'],
  ['autumn next day is 25 hours', '2026-10-24T04:00:00Z', '2026-10-25T05:00:00.000Z'],
  ['autumn first repeated hour', '2026-10-25T00:30:00Z', '2026-10-25T05:00:00.000Z'],
  ['autumn second repeated hour', '2026-10-25T01:30:00Z', '2026-10-25T05:00:00.000Z'],
  ['year rollover', '2026-12-31T05:00:00Z', '2027-01-01T05:00:00.000Z'],
] as const) {
  test(`nextBerlinSix: ${label}`, () => {
    const input = new Date(now);
    const next = nextBerlinSix(input);
    assert.equal(next.toISOString(), expected);
    assert.ok(next.getTime() > input.getTime());
    assert.match(berlinTimestamp(next), /T06:00:00\.000[+-]/);
    assert.equal(input.toISOString(), new Date(now).toISOString());
  });
}

test('time helpers reject invalid dates instead of using a host-local fallback', () => {
  for (const helper of [berlinTimestamp, berlinDailyDay, nextBerlinSix]) {
    assert.throws(() => helper(new Date(NaN)), /Invalid widget source/);
  }
});
