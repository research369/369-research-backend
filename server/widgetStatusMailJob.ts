import type { Pool, PoolClient } from 'pg';
import { ENV } from './env.js';
import { getPool } from './db.js';
import { createWidgetStatusMailStore, ensureWidgetStatusMailSchema } from './widgetStatusMailStore.js';
import { buildWidgetSnapshot, nextBerlinSix } from './widgetStatusMailProjection.js';
import { readWidgetStatusMailSource } from './widgetStatusMailSource.js';
import { runWidgetStatusMail, widgetConfig } from './widgetStatusMailRunner.js';
import type { WidgetTransport } from './widgetStatusMailContract.js';

export const resendWidgetTransport: WidgetTransport = async input => {
  if (!ENV.resendApiKey) return { accepted: false };
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(8_000),
      headers: { Authorization: `Bearer ${ENV.resendApiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': input.idempotencyKey },
      body: JSON.stringify({ from: input.from, to: [input.to], subject: input.subject, text: input.text }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || typeof data?.id !== 'string' || !data.id.trim() || data.id.length > 200) return { accepted: false };
    return { accepted: true, providerId: data.id };
  } catch { return { accepted: false }; }
};

export type WidgetWorker = { stop(): Promise<void> };
let activeWorker: Promise<WidgetWorker | null> | undefined;
/** Lazy and opt-in: no schema, DB, provider or timers on disabled startup. */
export function startWidgetStatusMailJob(): Promise<WidgetWorker | null> {
  if (process.env.WIDGET_STATUS_MAIL_ENABLED !== 'true') return Promise.resolve(null);
  return activeWorker ??= start().catch(error => { activeWorker = undefined; throw error; });
}
async function start(): Promise<WidgetWorker> {
  const config = widgetConfig();
  if (!config) throw Error('WIDGET_CONFIGURATION_UNAVAILABLE');
  if (!ENV.resendApiKey) throw Error('WIDGET_PROVIDER_UNAVAILABLE');
  const pool = await getPool();
  if (!pool) throw Error('WIDGET_DATABASE_UNAVAILABLE');
  await ensureWidgetStatusMailSchema(pool);
  return createWidgetStatusMailWorker(pool, config);
}

export async function createWidgetStatusMailWorker(pool: Pool, config: NonNullable<ReturnType<typeof widgetConfig>>): Promise<WidgetWorker> {
  const store = createWidgetStatusMailStore(pool);
  let stopped = false, running = false, dirty = false, listener: PoolClient | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined, daily: ReturnType<typeof setTimeout> | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  function later(ms: number) {
    if (stopped || retry) return;
    retry = setTimeout(() => { retry = undefined; void kick(); }, ms); retry.unref();
  }
  async function kick() {
    if (stopped) return;
    if (running) { dirty = true; return; }
    running = true;
    let needsRetry = false;
    try {
      const result = await runWidgetStatusMail({ config, store, now: new Date(), transport: resendWidgetTransport,
        snapshot: async () => {
          const source = await readWidgetStatusMailSource(config.excludedStatuses);
          return buildWidgetSnapshot({ ...source, excludedStatuses: config.excludedStatuses, now: new Date(), urlMode: config.urlMode, orderUrl: config.orderUrl });
        },
      });
      if (result === 'busy' || result === 'retry') needsRetry = true;
      if (result === 'accepted') dirty = true; // Catch changes during send or an older durable pending body.
      if (result === 'blocked') console.warn('[Widget-Statusmail] pending requires operator review');
    } catch { needsRetry = true; console.warn('[Widget-Statusmail] read or delivery unavailable'); }
    finally { running = false; }
    if (needsRetry) later(30_000);
    else if (dirty) { dirty = false; later(250); }
  }
  function armDaily() {
    if (stopped) return;
    if (daily) clearTimeout(daily);
    daily = setTimeout(() => { armDaily(); void kick(); }, nextBerlinSix(new Date()).getTime() - Date.now()); daily.unref();
  }
  async function connect() {
    if (stopped || listener) return;
    let client: PoolClient | undefined;
    try {
      client = await pool.connect();
      if (stopped) { client.release(); return; }
      listener = client;
      const lost = () => {
        if (listener !== client) return;
        listener = undefined; client!.removeAllListeners('notification'); client!.release(true);
        if (!stopped && !reconnect) { reconnect = setTimeout(() => { reconnect = undefined; void connect(); }, 5_000); reconnect.unref(); }
      };
      client.on('notification', message => { if (message.channel === 'widget_status_mail_changed') void kick(); });
      client.once('error', lost); client.once('end', lost);
      await client.query('LISTEN widget_status_mail_changed');
      void kick(); // Durable state + current snapshot catch missed notifications during restart/disconnect.
    } catch {
      if (client && listener === client) { listener = undefined; client.release(true); }
      if (!stopped && !reconnect) { reconnect = setTimeout(() => { reconnect = undefined; void connect(); }, 5_000); reconnect.unref(); }
    }
  }
  armDaily(); await connect();
  return { async stop() {
    stopped = true;
    for (const timer of [retry, daily, reconnect]) if (timer) clearTimeout(timer);
    if (listener) {
      const client = listener; listener = undefined;
      client.removeAllListeners('notification');
      try { await client.query('UNLISTEN widget_status_mail_changed'); client.release(); }
      catch { client.release(true); }
    }
    activeWorker = undefined;
  } };
}
