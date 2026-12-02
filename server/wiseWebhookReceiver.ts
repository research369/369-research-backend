import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

// https://docs.wise.com/guides/developer/webhooks/event-handling.md
// Deliberately NOT configurable through the environment (neither Sandbox nor SCA).
export const WISE_PRODUCTION_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAvO8vXV+JksBzZAY6GhSO
XdoTCfhXaaiZ+qAbtaDBiu2AGkGVpmEygFmWP4Li9m5+Ni85BhVvZOodM9epgW3F
bA5Q1SexvAF1PPjX4JpMstak/QhAgl1qMSqEevL8cmUeTgcMuVWCJmlge9h7B1CS
D4rtlimGZozG39rUBDg6Qt2K+P4wBfLblL0k4C4YUdLnpGYEDIth+i8XsRpFlogx
CAFyH9+knYsDbR43UJ9shtc42Ybd40Afihj8KnYKXzchyQ42aC8aZ/h5hyZ28yVy
Oj3Vos0VdBIs/gAyJ/4yyQFCXYte64I7ssrlbGRaco4nKF3HmaNhxwyKyJafz19e
HwIDAQAB
-----END PUBLIC KEY-----`;
const productionKey = createPublicKey(WISE_PRODUCTION_PUBLIC_KEY);
export const WISE_BODY_LIMIT = 128 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVENT_TYPES = new Set(['balances#credit', 'balances#update', 'incoming-transfer#credited', 'account-details-payment#state-change']);
const BALANCES: Record<string, string> = { '146183881': 'EUR', '146966515': 'USD' };
const isObject = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const validDate = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  const parsed = new Date(value);
  // Date.parse otherwise silently normalizes invalid calendar days.
  const day = value.slice(0, 10);
  return Number.isFinite(parsed.getTime()) && new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day;
};

export interface WiseEventRecord {
  rawBody: Buffer;
  bodySha256: string;
  eventType: string;
  subscriptionId: string;
  schemaVersion: string;
  deliveryId: string | null;
  sentAt: string;
  pendingDetails: 'awaiting_profile_and_payment_details' | 'awaiting_payment_details';
}
export type WiseStore = (event: WiseEventRecord) => Promise<{ duplicate: boolean }>;
export interface ReceiveRequest { rawBody: unknown; signature?: string; testNotification?: string; deliveryId?: string }
export interface ReceiveResult { status: number; body: Record<string, unknown> }

/** Key injection is for isolated tests only. Production mounting supplies no key option. */
export function createWiseReceiver(options: { store: WiseStore; publicKey?: KeyObject; subscriptionIds?: () => string | undefined; logFailure?: () => void }) {
  const publicKey = options.publicKey ?? productionKey;
  return async (request: ReceiveRequest): Promise<ReceiveResult> => {
    const fail = (status: number, error: string): ReceiveResult => ({ status, body: { error } });
    const rawBody = request.rawBody;
    if (!Buffer.isBuffer(rawBody) || !rawBody.length || rawBody.length > WISE_BODY_LIMIT) return fail(400, 'invalid_body');
    const signature = request.signature ?? '';
    // Buffer.from alone accepts invalid characters, whitespace and noncanonical Base64.
    if (signature.length !== 344 || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) return fail(401, 'invalid_signature');
    const decoded = Buffer.from(signature, 'base64');
    if (decoded.length !== 256 || decoded.toString('base64') !== signature) return fail(401, 'invalid_signature');
    try { if (!verify('RSA-SHA256', rawBody, publicKey, decoded)) return fail(401, 'invalid_signature'); }
    catch { return fail(401, 'invalid_signature'); }

    let event: any;
    try { event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBody)); }
    catch { return fail(400, 'invalid_payload'); }
    if (!isObject(event) || typeof event.subscription_id !== 'string' || !UUID.test(event.subscription_id) ||
        !['2.0.0', '4.0.0'].includes(event.schema_version) || !validDate(event.sent_at) || !isObject(event.data) ||
        typeof event.event_type !== 'string' || !event.event_type.length || event.event_type.length > 128) return fail(400, 'invalid_envelope');

    // Wise UI callback tests precede subscription creation and may contain placeholder
    // accounts. Only a verified signature + valid envelope can enter this branch.
    if (request.testNotification === 'true') return { status: 200, body: { ok: true, tracked: false, test: true, mode: 'receive_only' } };
    const configured = options.subscriptionIds?.();
    if (configured !== undefined && configured.trim() !== '') {
      const ids = configured.split(',').map(id => id.trim().toLowerCase());
      if (ids.some(id => !UUID.test(id))) return fail(503, 'invalid_configuration');
      if (!ids.includes(event.subscription_id.toLowerCase())) return fail(403, 'unexpected_subscription');
    }
    const { data } = event;
    const resource = data.resource;
    if (resource !== undefined && !isObject(resource)) return fail(400, 'invalid_resource');
    if (resource?.profile_id !== undefined && resource.profile_id !== 82107617) return fail(403, 'unexpected_account');
    const isBalanceEvent = ['balances#credit', 'balances#update', 'account-details-payment#state-change'].includes(event.event_type);
    if (isBalanceEvent && (!resource || resource.type !== 'balance-account' || resource.profile_id === undefined)) return fail(400, 'invalid_resource');
    if (isBalanceEvent || resource?.type === 'balance-account') {
      if (!Number.isSafeInteger(resource?.id)) return fail(403, 'unexpected_account');
      const currency = BALANCES[String(resource?.id)];
      if (!currency) return fail(403, 'unexpected_account');
      const payloadCurrency = data.currency ?? data.transfer?.currency;
      if (payloadCurrency !== undefined && payloadCurrency !== currency) return fail(403, 'unexpected_account');
      for (const id of [data.balance_id, data.target_account_id]) {
        if (id !== undefined && String(id) !== String(resource.id)) return fail(403, 'unexpected_account');
      }
    }
    if (!EVENT_TYPES.has(event.event_type)) return { status: 200, body: { ok: true, tracked: false, mode: 'receive_only' } };
    if (event.event_type === 'incoming-transfer#credited' &&
        (typeof data.incoming_transfer_id !== 'string' || !UUID.test(data.incoming_transfer_id) || !validDate(data.occurred_at))) return fail(400, 'invalid_incoming_transfer');
    const pendingDetails = event.event_type === 'incoming-transfer#credited' && resource?.profile_id === undefined
      ? 'awaiting_profile_and_payment_details' : 'awaiting_payment_details';
    try {
      const stored = await options.store({
        rawBody, bodySha256: createHash('sha256').update(rawBody).digest('hex'), eventType: event.event_type,
        subscriptionId: event.subscription_id, schemaVersion: event.schema_version, sentAt: event.sent_at,
        deliveryId: request.deliveryId && UUID.test(request.deliveryId) ? request.deliveryId : null, pendingDetails,
      });
      return { status: 200, body: { ok: true, tracked: true, duplicate: stored.duplicate, mode: 'receive_only' } };
    } catch {
      // Never log database errors, headers, signatures, raw payload or identifiers.
      options.logFailure?.();
      return fail(503, 'storage_unavailable');
    }
  };
}

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS public.wise_webhook_events (
  body_sha256 text PRIMARY KEY CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),
  raw_body bytea NOT NULL CHECK (octet_length(raw_body) <= 131072),
  event_type text NOT NULL, subscription_id uuid NOT NULL, schema_version text NOT NULL,
  delivery_id uuid, sent_at timestamptz NOT NULL, received_at timestamptz NOT NULL DEFAULT now(),
  signature_verified boolean NOT NULL DEFAULT true CHECK (signature_verified),
  receive_only boolean NOT NULL DEFAULT true CHECK (receive_only),
  pending_details text NOT NULL CHECK (pending_details IN ('awaiting_profile_and_payment_details','awaiting_payment_details'))
)`;

/** A separate checked-out transaction, never a startup migration or a business write. */
export function createWisePostgresStore(getPool: () => Promise<Pool | null>): WiseStore {
  let schemaReady = false;
  let inFlight = 0;
  let acquiring = 0;
  return async event => {
    if (inFlight >= 2 || acquiring >= 2) throw Error('wise_storage_busy');
    inFlight++;
    let client: PoolClient | undefined;
    let released = false;
    let acquisitionTimer: ReturnType<typeof setTimeout> | undefined;
    let transactionTimer: ReturnType<typeof setTimeout> | undefined;
    const release = (destroy = false) => { if (client && !released) { released = true; client.release(destroy); } };
    try {
      const pool = await getPool();
      if (!pool) throw Error('wise_database_unavailable');
      // The existing pool has no connectionTimeoutMillis; bound just our acquisition
      // without changing its options or exhausting shared connections on late arrival.
      let expired = false;
      acquiring++;
      client = await Promise.race([
        pool.connect().then(connection => { if (expired) { connection.release(); throw Error('wise_connection_timeout'); } return connection; }).finally(() => { acquiring--; }),
        new Promise<never>((_, reject) => { acquisitionTimer = setTimeout(() => { expired = true; reject(Error('wise_connection_timeout')); }, 500); }),
      ]);
      clearTimeout(acquisitionTimer);
      const connection = client;
      const deadline = Date.now() + 3500;
      const transaction = async () => {
        try {
          await connection.query('BEGIN');
          await connection.query("SET LOCAL statement_timeout = '3000ms'; SET LOCAL lock_timeout = '250ms'; SET LOCAL idle_in_transaction_session_timeout = '3500ms'; SET LOCAL synchronous_commit = on");
          if (!schemaReady) await connection.query(CREATE_TABLE);
          // Revoke only PUBLIC access to this new private table, never old tables.
          if (!schemaReady) await connection.query('REVOKE ALL ON public.wise_webhook_events FROM PUBLIC');
          const remaining = Math.max(1, Math.min(3000, deadline - Date.now()));
          await connection.query("SELECT set_config('statement_timeout', $1, true)", [`${remaining}ms`]);
          const result = await connection.query(`INSERT INTO public.wise_webhook_events
            (body_sha256,raw_body,event_type,subscription_id,schema_version,delivery_id,sent_at,pending_details)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (body_sha256) DO NOTHING RETURNING body_sha256`,
          [event.bodySha256, event.rawBody, event.eventType, event.subscriptionId, event.schemaVersion, event.deliveryId, event.sentAt, event.pendingDetails]);
          await connection.query('COMMIT');
          schemaReady = true;
          return { duplicate: result.rowCount === 0 };
        } catch (error) {
          if (!released) { try { await connection.query('ROLLBACK'); } catch { release(true); } }
          throw error;
        }
      };
      // Server-side timeouts handle lock/query failure. A wall-clock deadline also
      // handles stalled sockets/COMMIT; destruction terminates the backend transaction,
      // unlike pg query_timeout, which can leave a live, abandoned transaction.
      return await Promise.race([
        transaction(),
        new Promise<never>((_, reject) => { transactionTimer = setTimeout(() => { release(true); reject(Error('wise_transaction_timeout')); }, 3500); }),
      ]);
    } finally {
      clearTimeout(acquisitionTimer); clearTimeout(transactionTimer);
      release(); inFlight--;
    }
  };
}
