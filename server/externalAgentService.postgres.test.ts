import assert from "node:assert/strict";
import test, { before, after, beforeEach, mock } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import pg from "pg";
import { ENV } from "./env.js";
import { getPool, closeDb } from "./db.js";
import {
  ensureExternalAgentSchema, assertExternalAgentManager, authenticateExternalAgent,
  createExternalAgent, listExternalAgents, revokeExternalAgent, updateExternalAgentScopes,
  beginExternalAgentOperation as claimExternalAgentOperation, finishExternalAgentOperation, failExternalAgentOperation,
  getExternalAgentOperation, auditExternalAgentRequest, authorizeExternalAgentOperation, type ExternalAgentPrincipal,
} from "./externalAgentService.js";

// This fixture helper supplies explicit synthetic business scopes; production calls
// must pass the mandatory trusted registry scopes to the actual claim function.
const beginExternalAgentOperation = (supplied: ExternalAgentPrincipal, input: Parameters<typeof claimExternalAgentOperation>[1], required: readonly string[] = supplied.scopes) => claimExternalAgentOperation(supplied, input, required);

const socket = process.env.EXTERNAL_AGENT_TEST_PG_SOCKET;
if (!socket?.startsWith("/tmp/369-external-agents.") || !socket.endsWith("/socket") || process.env.EXTERNAL_AGENT_TEST_PG_PORT !== "55466"
  || process.env.EXTERNAL_AGENT_TEST_SANITIZED !== "1" || process.env.DATABASE_URL || process.env.RAILWAY_DB_URL || process.env.DOTENV_CONFIG_PATH !== "/dev/null") throw Error("DEDICATED_LOCAL_FIXTURE_REQUIRED");
const admin = { id: 1, username: "fixture_admin", role: "admin" };
const manager = { id: 2, username: "product_manager", role: "product_manager" };
const denied = (error: any) => ["UNAUTHORIZED", "FORBIDDEN"].includes(error.code);
const conflict = (error: any) => error.code === "CONFLICT";
let pool: pg.Pool;
let external = 0;
const url = `postgresql://external_agent_local@localhost:55466/external_agent_local?host=${encodeURIComponent(socket!)}`;

before(async () => {
  mock.method(globalThis, "fetch", async () => { external++; throw Error("NETWORK_FORBIDDEN"); });
  await closeDb(); ENV.databaseUrl = url;
  ENV.resendApiKey = ""; ENV.bunqApiKey = ""; ENV.forgeApiKey = ""; ENV.dhlApiKey = ""; ENV.dhlTrackingApiKey = "";
  const localPool = await getPool(); assert(localPool); pool = localPool;
  // Exact users column contract and exact operations_read grant contract, isolated only.
  await pool.query(`CREATE TYPE user_role AS ENUM ('user','admin','product_manager');
    CREATE TABLE users (
      id serial PRIMARY KEY, username varchar(100) NOT NULL UNIQUE,
      password_hash text NOT NULL, name text, email varchar(320),
      role user_role NOT NULL DEFAULT 'user', created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now(), last_signed_in timestamp NOT NULL DEFAULT now(),
      totp_secret text, totp_enabled integer NOT NULL DEFAULT 0
    );
    CREATE TABLE operations_account_capability_grants (
      user_id integer NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      username varchar(100) NOT NULL, required_role varchar(40) NOT NULL CHECK (required_role='product_manager'),
      capability varchar(40) NOT NULL CHECK (capability IN ('operations_read','partner_credit_adjust','order_cleanup')),
      grant_reason text NOT NULL, granted_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz,
      PRIMARY KEY(user_id,capability)
    );
    INSERT INTO users(id,username,password_hash,role) VALUES
      (1,'fixture_admin','synthetic-unusable-password','admin'),
      (2,'product_manager','synthetic-unusable-password','product_manager'),
      (3,'other_manager','synthetic-unusable-password','product_manager');
    SELECT setval(pg_get_serial_sequence('users','id'),3);
    INSERT INTO operations_account_capability_grants(user_id,username,required_role,capability,grant_reason)
      VALUES(2,'product_manager','product_manager','operations_read','isolated explicit fixture authorization');`);
  await ensureExternalAgentSchema();
});
beforeEach(async () => {
  await pool.query(`TRUNCATE external_agent_audit,external_agent_operations,external_agents RESTART IDENTITY;
    DELETE FROM users WHERE id>3;
    UPDATE users SET username='fixture_admin',role='admin' WHERE id=1;
    UPDATE users SET username='product_manager',role='product_manager' WHERE id=2;
    UPDATE operations_account_capability_grants SET user_id=2,username='product_manager',required_role='product_manager',revoked_at=NULL;
    SELECT setval(pg_get_serial_sequence('users','id'),3);`);
});
after(async () => { await closeDb(); ENV.databaseUrl = ""; mock.restoreAll(); assert.equal(external, 0); });
async function agent(name = "Synthetic agent", scopes = ["business:read", "business:write"]) {
  const created = await createExternalAgent(manager, { name, scopes });
  return { created, principal: await authenticateExternalAgent(created.token) };
}
const op = (requestId = randomUUID(), input: unknown = { articleId: 1, quantity: 2 }) => ({ requestId, procedure: "article.update", input });

test("lazy additive schema replay preserves users and grants, with no global readiness dependency", async () => {
  const beforeUsers = (await pool.query("SELECT * FROM users ORDER BY id")).rows;
  const beforeGrants = (await pool.query("SELECT * FROM operations_account_capability_grants")).rows;
  await Promise.all(Array.from({ length: 8 }, () => ensureExternalAgentSchema()));
  assert.deepEqual((await pool.query("SELECT * FROM users ORDER BY id")).rows, beforeUsers);
  assert.deepEqual((await pool.query("SELECT * FROM operations_account_capability_grants")).rows, beforeGrants);
});
test("creation yields unique actual admin identities, one-time keys and only stored SHA-256", async () => {
  const a = await agent(), b = await agent("Second synthetic agent");
  assert.notEqual(a.created.id, b.created.id); assert.notEqual(a.created.userId, b.created.userId);
  assert.match(a.created.token, /^369a_[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(a.principal.user, { id: a.created.userId, username: `agent_${a.created.id}`, name: "Synthetic agent", email: null, role: "admin" });
  const stored = (await pool.query("SELECT a.*,u.password_hash FROM external_agents a JOIN users u ON u.id=a.user_id WHERE a.id=$1", [a.created.id])).rows[0];
  assert.equal(stored.key_hash, createHash("sha256").update(a.created.token).digest("hex"));
  assert.match(stored.password_hash, /^\$2[aby]\$12\$/);
  assert.equal(await bcrypt.compare("guess", stored.password_hash), false);
  assert(!JSON.stringify(stored).includes(a.created.token));
  const list = await listExternalAgents(manager);
  assert.equal(list.length, 2); assert(list.every((row) => row.active));
  assert(!JSON.stringify(list).match(/key_hash|password|token/));
});
test("fresh manager authorization rejects stale identity, generic PMs, renamed roles and missing/revoked grants", async () => {
  await assertExternalAgentManager(admin); await assertExternalAgentManager(manager);
  for (const supplied of [null, { ...manager, id: 3 }, { ...manager, username: "other" }, { ...manager, role: "admin" }, { ...admin, id: 99 }, { ...admin, username: "other" }]) await assert.rejects(assertExternalAgentManager(supplied), denied);
  await pool.query("UPDATE operations_account_capability_grants SET revoked_at=now()");
  await assert.rejects(assertExternalAgentManager(manager), denied);
  await pool.query("UPDATE operations_account_capability_grants SET revoked_at=NULL; UPDATE users SET username='renamed' WHERE id=2");
  await assert.rejects(assertExternalAgentManager(manager), denied);
  await pool.query("UPDATE users SET username='product_manager',role='user' WHERE id=2");
  await assert.rejects(assertExternalAgentManager(manager), denied);
  await pool.query("UPDATE users SET role='product_manager' WHERE id=2; ALTER TABLE operations_account_capability_grants RENAME TO hidden_local_grants");
  try { await assert.rejects(assertExternalAgentManager(manager), denied); await assertExternalAgentManager(admin); }
  finally { await pool.query("ALTER TABLE hidden_local_grants RENAME TO operations_account_capability_grants"); }
});
test("dedicated agent accounts cannot create agents, list keys, revoke or expand their scopes", async () => {
  const { principal, created } = await agent();
  for (const attempt of [() => assertExternalAgentManager(principal.user), () => createExternalAgent(principal.user, { name: "Forbidden", scopes: ["business:write"] }), () => listExternalAgents(principal.user), () => revokeExternalAgent(principal.user, created.id), () => updateExternalAgentScopes(principal.user, created.id, ["business:write"])]) await assert.rejects(attempt(), denied);
  assert.equal((await listExternalAgents(admin)).length, 1);
});
test("existing ordinary JWT/session auth rejects API keys and unknown dedicated-account password login", async () => {
  const { created } = await agent();
  const { verifyToken, getUserFromRequest, handleLogin } = await import("./auth.js");
  assert.equal(verifyToken(created.token), null);
  assert.equal(await getUserFromRequest({ headers: { authorization: `Bearer ${created.token}` } } as any), null);
  assert.equal(await getUserFromRequest({ headers: { cookie: `369_session=${created.token}` } } as any), null);
  let status = 0, body: any, cookies = 0;
  const response: any = { status(code: number) { status = code; return this; }, json(value: any) { body = value; return this; }, cookie() { cookies++; return this; } };
  await handleLogin({ body: { username: `agent_${created.id}`, password: "synthetic-wrong-password" } } as any, response);
  assert.equal(status, 401); assert.equal(cookies, 0); assert(!body.token);
});
test("authentication always checks hash, bound current username, role, expiry and revocation", async () => {
  const { created } = await agent();
  const changedToken = created.token.slice(0, -3) + "AAA";
  await assert.rejects(authenticateExternalAgent(changedToken), denied);
  await pool.query("UPDATE users SET username='renamed_agent' WHERE id=$1", [created.userId]);
  await assert.rejects(authenticateExternalAgent(created.token), denied);
  await pool.query("UPDATE users SET username=$2,role='user' WHERE id=$1", [created.userId, `agent_${created.id}`]);
  await assert.rejects(authenticateExternalAgent(created.token), denied);
  await pool.query("UPDATE users SET role='admin' WHERE id=$1", [created.userId]);
  await authenticateExternalAgent(created.token);
  await pool.query("UPDATE external_agents SET expires_at=now()-interval '1 second' WHERE id=$1", [created.id]);
  await assert.rejects(authenticateExternalAgent(created.token), denied);
  await pool.query("UPDATE external_agents SET expires_at=NULL WHERE id=$1", [created.id]);
  await revokeExternalAgent(manager, created.id);
  await assert.rejects(authenticateExternalAgent(created.token), denied);
});
test("scope updates are fresh and revocation is idempotent without future scope restoration", async () => {
  const { created, principal } = await agent();
  await updateExternalAgentScopes(manager, created.id, ["business:read"]);
  assert.deepEqual((await authenticateExternalAgent(created.token)).scopes, ["business:read"]);
  assert.equal(principal.scopes.length, 2);
  await revokeExternalAgent(manager, created.id); await revokeExternalAgent(admin, created.id);
  const [listed] = await listExternalAgents(manager);
  assert.deepEqual(listed.scopes, []); assert.equal(listed.active, false);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM external_agent_audit WHERE event='revoked'")).rows[0].n, 1);
  await assert.rejects(updateExternalAgentScopes(manager, created.id, ["business:write"]), (error: any) => error.code === "PRECONDITION_FAILED");
  await assert.rejects(beginExternalAgentOperation(principal, op()), denied);
});
test('committed scope removal rejects stale principals at the final read and mutation authorization boundary',async()=>{
  const {created,principal}=await agent('Scope race',['catalog.read','inventory.write']);
  await updateExternalAgentScopes(manager,created.id,['catalog.read']);
  await assert.rejects(beginExternalAgentOperation(principal,op(),['inventory.write']),denied);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM external_agent_operations')).rows[0].n,0);
  const fresh=await authorizeExternalAgentOperation(principal,['catalog.read']);assert.deepEqual(fresh.scopes,['catalog.read']);
  await updateExternalAgentScopes(manager,created.id,['customers.read']);
  await assert.rejects(authorizeExternalAgentOperation(principal,['catalog.read']),denied);
  const claim=await beginExternalAgentOperation(principal,op(),['customers.read']);assert.equal(claim.state,'new');assert.deepEqual(claim.principal.scopes,['customers.read']);
});
test("invalid creation validates bounded fields and future expiry without creating account rows", async () => {
  for (const input of [{ name: "", scopes: ["read"] }, { name: "a".repeat(101), scopes: ["read"] }, { name: "bad\nname", scopes: ["read"] }, { name: "Valid", scopes: [] }, { name: "Valid", scopes: ["read"], expiresAt: "not-a-date" }, { name: "Valid", scopes: ["read"], expiresAt: "2020-01-01T00:00:00Z" }]) await assert.rejects(createExternalAgent(manager, input), (error: any) => error.code === "BAD_REQUEST");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM users")).rows[0].n, 3);
  const a = await createExternalAgent(admin, { name: "Expiring", scopes: ["read"], expiresAt: new Date(Date.now() + 60000).toISOString() });
  assert.equal((await authenticateExternalAgent(a.token)).id, a.id);
});
test("key creation is transactional: failed durable audit cannot leave an orphan admin identity or key", async () => {
  const blocker = await pool.connect();
  try {
    await blocker.query("BEGIN; LOCK TABLE external_agent_audit IN ACCESS EXCLUSIVE MODE");
    await assert.rejects(createExternalAgent(manager, { name: "Must roll back", scopes: ["business:read"] }), (error: any) => error.code === "SERVICE_UNAVAILABLE");
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM external_agents")).rows[0].n, 0);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM users")).rows[0].n, 3);
    await blocker.query("ROLLBACK");
  } finally { blocker.release(); }
});
test("claim commits before business work and concurrent identical requests execute only one caller", async () => {
  const { principal } = await agent(), input = op();
  const calls = await Promise.all(Array.from({ length: 12 }, () => beginExternalAgentOperation(principal, input)));
  assert.equal(calls.filter((r) => r.state === "new").length, 1);
  assert.equal(calls.filter((r) => r.state === "processing").length, 11);
  const observer = new pg.Pool({ connectionString: url });
  try { assert.equal((await observer.query("SELECT state FROM external_agent_operations WHERE agent_id=$1 AND request_id=$2", [principal.id, input.requestId])).rows[0].state, "processing"); }
  finally { await observer.end(); }
  assert.deepEqual(await getExternalAgentOperation(principal, input.requestId), { state: "processing" });
});
test("canonical request hash prevents changed inputs or procedures with 409 conflict", async () => {
  const { principal } = await agent(), input = op();
  assert.deepEqual(await beginExternalAgentOperation(principal, input), { state: "new", principal });
  assert.deepEqual(await beginExternalAgentOperation(principal, { ...input, input: { quantity: 2, articleId: 1 } }), { state: "processing", principal });
  await assert.rejects(beginExternalAgentOperation(principal, { ...input, input: { quantity: 3, articleId: 1 } }), conflict);
  await assert.rejects(beginExternalAgentOperation(principal, { ...input, procedure: "article.delete" }), conflict);
});
test("success JSON results survive repeated requests, normalize dates and cannot be overwritten", async () => {
  const { principal } = await agent(), input = op();
  await beginExternalAgentOperation(principal, input);
  const result = { order: "synthetic", at: new Date("2026-12-04T08:00:00Z"), nested: [null, false, 2] };
  await finishExternalAgentOperation(principal, input.requestId, result);
  const expected = { state: "succeeded", result: { ...result, at: result.at.toISOString() } };
  assert.deepEqual(await getExternalAgentOperation(principal, input.requestId), expected);
  assert.deepEqual(await beginExternalAgentOperation(principal, input), { ...expected, principal });
  await finishExternalAgentOperation(principal, input.requestId, result);
  await failExternalAgentOperation(principal, input.requestId);
  assert.deepEqual(await getExternalAgentOperation(principal, input.requestId), expected);
  await assert.rejects(finishExternalAgentOperation(principal, input.requestId, { changed: true }), conflict);
});
test("business exceptions mean unknown, never retry or convert unknown to success blindly", async () => {
  const { principal } = await agent(), input = op();
  await beginExternalAgentOperation(principal, input);
  await failExternalAgentOperation(principal, input.requestId); await failExternalAgentOperation(principal, input.requestId);
  assert.deepEqual(await getExternalAgentOperation(principal, input.requestId), { state: "unknown" });
  assert.deepEqual(await beginExternalAgentOperation(principal, input), { state: "unknown", principal });
  await assert.rejects(finishExternalAgentOperation(principal, input.requestId, { okay: true }), conflict);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM external_agent_audit WHERE event='operation_unknown'")).rows[0].n, 1);
});
test("same UUID on separate keys is isolated and neither key can retrieve another key's receipt", async () => {
  const a = await agent(), b = await agent("Second"), input = op();
  await beginExternalAgentOperation(a.principal, input);
  await finishExternalAgentOperation(a.principal, input.requestId, { owner: "a" });
  await assert.rejects(getExternalAgentOperation(b.principal, input.requestId), (error: any) => error.code === "NOT_FOUND");
  assert.deepEqual(await beginExternalAgentOperation(b.principal, { ...input, input: { different: true } }), { state: "new", principal: b.principal });
  await finishExternalAgentOperation(b.principal, input.requestId, { owner: "b" });
  assert.deepEqual(await getExternalAgentOperation(a.principal, input.requestId), { state: "succeeded", result: { owner: "a" } });
  await assert.rejects(getExternalAgentOperation({ ...a.principal, user: b.principal.user } as ExternalAgentPrincipal, input.requestId), denied);
});
test("invalid receipts and results fail closed, preserving a committed claim as processing", async () => {
  const { principal } = await agent(), input = op();
  await assert.rejects(beginExternalAgentOperation(principal, { ...input, requestId: "not-uuid" }), (error: any) => error.code === "BAD_REQUEST");
  await assert.rejects(beginExternalAgentOperation(principal, { ...input, procedure: "secret\nprocedure" }), (error: any) => error.code === "BAD_REQUEST");
  await assert.rejects(beginExternalAgentOperation(principal, { ...input, input: { amount: NaN } }), (error: any) => error.code === "BAD_REQUEST");
  await beginExternalAgentOperation(principal, input);
  await assert.rejects(finishExternalAgentOperation(principal, input.requestId, undefined), (error: any) => error.code === "BAD_REQUEST");
  assert.deepEqual(await getExternalAgentOperation(principal, input.requestId), { state: "processing" });
  for (const action of [() => finishExternalAgentOperation(principal, randomUUID(), null), () => failExternalAgentOperation(principal, randomUUID()), () => getExternalAgentOperation(principal, randomUUID())]) await assert.rejects(action(), (error: any) => error.code === "NOT_FOUND");
});
test("audits contain safe identity/procedure/status only, not secrets, inputs, results or raw exceptions", async () => {
  const { principal, created } = await agent(), input = op(randomUUID(), { secret: "SYNTHETIC_PRIVATE_INPUT" });
  await beginExternalAgentOperation(principal, input);
  await finishExternalAgentOperation(principal, input.requestId, { private: "SYNTHETIC_PRIVATE_RESULT" });
  await auditExternalAgentRequest(principal, "article.list", "succeeded");
  await auditExternalAgentRequest(principal, "article.update", "rejected");
  const rows = (await pool.query("SELECT * FROM external_agent_audit ORDER BY id")).rows;
  const serialized = JSON.stringify(rows);
  for (const secret of [created.token, "SYNTHETIC_PRIVATE_INPUT", "SYNTHETIC_PRIVATE_RESULT", "password", "key_hash"]) assert(!serialized.includes(secret));
  assert(rows.every((r) => r.agent_id === principal.id && r.agent_name === principal.name));
  await assert.rejects(auditExternalAgentRequest(principal, "article.list", "secret" as any), (error: any) => error.code === "BAD_REQUEST");
});
test("stuck processing is durable across pool restart and is never claimed again", async () => {
  const { principal } = await agent(), input = op();
  await beginExternalAgentOperation(principal, input);
  await closeDb();
  const reconnected = await getPool(); assert(reconnected); pool = reconnected;
  assert.deepEqual(await beginExternalAgentOperation(principal, input), { state: "processing", principal });
});
test("schema advisory lock is bounded, returns 503, can retry and does not change users", async () => {
  const blockerPool = new pg.Pool({ connectionString: url });
  const blocker = await blockerPool.connect();
  try {
    await blocker.query("BEGIN; SELECT pg_advisory_xact_lock(369,12042026)");
    const original = (await blocker.query("SELECT id,username FROM users ORDER BY id")).rows;
    // New pool bypasses only the local successful-init cache; same isolated DB.
    await closeDb();
    const started = Date.now();
    await assert.rejects(ensureExternalAgentSchema(), (error: any) => error.code === "SERVICE_UNAVAILABLE");
    assert(Date.now() - started < 5000);
    assert.deepEqual((await blocker.query("SELECT id,username FROM users ORDER BY id")).rows, original);
    await blocker.query("ROLLBACK");
  } finally { blocker.release(); await blockerPool.end(); }
  const localPool = await getPool(); assert(localPool); pool = localPool;
  await ensureExternalAgentSchema();
});
test("exhausted legacy connection pool fails within bounded acquisition timeout and recovers", async () => {
  const { created } = await agent();
  const held = await Promise.all(Array.from({ length: 10 }, () => pool.connect()));
  try {
    const started = Date.now();
    await assert.rejects(authenticateExternalAgent(created.token), (error: any) => error.code === "SERVICE_UNAVAILABLE");
    assert(Date.now() - started < 3000);
  } finally { for (const client of held) client.release(); }
  assert.equal((await authenticateExternalAgent(created.token)).id, created.id);
});
