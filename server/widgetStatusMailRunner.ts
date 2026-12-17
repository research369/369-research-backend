import { createHash } from 'node:crypto';
import { WIDGET_STATUSES, WIDGET_SUBJECT, type WidgetOrderStatus, type WidgetSnapshot, type WidgetStore, type WidgetTransport } from './widgetStatusMailContract.js';
import { berlinDailyDay, widgetBody } from './widgetStatusMailProjection.js';

export type WidgetConfig = {
  from: string; to: string; excludedStatuses: WidgetOrderStatus[];
  orderUrl: (id: string) => string; configurationHash: string;
};
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const email = (s: unknown): s is string => typeof s === 'string' && s.length <= 320 && /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(s);

/** Disabled means no configuration, connection, listener, timer or provider action. */
export function widgetConfig(env: NodeJS.ProcessEnv = process.env): WidgetConfig | null {
  if (env.WIDGET_STATUS_MAIL_ENABLED !== 'true') return null;
  const from = env.WIDGET_STATUS_MAIL_FROM, to = env.WIDGET_STATUS_MAIL_TO;
  if (!email(from) || !email(to) || env.WIDGET_STATUS_MAIL_SENDER_VERIFIED !== 'true') throw Error('WIDGET_CONFIGURATION_UNAVAILABLE');
  const raw = env.WIDGET_STATUS_MAIL_EXCLUDED_STATUSES;
  if (!raw) throw Error('WIDGET_STATUS_DEFINITION_UNCONFIRMED');
  const excludedStatuses = raw.split(',') as WidgetOrderStatus[];
  if (!excludedStatuses.includes('versendet') || !excludedStatuses.includes('storniert') || new Set(excludedStatuses).size !== excludedStatuses.length || excludedStatuses.some(s => !WIDGET_STATUSES.includes(s))) throw Error('WIDGET_STATUS_DEFINITION_UNCONFIRMED');
  const template = env.WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE;
  const origin = env.WIDGET_STATUS_MAIL_WAWI_ORIGIN;
  const routeSource = env.WIDGET_STATUS_MAIL_ROUTE_SOURCE_SHA;
  if (!template || !origin || !routeSource || !/^[a-f0-9]{40}$/.test(routeSource) || template.split('{orderId}').length !== 2) throw Error('WIDGET_DETAIL_ROUTE_UNCONFIRMED');
  const base = new URL(origin), probe = new URL(template.replace('{orderId}', 'widget-test'));
  if (base.protocol !== 'https:' || base.origin !== origin || probe.origin !== origin || probe.username || probe.password || !probe.pathname.startsWith('/wawi/') || probe.hash || [...probe.searchParams.keys()].some(k => /token|key|secret|auth/i.test(k))) throw Error('WIDGET_DETAIL_ROUTE_UNCONFIRMED');
  return { from, to, excludedStatuses, configurationHash: hash(JSON.stringify({ from, to, excludedStatuses, template, origin, routeSource })),
    orderUrl: id => template.replace('{orderId}', encodeURIComponent(id)), };
}

export type WidgetRunResult = 'busy' | 'unchanged' | 'accepted' | 'retry' | 'blocked';
/** Holds a cross-process lease, but no business DB transaction during network I/O. */
export async function runWidgetStatusMail(input: {
  config: WidgetConfig; store: WidgetStore; snapshot: () => Promise<WidgetSnapshot>;
  transport: WidgetTransport; now: Date; clock?: () => Date;
}): Promise<WidgetRunResult> {
  const clock = input.clock ?? (() => new Date());
  const result = await input.store.withLease(async lease => {
    const state = await lease.readState();
    let pending = state.pending;
    if (!pending) {
      const snapshot = await input.snapshot(); // Any missing detail aborts before staging/sending.
      const dailyDay = berlinDailyDay(clock());
      const dailyDue = dailyDay !== null && state.lastDailyDay !== dailyDay;
      if (snapshot.fingerprint === state.fingerprint && !dailyDue) return 'unchanged' as const;
      pending = await lease.stage({ fingerprint: snapshot.fingerprint, body: widgetBody(snapshot.payload),
        dailyDay: dailyDue ? dailyDay : null, configurationHash: input.config.configurationHash });
    }
    if (pending.configurationHash !== input.config.configurationHash) return 'blocked' as const;
    const age = clock().getTime() - new Date(pending.createdAt).getTime();
    // Resend keys expire after 24h. Stop ambiguous retries conservatively before expiry.
    if (!Number.isFinite(age) || age < -60_000 || age >= 23 * 60 * 60 * 1000) return 'blocked' as const;
    let outcome: Awaited<ReturnType<WidgetTransport>>;
    try { outcome = await input.transport({ from: input.config.from, to: input.config.to,
      subject: WIDGET_SUBJECT, text: pending.body, idempotencyKey: `widget-status-mail/${pending.id}` }); }
    catch { return 'retry' as const; }
    if (!outcome.accepted || !outcome.providerId.trim()) return 'retry' as const;
    await lease.acknowledge(pending.id, outcome.providerId);
    return 'accepted' as const; // Provider acceptance is not recipient delivery.
  });
  return result.acquired ? result.value : 'busy';
}
