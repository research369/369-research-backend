import { createHash } from 'node:crypto';
import {
  WIDGET_STATUSES,
  type WidgetOrder,
  type WidgetOrderStatus,
  type WidgetPayload,
  type WidgetSnapshot,
  type WidgetSourceDetail,
  type WidgetSourceOrder,
} from './widgetStatusMailContract.js';

const STATUS_SET = new Set<string>(WIDGET_STATUSES);
const MAX_CENTS = BigInt(Number.MAX_SAFE_INTEGER);
const CONTROL = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
const EMAIL = /[^\s@]+@[^\s@]+/u;
const URL_TEXT = /(?:[a-z][a-z0-9+.-]*:\/\/|\b(?:https?|ftp|file|javascript|data|mailto):|\bwww\.|\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.(?:[a-z]{2,63})(?:\b|\/))/iu;
const SECRET = /(?:\b(?:secret|password|passwd|token|authorization|bearer|api[ _-]?key|access[ _-]?token|auth[ _-]?token|private[ _-]?key)\b|\b(?:sk|rk)_(?:live|test)_|\bAKIA[A-Z0-9]{16}\b|-----BEGIN)/i;

function fail(field: string): never {
  // Never echo source values (including PII) into an error or a partial mail.
  throw new Error(`Invalid widget source: ${field}`);
}

function text(value: unknown, field: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0)) fail(field);
  if (value.trim() !== value || CONTROL.test(value) || EMAIL.test(value)
      || URL_TEXT.test(value) || SECRET.test(value)) fail(field);
  return value;
}

/** Name padding is formatting, but controls must be rejected before trimming. */
function customerNamePart(value: unknown, field: string): string {
  if (typeof value !== 'string' || CONTROL.test(value)) fail(field);
  return text(value.trim(), field, true);
}

function orderId(value: unknown): string {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) fail('orderId');
    return String(value);
  }
  return text(value, 'orderId');
}

function status(value: unknown): WidgetOrderStatus {
  if (typeof value !== 'string' || !STATUS_SET.has(value)) fail('status');
  return value as WidgetOrderStatus;
}

function cents(value: unknown): bigint {
  if (typeof value !== 'string' && typeof value !== 'number') fail('total');
  if (typeof value === 'number' && !Number.isFinite(value)) fail('total');
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match) fail('total');
  const amount = (BigInt(match[2]) * 100n + BigInt((match[3] ?? '').padEnd(2, '0')))
    * (match[1] === '-' ? -1n : 1n);
  if (amount > MAX_CENTS || amount < -MAX_CENTS) fail('total range');
  return amount;
}

function validDate(value: Date, field: string): Date {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) fail(field);
  return new Date(value.getTime());
}

function sourceDate(value: unknown): Date {
  if (value instanceof Date) return validDate(value, 'orderDate');
  if (typeof value !== 'string') fail('orderDate');
  // Explicit offset only: Date.parse alone accepts local dates and rolls Feb 30 over.
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})$/.exec(value);
  if (!match) fail('orderDate');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > monthDays[month - 1]
      || Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6] ?? 0) > 59) fail('orderDate');
  if (match[8] !== 'Z') {
    const offset = match[8].slice(1).replace(':', '');
    if (Number(offset.slice(0, 2)) > 23 || Number(offset.slice(2)) > 59) fail('orderDate offset');
  }
  return validDate(new Date(value), 'orderDate');
}

function quantity(value: unknown): number {
  if (typeof value !== 'number' && typeof value !== 'string') fail('items.quantity');
  if (typeof value === 'string' && !/^\d+$/.test(value)) fail('items.quantity');
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result <= 0) fail('items.quantity');
  return result;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function items(value: unknown): WidgetOrder['items'] {
  if (!Array.isArray(value) || value.length === 0) fail('items');
  const result: WidgetOrder['items'] = [];
  // Explicit iteration also rejects sparse arrays, rather than silently omitting a row.
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) fail('items');
    const row = item as Record<string, unknown>;
    result.push({ name: text(row.name, 'items.name'), qty: quantity(row.quantity) });
  }
  return result.sort((a, b) => compareText(a.name, b.name) || a.qty - b.qty);
}

function safeUrl(value: unknown): URL {
  if (typeof value !== 'string' || value.length === 0 || /\s|\\/u.test(value) || CONTROL.test(value)) fail('url');
  let url: URL;
  try { url = new URL(value); } catch { return fail('url'); }
  if (url.protocol !== 'https:' || url.username || url.password) fail('url');
  let path: string;
  let fragment: string;
  try {
    path = decodeURIComponent(url.pathname);
    fragment = decodeURIComponent(url.hash.slice(1));
  } catch { return fail('url encoding'); }
  if (CONTROL.test(path) || EMAIL.test(path) || SECRET.test(path)
      || /(?:^|\/)(?:login|log-in|signin|sign-in|auth|oauth|authenticate)(?:\/|$)/i.test(path)) fail('url path');
  if (fragment) text(fragment, 'url fragment');
  for (const [key, value] of url.searchParams) {
    text(key, 'url query key');
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (/(?:token|secret|password|passwd|credential|authorization|apikey|accesskey|privatekey|signature|session|email|address|phone|notes?|customer|sku)/.test(normalized)
        || ['key', 'auth', 'sig', 'code'].includes(normalized)) fail('url query key');
    text(value, 'url query value', true);
  }
  return url;
}

type ParsedOrder = {
  source: WidgetSourceOrder;
  id: string;
  status: WidgetOrderStatus;
  date: Date;
  cents: bigint;
};

export type WidgetUrlMode = 'empty' | 'detail';

/** Pure public DTO projection. Any invalid eligible detail aborts the whole snapshot. */
export function buildWidgetSnapshot(input: {
  orders: WidgetSourceOrder[];
  details: WidgetSourceDetail[];
  excludedStatuses: WidgetOrderStatus[];
  now: Date;
  urlMode?: WidgetUrlMode;
  orderUrl?: (id: string) => string;
}): WidgetSnapshot {
  const urlMode = input.urlMode === undefined ? 'detail' : input.urlMode;
  if (urlMode !== 'empty' && urlMode !== 'detail') fail('url mode');
  const now = validDate(input.now, 'now');
  if (!Array.isArray(input.orders) || !Array.isArray(input.details)
      || !Array.isArray(input.excludedStatuses) || (urlMode === 'detail' && typeof input.orderUrl !== 'function')) fail('input');
  const excluded = new Set(input.excludedStatuses.map(status));
  const orders = new Map<string, ParsedOrder>();
  for (const source of input.orders) {
    if (typeof source !== 'object' || source === null || Array.isArray(source)) fail('order');
    const id = orderId(source.orderId);
    if (orders.has(id)) fail('duplicate orderId');
    const orderStatus = status(source.status); // Unknown statuses cannot be silently excluded.
    orders.set(id, {
      source, id, status: orderStatus,
      date: sourceDate(source.orderDate), cents: cents(source.total),
    });
  }
  const details = new Map<string, WidgetSourceDetail>();
  for (const detail of input.details) {
    if (typeof detail !== 'object' || detail === null || Array.isArray(detail)) fail('detail');
    const id = orderId(detail.orderId);
    if (!orders.has(id)) fail('detail identity');
    if (details.has(id)) fail('duplicate detail');
    details.set(id, detail);
  }
  const eligible = [...orders.values()].filter(order => !excluded.has(order.status));
  eligible.sort((a, b) => b.date.getTime() - a.date.getTime() || compareText(a.id, b.id));
  const allOrders: WidgetOrder[] = [];
  let totalCents = 0n;
  let origin: string | undefined;
  for (const order of eligible) {
    const detail = details.get(order.id);
    if (!detail) fail('missing detail');
    if (status(detail.status) !== order.status || cents(detail.total) !== order.cents
        || sourceDate(detail.orderDate).getTime() !== order.date.getTime()) fail('detail consistency');
    const first = customerNamePart(order.source.firstName, 'firstName');
    const last = customerNamePart(order.source.lastName, 'lastName');
    const customer = [first, last].filter(part => part !== '').join(' ');
    if (!customer) fail('customer');
    let orderUrl = '';
    if (urlMode === 'detail') {
      const value = input.orderUrl!(order.id);
      const url = safeUrl(value);
      // Explicit detail uses the verified route; older pure-projection callers retain safeUrl validation.
      if (input.urlMode === 'detail' && value !== `${url.origin}/wawi/orders?orderId=${encodeURIComponent(order.id)}`) fail('url detail route');
      if (origin !== undefined && origin !== url.origin) fail('url origin');
      origin = url.origin;
      orderUrl = input.urlMode === 'detail' ? value : url.href;
    }
    allOrders.push({
      number: order.id,
      createdAt: order.date.toISOString(),
      customer,
      total: Number(order.cents) / 100,
      status: order.status,
      url: orderUrl,
      items: items(detail.items),
    });
    totalCents += order.cents;
  }
  if (totalCents > MAX_CENTS || totalCents < -MAX_CENTS) fail('totalOpenValue range');
  const publicProjection = {
    currency: 'EUR' as const,
    totalOpenValue: Number(totalCents) / 100,
    orders: allOrders,
  };
  const fingerprint = createHash('sha256').update(JSON.stringify(publicProjection)).digest('hex');
  return {
    payload: { generatedAt: berlinTimestamp(now), ...publicProjection, orders: allOrders.slice(0, 40) },
    fingerprint,
  };
}

/** The subject is transported separately; the body has no preamble or trailing newline. */
export function widgetBody(payload: WidgetPayload): string {
  return `===WIDGET-JSON===\n${JSON.stringify(payload)}\n===END===`;
}

type CivilTime = { year: number; month: number; day: number; hour: number; minute: number; second: number };
const BERLIN = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Berlin', era: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function civil(date: Date): CivilTime {
  const parts = Object.fromEntries(BERLIN.formatToParts(date).map(part => [part.type, part.value]));
  return {
    year: parts.era === 'BC' ? 1 - Number(parts.year) : Number(parts.year),
    month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour),
    minute: Number(parts.minute), second: Number(parts.second),
  };
}

function utc(time: CivilTime): number {
  const date = new Date(0);
  date.setUTCFullYear(time.year, time.month - 1, time.day);
  date.setUTCHours(time.hour, time.minute, time.second, 0);
  return validDate(date, 'calendar date').getTime();
}

const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
function dayString(time: CivilTime): string {
  const year = time.year >= 0 && time.year <= 9999 ? pad(time.year, 4)
    : `${time.year < 0 ? '-' : '+'}${pad(Math.abs(time.year), 6)}`;
  return `${year}-${pad(time.month)}-${pad(time.day)}`;
}

function offsetMillis(date: Date): number {
  return utc(civil(date)) - (date.getTime() - date.getUTCMilliseconds());
}

/** ISO timestamp with the actual Europe/Berlin offset, including milliseconds. */
export function berlinTimestamp(date: Date): string {
  const valid = validDate(date, 'date');
  const time = civil(valid);
  const offset = offsetMillis(valid);
  const minutes = Math.abs(offset) / 60000;
  return `${dayString(time)}T${pad(time.hour)}:${pad(time.minute)}:${pad(time.second)}.${pad(valid.getUTCMilliseconds(), 3)}`
    + `${offset < 0 ? '-' : '+'}${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/** Only today's Berliner day, and only once its local 06:00 threshold was reached. */
export function berlinDailyDay(now: Date): string | null {
  const time = civil(validDate(now, 'now'));
  return time.hour >= 6 ? dayString(time) : null;
}

/** Next local 06:00, strictly after now; calendar-day arithmetic avoids 24h DST bugs. */
export function nextBerlinSix(now: Date): Date {
  const valid = validDate(now, 'now');
  const time = civil(valid);
  const target = utc({ ...time, day: time.day + (time.hour >= 6 ? 1 : 0), hour: 6, minute: 0, second: 0 });
  let candidate = target;
  // 06:00 is outside Berlin's DST gap/fold. Resolve its offset, not the offset of now.
  for (let attempt = 0; attempt < 4; attempt++) {
    const next = target - offsetMillis(validDate(new Date(candidate), 'next six'));
    if (next === candidate) break;
    candidate = next;
  }
  const result = validDate(new Date(candidate), 'next six');
  const actual = civil(result);
  if (result.getTime() <= valid.getTime() || utc(actual) !== target) fail('next six');
  return result;
}
