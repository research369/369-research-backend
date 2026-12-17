import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import type { WidgetLease, WidgetPending, WidgetState, WidgetStore } from './widgetStatusMailContract.js';

// Two-key, session-scoped locks in this feature's namespace. DDL never shares
// another job's lock, and the business lease never opens an outer transaction.
const LOCK_NAMESPACE = 369202612;
const LEASE_KEY = 1;
const SCHEMA_KEY = 2;
const TRY_LOCK = 'SELECT pg_try_advisory_lock($1::integer, $2::integer) AS acquired';
const UNLOCK = 'SELECT pg_advisory_unlock($1::integer, $2::integer) AS unlocked';
const PENDING_COLUMNS = 'id, fingerprint, text_body, daily_day, configuration_hash, created_at';

interface Session {
  client: PoolClient;
  discard: boolean;
  transaction: boolean;
  asyncError: Error | null;
  onError: () => void;
}
interface PendingRow extends QueryResultRow {
  id: string;
  fingerprint: string;
  text_body: string;
  daily_day: string | null;
  configuration_hash: string;
  created_at: Date | string;
}

// Deliberately do not attach the raw PG error/cause: connection errors can
// contain credentials, and SQL errors can contain the persisted mail body.
async function query<R extends QueryResultRow = QueryResultRow>(session: Session, sql: string, values?: unknown[]) {
  if (session.asyncError) throw session.asyncError;
  try {
    const result = await session.client.query<R>(sql, values);
    if (session.asyncError) throw session.asyncError;
    return result;
  } catch {
    throw session.asyncError ?? new Error('Widget status mail database operation failed');
  }
}
async function connect(pool: Pool): Promise<Session> {
  try {
    const client = await pool.connect();
    const session: Session = {
      client, discard: false, transaction: false, asyncError: null,
      onError: () => {
        session.discard = true;
        session.asyncError ??= new Error('Widget status mail database session is unusable');
      },
    };
    // Checked-out pg clients need their own listener even while work awaits
    // a snapshot/provider rather than a query. Never retain the raw error.
    client.on('error', session.onError);
    return session;
  } catch {
    throw new Error('Widget status mail database connection failed');
  }
}
function combined(errors: unknown[]): unknown {
  return errors.length === 1 ? errors[0] : new AggregateError(errors, 'Widget status mail operation/cleanup failed');
}
async function rollback(session: Session): Promise<void> {
  try {
    await query(session, 'ROLLBACK');
    session.transaction = false;
  } catch (error) {
    session.discard = true;
    throw error;
  }
}
async function transaction<T>(session: Session, work: () => Promise<T>): Promise<T> {
  if (session.discard) throw new Error('Widget status mail database session is unusable');
  // Mark before BEGIN, including the ambiguous-response failure case.
  session.transaction = true;
  try {
    await query(session, 'BEGIN');
    await query(session, "SET LOCAL lock_timeout = '2s'");
    await query(session, "SET LOCAL statement_timeout = '5s'");
    const value = await work();
    await query(session, 'COMMIT');
    session.transaction = false;
    return value;
  } catch (error) {
    try {
      await rollback(session);
    } catch (cleanupError) {
      throw combined([error, cleanupError]);
    }
    throw error;
  }
}

/** Always finish on the same checked-out client; never leak a session lock. */
async function finish(session: Session, lockKey: number | null, reset: boolean): Promise<unknown[]> {
  const errors: unknown[] = [];
  if (session.transaction) {
    try { await rollback(session); } catch (error) { errors.push(error); }
  }
  if (reset) {
    // Even a failed SET/DDL/COMMIT path must attempt both resets.
    for (const sql of ['RESET lock_timeout', 'RESET statement_timeout']) {
      try { await query(session, sql); } catch (error) { session.discard = true; errors.push(error); }
    }
  }
  if (lockKey !== null) {
    try {
      const result = await query(session, UNLOCK, [LOCK_NAMESPACE, lockKey]);
      if (result.rows[0]?.unlocked !== true) throw new Error('Widget status mail advisory unlock failed');
    } catch (error) {
      session.discard = true;
      errors.push(error);
    }
  }
  try {
    session.client.release(session.discard);
    // Keep our handler through release, and on an uncertain/throwing release.
    // The pool (and other owners) retain their own listeners unchanged.
    session.client.removeListener('error', session.onError);
  } catch {
    errors.push(new Error('Widget status mail database client release failed'));
  }
  if (session.asyncError && !errors.includes(session.asyncError)) errors.push(session.asyncError);
  return errors;
}
function pending(row: PendingRow): WidgetPending {
  const date = row.created_at instanceof Date ? row.created_at : new Date(row.created_at);
  if (!Number.isFinite(date.getTime())) throw new Error('Widget status mail pending timestamp is invalid');
  return {
    id: row.id, fingerprint: row.fingerprint, body: row.text_body,
    dailyDay: row.daily_day, configurationHash: row.configuration_hash,
    createdAt: date.toISOString(),
  };
}
function requiredText(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Widget status mail ${field} is required`);
}

/**
 * No connection, schema installation, source-table write, or provider call at
 * import/factory time. The activated job root must explicitly ensure the schema.
 * Pending.id is the provider idempotency key; retries must use its stored body
 * and configurationHash, not replace them with a newly rendered snapshot.
 * acknowledge trusts the root to call it ONLY after confirmed provider acceptance.
 */
export function createWidgetStatusMailStore(pool: Pool): WidgetStore {
  return {
    async withLease<T>(work: (lease: WidgetLease) => Promise<T>) {
      const session = await connect(pool);
      let held = false;
      let result: { acquired: false } | { acquired: true; value: T } | undefined;
      const errors: unknown[] = [];
      try {
        let lock;
        try {
          lock = await query(session, TRY_LOCK, [LOCK_NAMESPACE, LEASE_KEY]);
        } catch (error) {
          // Server may have acquired the lock before the response was lost.
          session.discard = true;
          throw error;
        }
        if (lock.rows[0]?.acquired === false) {
          result = { acquired: false };
        } else if (lock.rows[0]?.acquired !== true) {
          session.discard = true;
          throw new Error('Widget status mail advisory lock result is invalid');
        } else {
          held = true;
          let open = true;
          let tail: Promise<void> = Promise.resolve();
          const operationErrors: unknown[] = [];
          // Serialize even concurrent calls made by one callback. Drain all
          // scheduled operations before unlock, including accidentally unawaited
          // ones, and reject escaped lease handles after callback completion.
          const run = <R>(operation: () => Promise<R>): Promise<R> => {
            if (!open) return Promise.reject(new Error('Widget status mail lease has expired'));
            const task = tail.then(() => {
              if (session.discard) throw session.asyncError ?? new Error('Widget status mail database session is unusable');
              return operation();
            });
            tail = task.then(() => undefined, error => { operationErrors.push(error); });
            return task;
          };
          const lease: WidgetLease = {
            readState: () => run(async (): Promise<WidgetState> => {
              const state = await query(session, `
                SELECT s.fingerprint, s.last_daily_day,
                       o.id AS pending_id, o.fingerprint AS pending_fingerprint,
                       o.text_body, o.daily_day, o.configuration_hash, o.created_at
                  FROM public.widget_status_mail_state s
                  LEFT JOIN public.widget_status_mail_outbox o ON o.state = 'pending'
                 WHERE s.id = 1
              `);
              const row = state.rows[0];
              if (!row) throw new Error('Widget status mail schema/state is not initialized');
              return {
                fingerprint: row.fingerprint, lastDailyDay: row.last_daily_day,
                pending: row.pending_id === null ? null : pending({
                  id: row.pending_id, fingerprint: row.pending_fingerprint,
                  text_body: row.text_body, daily_day: row.daily_day,
                  configuration_hash: row.configuration_hash, created_at: row.created_at,
                }),
              };
            }),
            stage: input => run(async () => {
              requiredText(input.fingerprint, 'fingerprint');
              requiredText(input.body, 'body');
              requiredText(input.configurationHash, 'configuration hash');
              if (input.dailyDay !== null && !/^\d{4}-\d{2}-\d{2}$/.test(input.dailyDay)) {
                throw new Error('Widget status mail daily day must be YYYY-MM-DD or null');
              }
              return transaction(session, async () => {
                const existing = await query<PendingRow>(session,
                  `SELECT ${PENDING_COLUMNS} FROM public.widget_status_mail_outbox WHERE state = 'pending' FOR UPDATE`);
                if (existing.rows[0]) return pending(existing.rows[0]);
                const inserted = await query<PendingRow>(session, `
                  INSERT INTO public.widget_status_mail_outbox
                    (id, fingerprint, text_body, daily_day, configuration_hash, state)
                  VALUES ($1::uuid, $2, $3, $4, $5, 'pending')
                  ON CONFLICT DO NOTHING
                  RETURNING ${PENDING_COLUMNS}
                `, [randomUUID(), input.fingerprint, input.body, input.dailyDay, input.configurationHash]);
                if (inserted.rows[0]) return pending(inserted.rows[0]);
                // The partial unique index also protects against an external
                // concurrent inserter; never UPDATE a pending payload on conflict.
                const raced = await query<PendingRow>(session,
                  `SELECT ${PENDING_COLUMNS} FROM public.widget_status_mail_outbox WHERE state = 'pending' FOR UPDATE`);
                if (!raced.rows[0]) throw new Error('Widget status mail pending insert did not persist');
                return pending(raced.rows[0]);
              });
            }),
            acknowledge: (id, providerId) => run(async () => {
              requiredText(id, 'pending id');
              requiredText(providerId, 'accepted provider id');
              await transaction(session, async () => {
                const accepted = await query(session, `
                  UPDATE public.widget_status_mail_outbox
                     SET state = 'accepted', provider_id = $2
                   WHERE id = $1::uuid AND state = 'pending'
                  RETURNING fingerprint, daily_day
                `, [id, providerId]);
                const row = accepted.rows[0];
                if (!row) throw new Error('Widget status mail pending acknowledgement not found');
                const state = await query(session, `
                  UPDATE public.widget_status_mail_state
                     SET fingerprint = $1, last_daily_day = COALESCE($2::text, last_daily_day)
                   WHERE id = 1
                `, [row.fingerprint, row.daily_day]);
                if (state.rowCount !== 1) throw new Error('Widget status mail singleton state is missing');
              });
            }),
          };
          try {
            result = { acquired: true, value: await work(lease) };
          } catch (error) {
            errors.push(error);
          } finally {
            open = false;
            await tail;
            for (const error of operationErrors) if (!errors.includes(error)) errors.push(error);
          }
        }
      } catch (error) {
        errors.push(error);
      } finally {
        errors.push(...await finish(session, held ? LEASE_KEY : null, false));
      }
      if (errors.length) throw combined(errors);
      if (!result) throw new Error('Widget status mail lease did not complete');
      return result;
    },
  };
}

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS public.widget_status_mail_state (
    id integer PRIMARY KEY CHECK (id = 1),
    fingerprint text,
    last_daily_day text
  )`,
  `CREATE TABLE IF NOT EXISTS public.widget_status_mail_outbox (
    id uuid PRIMARY KEY,
    fingerprint text NOT NULL,
    text_body text NOT NULL,
    daily_day text,
    configuration_hash text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    provider_id text,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'accepted')),
    CONSTRAINT widget_status_mail_outbox_provider_state CHECK (
      (state = 'pending' AND provider_id IS NULL) OR
      (state = 'accepted' AND provider_id IS NOT NULL AND length(btrim(provider_id)) > 0)
    )
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS widget_status_mail_one_pending
    ON public.widget_status_mail_outbox ((1)) WHERE state = 'pending'`,
  `INSERT INTO public.widget_status_mail_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING`,
  `CREATE OR REPLACE FUNCTION public.widget_status_mail_notify_changed()
    RETURNS trigger LANGUAGE plpgsql AS $widget_status_mail_function$
    BEGIN
      PERFORM pg_notify('widget_status_mail_changed', '');
      RETURN NULL;
    END;
    $widget_status_mail_function$`,
  ...[
    { table: 'orders', columns: ['order_id', 'status', 'order_date', 'first_name', 'last_name', 'total'] },
    { table: 'order_items', columns: ['name', 'quantity', 'order_id'] },
  ].map(({ table, columns }) => `
    DO $widget_status_mail_triggers$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.${table}'::regclass
          AND tgname = 'widget_status_mail_${table}_insert_delete' AND NOT tgisinternal
      ) THEN
        CREATE TRIGGER widget_status_mail_${table}_insert_delete
          AFTER INSERT OR DELETE ON public.${table}
          FOR EACH ROW EXECUTE FUNCTION public.widget_status_mail_notify_changed();
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.${table}'::regclass
          AND tgname = 'widget_status_mail_${table}_update' AND NOT tgisinternal
      ) THEN
        CREATE TRIGGER widget_status_mail_${table}_update
          AFTER UPDATE OF ${columns.join(', ')} ON public.${table}
          FOR EACH ROW WHEN (${columns.map(column => `OLD.${column} IS DISTINCT FROM NEW.${column}`).join(' OR ')})
          EXECUTE FUNCTION public.widget_status_mail_notify_changed();
      END IF;
    END;
    $widget_status_mail_triggers$`),
];

/**
 * Explicit activation-root-only installation, never called by the factory.
 * Two feature-owned tables, function, index and trigger names; no foreign DROP,
 * operational UPDATE, or extension installation. Source tables must exist.
 * Native pg_notify queues the empty-payload AFTER-trigger signal until COMMIT;
 * rollback emits nothing. Closed orders can signal; the root fingerprint filters
 * noise. Session timeouts bound each of the finite DDL statements/lock waits.
 */
export async function ensureWidgetStatusMailSchema(pool: Pool): Promise<void> {
  const session = await connect(pool);
  let held = false;
  const errors: unknown[] = [];
  try {
    await query(session, "SET lock_timeout = '2s'");
    await query(session, "SET statement_timeout = '10s'");
    let lock;
    try {
      lock = await query(session, TRY_LOCK, [LOCK_NAMESPACE, SCHEMA_KEY]);
    } catch (error) {
      session.discard = true;
      throw error;
    }
    if (lock.rows[0]?.acquired !== true) {
      if (lock.rows[0]?.acquired !== false) session.discard = true;
      throw new Error('Widget status mail schema lease is unavailable');
    }
    held = true;
    session.transaction = true;
    await query(session, 'BEGIN');
    for (const sql of SCHEMA_STATEMENTS) await query(session, sql);
    await query(session, 'COMMIT');
    session.transaction = false;
  } catch (error) {
    errors.push(error);
  } finally {
    errors.push(...await finish(session, held ? SCHEMA_KEY : null, true));
  }
  if (errors.length) throw combined(errors);
}
