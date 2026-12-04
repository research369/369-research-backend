import { createHash, randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { TRPCError } from "@trpc/server";
import type { PoolClient } from "pg";
import { externalAgentQuery as query, externalAgentTransaction as transaction } from "./externalAgentSchema.js";
export { ensureExternalAgentSchema } from "./externalAgentSchema.js";

export type ExternalAgentUser = { id: number; username: string; name: string | null; email: string | null; role: string };
export type ExternalAgentPrincipal = { id: string; name: string; user: ExternalAgentUser; scopes: string[] };
export type ExternalAgentManager = { id: number; username: string; role: string } | null;
export type ExternalAgentOperation = { state: "new" | "succeeded" | "unknown" | "processing"; result?: unknown };
export type CreateExternalAgentInput = { name: string; scopes: string[]; expiresAt?: string | null };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROCEDURE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/;
const unauthorized = () => new TRPCError({ code: "UNAUTHORIZED", message: "Ungültiger oder nicht mehr aktiver Agentenschlüssel" });
const forbidden = () => new TRPCError({ code: "FORBIDDEN", message: "Keine kontogebundene Agentenverwaltung" });
const badInput = (message = "Ungültige Agentendaten") => new TRPCError({ code: "BAD_REQUEST", message });
const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
function uuid(value: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw badInput("UUID erforderlich");
  return value.toLowerCase();
}
function procedureName(value: string): string {
  if (typeof value !== "string" || value.length > 160 || !PROCEDURE.test(value)) throw badInput("Ungültiger Prozedurname");
  return value;
}
/** The upstream router owns the exact allowlist, never global tRPC middleware. */
export function validateExternalAgentScopes(scopes: string[]): string[] {
  if (!Array.isArray(scopes) || scopes.length < 1 || scopes.length > 100 || scopes.some((scope) => typeof scope !== "string" || !/^[A-Za-z][A-Za-z0-9_.:-]{0,99}$/.test(scope))) throw badInput("1 bis 100 gültige Scopes erforderlich");
  if (new Set(scopes).size !== scopes.length) throw badInput("Doppelte Scopes sind nicht erlaubt");
  return [...scopes].sort();
}

/** JSON-only, sorted keys, no coercion/getters/toJSON/prototypes/NaN, and bounded work. */
export function canonicalExternalAgentJson(value: unknown): string {
  let nodes = 0, bytes = 0;
  const emit = (text: string) => {
    bytes += Buffer.byteLength(text, "utf8");
    if (bytes > 1024 * 1024) throw badInput("JSON überschreitet 1 MiB");
    return text;
  };
  const visit = (item: unknown, depth: number): string => {
    if (++nodes > 100000 || depth > 64) throw badInput("JSON ist zu komplex");
    if (item === null) return emit("null");
    if (typeof item === "string" || typeof item === "boolean") return emit(JSON.stringify(item));
    if (typeof item === "number") {
      if (!Number.isFinite(item)) throw badInput("Nur endliche JSON-Zahlen erlaubt");
      return emit(JSON.stringify(item));
    }
    if (typeof item !== "object") throw badInput("Nur HTTP-JSON-Daten erlaubt");
    if (Array.isArray(item)) {
      if (Object.getPrototypeOf(item) !== Array.prototype || item.length > 100000 || Object.keys(item).length !== item.length || Object.getOwnPropertyNames(item).length !== item.length + 1 || Object.getOwnPropertySymbols(item).length) throw badInput("Ungültiges JSON-Array");
      const values: string[] = [];
      for (let i = 0; i < item.length; i++) {
        const property = Object.getOwnPropertyDescriptor(item, String(i));
        if (!property || !("value" in property)) throw badInput("Ungültiges JSON-Array");
        values.push(visit(property.value, depth + 1));
      }
      return emit("[") + values.join(emit(",")) + emit("]");
    }
    const proto = Object.getPrototypeOf(item);
    if (proto !== Object.prototype && proto !== null) throw badInput("Nur einfache JSON-Objekte erlaubt");
    if (Object.getOwnPropertySymbols(item).length) throw badInput("Ungültiges JSON-Objekt");
    const keys = Object.getOwnPropertyNames(item).sort();
    const values: string[] = [];
    for (const key of keys) {
      const property = Object.getOwnPropertyDescriptor(item, key)!;
      if (!("value" in property) || !property.enumerable || ["__proto__", "constructor", "prototype"].includes(key)) throw badInput("Ungültiges JSON-Objekt");
      values.push(emit(JSON.stringify(key)) + emit(":") + visit(property.value, depth + 1));
    }
    return emit("{") + values.join(emit(",")) + emit("}");
  };
  const result = visit(value, 0);
  if (Buffer.byteLength(result, "utf8") > 1024 * 1024) throw badInput("JSON überschreitet 1 MiB");
  return result;
}

async function assertManager(client: PoolClient, manager: ExternalAgentManager): Promise<void> {
  if (!manager || !Number.isSafeInteger(manager.id) || typeof manager.username !== "string" || typeof manager.role !== "string") throw forbidden();
  // Dedicated key accounts are not existing human managers and cannot self-expand scopes.
  const account = (await query(client, `SELECT u.id, u.username, u.role::text AS role FROM users u
    WHERE u.id=$1 AND u.username=$2 AND u.role::text=$3
      AND NOT EXISTS (SELECT 1 FROM external_agents a WHERE a.user_id=u.id)
    FOR SHARE OF u`, [manager.id, manager.username, manager.role])).rows[0];
  if (!account) throw forbidden();
  if (account.role === "admin") return;
  if (account.id !== 2 || account.username !== "product_manager" || account.role !== "product_manager") throw forbidden();
  try {
    const grant = await query(client, `SELECT g.user_id FROM operations_account_capability_grants g
      JOIN users u ON u.id=g.user_id
      WHERE g.user_id=2 AND g.username='product_manager' AND g.required_role='product_manager'
        AND g.capability='operations_read' AND g.revoked_at IS NULL
        AND u.username=g.username AND u.role::text=g.required_role
      LIMIT 1 FOR SHARE OF g, u`);
    if (grant.rowCount === 1) return;
  } catch { throw forbidden(); }
  throw forbidden();
}

export async function assertExternalAgentManager(manager: ExternalAgentManager): Promise<void> {
  await transaction((client) => assertManager(client, manager));
}

type AgentRow = { id: string; name: string; user_id: number; username: string; role: string; user_name: string | null; email: string | null; scopes: string[] };
function principal(row: AgentRow): ExternalAgentPrincipal {
  return { id: row.id, name: row.name, scopes: [...row.scopes], user: { id: row.user_id, username: row.username, name: row.user_name, email: row.email, role: row.role } };
}
const activeSelect = `SELECT a.id,a.name,a.user_id,a.scopes,u.username,u.role::text AS role,u.name AS user_name,u.email
  FROM external_agents a JOIN users u ON u.id=a.user_id
  WHERE a.revoked_at IS NULL AND (a.expires_at IS NULL OR a.expires_at > clock_timestamp())
    AND u.role::text='admin' AND u.username=a.dedicated_username
    AND a.dedicated_username='agent_' || a.id::text`;
async function activePrincipal(client: PoolClient, supplied: ExternalAgentPrincipal): Promise<ExternalAgentPrincipal> {
  if (!supplied || !UUID.test(supplied.id) || !supplied.user || !Number.isSafeInteger(supplied.user.id)) throw unauthorized();
  const row = (await query<AgentRow>(client, `${activeSelect} AND a.id=$1 AND u.id=$2 AND u.username=$3 FOR SHARE OF a,u`, [supplied.id, supplied.user.id, supplied.user.username])).rows[0];
  if (!row) throw unauthorized();
  return principal(row);
}

export async function authenticateExternalAgent(token: string): Promise<ExternalAgentPrincipal> {
  if (typeof token !== "string" || token.length > 100) throw unauthorized();
  const match = /^369a_([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match || Buffer.from(match[2], "base64url").length !== 32 || Buffer.from(match[2], "base64url").toString("base64url") !== match[2]) throw unauthorized();
  const compact = match[1].replace(/-/g, "");
  const id = `${compact.slice(0, 8)}-${compact.slice(8, 12)}-${compact.slice(12, 16)}-${compact.slice(16, 20)}-${compact.slice(20)}`;
  return transaction(async (client) => {
    const row = (await query<AgentRow>(client, `${activeSelect} AND a.id=$1 AND a.key_hash=$2 FOR SHARE OF a,u`, [id, hash(token)])).rows[0];
    if (!row) throw unauthorized();
    return principal(row);
  });
}

function requireScopes(agent: ExternalAgentPrincipal, required: readonly string[]): void {
  if (!required.every(scope => agent.scopes.includes(scope))) throw new TRPCError({ code: 'FORBIDDEN', message: 'Agentenrecht wurde entzogen' });
}
/** Final read authorization boundary; required scopes come only from the trusted registry. */
export async function authorizeExternalAgentOperation(supplied: ExternalAgentPrincipal, required: readonly string[]): Promise<ExternalAgentPrincipal> {
  return transaction(async client => {
    const fresh = await activePrincipal(client, supplied);
    requireScopes(fresh, required);
    return fresh;
  });
}

async function audit(client: PoolClient, agent: { id: string; name: string }, actorId: number, event: string, requestId: string | null = null, procedure: string | null = null, status: string | null = null): Promise<void> {
  // Allowlisted metadata only: never token/hash/password/input/result/error or arbitrary payloads.
  await query(client, `INSERT INTO external_agent_audit(agent_id,agent_name,actor_user_id,event,request_id,procedure,status) VALUES($1,$2,$3,$4,$5,$6,$7)`, [agent.id, agent.name, actorId, event, requestId, procedure, status]);
}

export async function createExternalAgent(manager: ExternalAgentManager, input: CreateExternalAgentInput): Promise<{ id: string; name: string; scopes: string[]; token: string; userId: number }> {
  if (!input || typeof input.name !== "string" || input.name.trim().length < 1 || input.name.trim().length > 100 || /[\u0000-\u001f\u007f]/.test(input.name)) throw badInput("Agentenname erforderlich (max. 100 Zeichen)");
  const scopes = validateExternalAgentScopes(input.scopes), name = input.name.trim();
  let expiresAt: Date | null = null;
  if (input.expiresAt !== undefined && input.expiresAt !== null) {
    if (typeof input.expiresAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(input.expiresAt)) throw badInput("Gültiger Ablaufzeitpunkt erforderlich");
    expiresAt = new Date(input.expiresAt);
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) throw badInput("Ablaufzeitpunkt muss in der Zukunft liegen");
  }
  // Check authorization before spending password-hashing CPU. Check again in the commit transaction.
  await assertExternalAgentManager(manager);
  const id = randomUUID(), username = `agent_${id}`;
  const token = `369a_${id.replace(/-/g, "")}.${randomBytes(32).toString("base64url")}`;
  const passwordHash = await bcrypt.hash(randomBytes(48).toString("base64url"), 12);
  return transaction(async (client) => {
    await assertManager(client, manager);
    const userId = (await query(client, `INSERT INTO users(username,password_hash,name,role) VALUES($1,$2,$3,'admin') RETURNING id`, [username, passwordHash, name])).rows[0].id as number;
    await query(client, `INSERT INTO external_agents(id,user_id,dedicated_username,name,key_hash,scopes,expires_at,created_by) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8)`, [id, userId, username, name, hash(token), JSON.stringify(scopes), expiresAt, manager!.id]);
    await audit(client, { id, name }, manager!.id, "created");
    return { id, name, scopes, token, userId };
  });
}

export async function listExternalAgents(manager: ExternalAgentManager) {
  return transaction(async (client) => {
    await assertManager(client, manager);
    const rows = (await query(client, `SELECT a.id,a.name,a.user_id,a.scopes,a.expires_at,a.revoked_at,a.created_at,a.updated_at,
      (a.revoked_at IS NULL AND (a.expires_at IS NULL OR a.expires_at>clock_timestamp()) AND u.username=a.dedicated_username AND u.role::text='admin') AS active
      FROM external_agents a JOIN users u ON u.id=a.user_id ORDER BY a.created_at DESC,a.id LIMIT 1001`)).rows;
    if (rows.length > 1000) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Zu viele Agenten für die ungefilterte Liste" });
    return rows.map((r) => ({ id: r.id as string, name: r.name as string, userId: r.user_id as number, scopes: r.scopes as string[], expiresAt: r.expires_at as Date | null, revokedAt: r.revoked_at as Date | null, createdAt: r.created_at as Date, updatedAt: r.updated_at as Date, active: r.active as boolean }));
  });
}

export async function revokeExternalAgent(manager: ExternalAgentManager, id: string): Promise<{ id: string; revoked: true }> {
  id = uuid(id);
  return transaction(async (client) => {
    await assertManager(client, manager);
    const row = (await query(client, `SELECT id,name,revoked_at FROM external_agents WHERE id=$1 FOR UPDATE`, [id])).rows[0];
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Agent nicht gefunden" });
    await query(client, `UPDATE external_agents SET revoked_at=COALESCE(revoked_at,now()),scopes='[]'::jsonb,updated_at=CASE WHEN revoked_at IS NULL THEN now() ELSE updated_at END WHERE id=$1`, [id]);
    if (!row.revoked_at) await audit(client, row, manager!.id, "revoked");
    return { id, revoked: true as const };
  });
}

export async function updateExternalAgentScopes(manager: ExternalAgentManager, id: string, scopes: string[]): Promise<{ id: string; scopes: string[] }> {
  id = uuid(id); scopes = validateExternalAgentScopes(scopes);
  return transaction(async (client) => {
    await assertManager(client, manager);
    const row = (await query(client, `SELECT id,name,revoked_at,expires_at FROM external_agents WHERE id=$1 FOR UPDATE`, [id])).rows[0];
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Agent nicht gefunden" });
    if (row.revoked_at || (row.expires_at && row.expires_at.getTime() <= Date.now())) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Agent nicht mehr aktiv" });
    await query(client, `UPDATE external_agents SET scopes=$2::jsonb,updated_at=now() WHERE id=$1`, [id, JSON.stringify(scopes)]);
    await audit(client, row, manager!.id, "scopes_updated");
    return { id, scopes };
  });
}

/** Claim commits BEFORE invoking business handlers. A receipt is not a cross-transaction business atomicity guarantee. */
export async function beginExternalAgentOperation(supplied: ExternalAgentPrincipal, input: { requestId: string; procedure: string; input: unknown }, requiredScopes: readonly string[]): Promise<ExternalAgentOperation & { principal: ExternalAgentPrincipal }> {
  const requestId = uuid(input.requestId), procedure = procedureName(input.procedure);
  const inputHash = hash(canonicalExternalAgentJson({ procedure, input: input.input }));
  return transaction(async (client) => {
    const agent = await activePrincipal(client, supplied);
    requireScopes(agent, requiredScopes);
    const inserted = await query(client, `INSERT INTO external_agent_operations(agent_id,request_id,procedure,input_hash,state) VALUES($1,$2,$3,$4,'processing') ON CONFLICT(agent_id,request_id) DO NOTHING RETURNING state`, [agent.id, requestId, procedure, inputHash]);
    if (inserted.rowCount === 1) {
      await audit(client, agent, agent.user.id, "operation_claimed", requestId, procedure, "processing");
      return { state: "new", principal: agent };
    }
    const receipt = (await query(client, `SELECT state,input_hash,result FROM external_agent_operations WHERE agent_id=$1 AND request_id=$2`, [agent.id, requestId])).rows[0];
    if (!receipt || receipt.input_hash !== inputHash) throw new TRPCError({ code: "CONFLICT", message: "Request-ID wurde bereits für andere Eingaben verwendet" });
    return receipt.state === "succeeded" ? { state: "succeeded", result: receipt.result, principal: agent } : { state: receipt.state, principal: agent };
  });
}

export async function finishExternalAgentOperation(supplied: ExternalAgentPrincipal, requestId: string, result: unknown): Promise<void> {
  requestId = uuid(requestId);
  // Persist the JSON wire result. Dates become ISO strings; unsupported results fail closed.
  let json: string;
  try {
    const wire = JSON.stringify(result);
    if (wire === undefined || Buffer.byteLength(wire, "utf8") > 1024 * 1024) throw badInput("Ergebnis ist nicht speicherbar");
    json = canonicalExternalAgentJson(JSON.parse(wire));
  } catch { throw badInput("Ergebnis ist nicht speicherbar"); }
  await transaction(async (client) => {
    const agent = await activePrincipal(client, supplied);
    const row = (await query(client, `SELECT state,procedure,result FROM external_agent_operations WHERE agent_id=$1 AND request_id=$2 FOR UPDATE`, [agent.id, requestId])).rows[0];
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Request-Beleg nicht gefunden" });
    if (row.state === "succeeded") {
      if (canonicalExternalAgentJson(row.result) !== json) throw new TRPCError({ code: "CONFLICT", message: "Abweichendes bereits gespeichertes Ergebnis" });
      return;
    }
    if (row.state !== "processing") throw new TRPCError({ code: "CONFLICT", message: "Unbekannter Ausgang darf nicht automatisch fortgesetzt werden" });
    await query(client, `UPDATE external_agent_operations SET state='succeeded',result=$3::jsonb,updated_at=now() WHERE agent_id=$1 AND request_id=$2`, [agent.id, requestId, json]);
    await audit(client, agent, agent.user.id, "operation_succeeded", requestId, row.procedure, "succeeded");
  });
}

export async function failExternalAgentOperation(supplied: ExternalAgentPrincipal, requestId: string): Promise<void> {
  requestId = uuid(requestId);
  await transaction(async (client) => {
    const agent = await activePrincipal(client, supplied);
    const row = (await query(client, `SELECT state,procedure FROM external_agent_operations WHERE agent_id=$1 AND request_id=$2 FOR UPDATE`, [agent.id, requestId])).rows[0];
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Request-Beleg nicht gefunden" });
    if (row.state !== "processing") return; // Never overwrite success, or resume unknown.
    await query(client, `UPDATE external_agent_operations SET state='unknown',result=NULL,updated_at=now() WHERE agent_id=$1 AND request_id=$2`, [agent.id, requestId]);
    await audit(client, agent, agent.user.id, "operation_unknown", requestId, row.procedure, "unknown");
  });
}

export async function getExternalAgentOperation(supplied: ExternalAgentPrincipal, requestId: string): Promise<ExternalAgentOperation> {
  requestId = uuid(requestId);
  return transaction(async (client) => {
    const agent = await activePrincipal(client, supplied);
    const row = (await query(client, `SELECT state,result FROM external_agent_operations WHERE agent_id=$1 AND request_id=$2`, [agent.id, requestId])).rows[0];
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Request-Beleg nicht gefunden" });
    return row.state === "succeeded" ? { state: "succeeded", result: row.result } : { state: row.state };
  });
}

/** Optional router hook for query/non-receipt usage. Only safe metadata is accepted. */
export async function auditExternalAgentRequest(supplied: ExternalAgentPrincipal, procedure: string, status: "succeeded" | "rejected" | "unknown"): Promise<void> {
  procedure = procedureName(procedure);
  if (!["succeeded", "rejected", "unknown"].includes(status)) throw badInput();
  await transaction(async (client) => {
    const agent = await activePrincipal(client, supplied);
    await audit(client, agent, agent.user.id, "request", null, procedure, status);
  });
}
