import { TRPCError } from "@trpc/server";
import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { getPool } from "./db.js";

/** Additive only. Call after the ordinary users schema exists; never changes global readiness. */
export const externalAgentSchemaSql = `
CREATE TABLE IF NOT EXISTS external_agents (
  id uuid PRIMARY KEY,
  user_id integer NOT NULL UNIQUE REFERENCES users(id),
  dedicated_username varchar(100) NOT NULL UNIQUE,
  name varchar(100) NOT NULL,
  key_hash char(64) NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  scopes jsonb NOT NULL CHECK (jsonb_typeof(scopes) = 'array' AND jsonb_array_length(scopes) <= 100),
  expires_at timestamptz,
  revoked_at timestamptz,
  created_by integer NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (dedicated_username = 'agent_' || id::text)
);
CREATE TABLE IF NOT EXISTS external_agent_operations (
  agent_id uuid NOT NULL REFERENCES external_agents(id),
  request_id uuid NOT NULL,
  procedure varchar(160) NOT NULL,
  input_hash char(64) NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  state varchar(16) NOT NULL CHECK (state IN ('processing', 'succeeded', 'unknown')),
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, request_id),
  CHECK (state = 'succeeded' OR result IS NULL)
);
CREATE TABLE IF NOT EXISTS external_agent_audit (
  id bigserial PRIMARY KEY,
  agent_id uuid NOT NULL REFERENCES external_agents(id),
  agent_name varchar(100) NOT NULL,
  actor_user_id integer NOT NULL REFERENCES users(id),
  event varchar(32) NOT NULL CHECK (event IN ('created', 'revoked', 'scopes_updated', 'operation_claimed', 'operation_succeeded', 'operation_unknown', 'request')),
  request_id uuid,
  procedure varchar(160),
  status varchar(32),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS external_agent_audit_agent_created_idx ON external_agent_audit(agent_id, created_at);
`;

const readyPools = new WeakSet<Pool>();
const pendingPools = new WeakMap<Pool, Promise<void>>();
export const externalAgentUnavailable = () => new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Externe Agenten vorübergehend nicht verfügbar" });

/** Pool acquisition is bounded even though the legacy pool has no connectionTimeoutMillis. */
async function acquire(pool: Pool): Promise<PoolClient> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => { settled = true; reject(externalAgentUnavailable()); }, 1500);
    pool.connect().then((client) => {
      if (settled) { client.release(); return; }
      settled = true; clearTimeout(timer); resolve(client);
    }, () => {
      if (settled) return;
      settled = true; clearTimeout(timer); reject(externalAgentUnavailable());
    });
  });
}

/** Both server-side and client-side statement deadlines, with no raw DB errors escaping. */
export async function externalAgentQuery<R extends QueryResultRow = any>(client: PoolClient, text: string, values: any[] = []): Promise<QueryResult<R>> {
  const config = { text, values, query_timeout: 5000 };
  return client.query<R>(config);
}

async function transactionOnPool<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await acquire(pool);
  let destroy = false;
  try {
    await externalAgentQuery(client, "BEGIN");
    await externalAgentQuery(client, "SET LOCAL statement_timeout = '4000ms'; SET LOCAL lock_timeout = '1000ms'; SET LOCAL idle_in_transaction_session_timeout = '6000ms'");
    const result = await work(client);
    await externalAgentQuery(client, "COMMIT");
    return result;
  } catch (error) {
    try { await externalAgentQuery(client, "ROLLBACK"); } catch { destroy = true; }
    // A client-side query timeout leaves protocol state uncertain: discard that connection.
    if (error instanceof Error && error.message.includes("Query read timeout")) destroy = true;
    if (error instanceof TRPCError) throw error;
    throw externalAgentUnavailable();
  } finally { client.release(destroy); }
}

export async function ensureExternalAgentSchema(): Promise<void> {
  const pool = await getPool();
  if (!pool) throw externalAgentUnavailable();
  if (readyPools.has(pool)) return;
  const pending = pendingPools.get(pool);
  if (pending) return pending;
  const init = transactionOnPool(pool, async (client) => {
    // A transaction-level lock is automatically released on rollback/crash.
    await externalAgentQuery(client, "SELECT pg_advisory_xact_lock(369, 12042026)");
    await externalAgentQuery(client, externalAgentSchemaSql);
  }).then(() => { readyPools.add(pool); });
  pendingPools.set(pool, init);
  try { await init; } finally { pendingPools.delete(pool); }
}

export async function externalAgentTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  await ensureExternalAgentSchema();
  const pool = await getPool();
  if (!pool) throw externalAgentUnavailable();
  return transactionOnPool(pool, work);
}
