import express, { type Request, type Response, type NextFunction, type ErrorRequestHandler } from "express";
import rateLimit from "express-rate-limit";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type * as Core from "./externalAgentService.js";
import { EXTERNAL_AGENT_SCOPES, getExternalAgentRegistry, describeExternalAgentOperation,
  type ExternalAgentRegistry, type ExternalAgentOperation } from "./externalAgentRegistry.js";

type Principal = Core.ExternalAgentPrincipal;
type Manager = Core.ExternalAgentManager;
type Service = typeof Core;
export interface ExternalAgentRouterDependencies {
  authenticateExternalAgent: Service["authenticateExternalAgent"];
  authorizeExternalAgentOperation: Service["authorizeExternalAgentOperation"];
  assertExternalAgentManager: Service["assertExternalAgentManager"];
  createExternalAgent: Service["createExternalAgent"];
  listExternalAgents: Service["listExternalAgents"];
  revokeExternalAgent: Service["revokeExternalAgent"];
  updateExternalAgentScopes: Service["updateExternalAgentScopes"];
  beginExternalAgentOperation: Service["beginExternalAgentOperation"];
  finishExternalAgentOperation: Service["finishExternalAgentOperation"];
  failExternalAgentOperation: Service["failExternalAgentOperation"];
  getExternalAgentOperation: Service["getExternalAgentOperation"];
  auditExternalAgentRequest: Service["auditExternalAgentRequest"];
  getUserFromRequest(req: Request): Promise<Manager>;
  getRegistry(): Promise<ExternalAgentRegistry>;
  dispatch(operation: ExternalAgentOperation, principal: Principal, input: unknown, req: Request, res: Response): Promise<unknown>;
  diagnoseDhlReturns(): Promise<unknown>;
}
// Lazy imports keep this independent of global startup/readiness and enable DB-free
// HTTP tests. The core lazily ensures its additive schema when actually needed.
const defaults: ExternalAgentRouterDependencies = {
  authenticateExternalAgent: async (...args) => (await import("./externalAgentService.js")).authenticateExternalAgent(...args),
  authorizeExternalAgentOperation: async (...args) => (await import("./externalAgentService.js")).authorizeExternalAgentOperation(...args),
  assertExternalAgentManager: async (...args) => (await import("./externalAgentService.js")).assertExternalAgentManager(...args),
  createExternalAgent: async (...args) => (await import("./externalAgentService.js")).createExternalAgent(...args),
  listExternalAgents: async (...args) => (await import("./externalAgentService.js")).listExternalAgents(...args),
  revokeExternalAgent: async (...args) => (await import("./externalAgentService.js")).revokeExternalAgent(...args),
  updateExternalAgentScopes: async (...args) => (await import("./externalAgentService.js")).updateExternalAgentScopes(...args),
  beginExternalAgentOperation: async (...args) => (await import("./externalAgentService.js")).beginExternalAgentOperation(...args),
  finishExternalAgentOperation: async (...args) => (await import("./externalAgentService.js")).finishExternalAgentOperation(...args),
  failExternalAgentOperation: async (...args) => (await import("./externalAgentService.js")).failExternalAgentOperation(...args),
  getExternalAgentOperation: async (...args) => (await import("./externalAgentService.js")).getExternalAgentOperation(...args),
  auditExternalAgentRequest: async (...args) => (await import("./externalAgentService.js")).auditExternalAgentRequest(...args),
  getUserFromRequest: async req => (await import("./auth.js")).getUserFromRequest(req),
  getRegistry: getExternalAgentRegistry,
  async dispatch(operation, principal, input, req, res) {
    const { appRouter } = await import("./routers.js");
    // Principal comes only from the key service. Never merge input into context,
    // never synthesize authentication headers or forward input.req/input.user.
    const caller = appRouter.createCaller({ req, res, user: principal.user, externalAgent: true });
    return operation.invoke(caller, input);
  },
  diagnoseDhlReturns: async () => new (await import("./dhlReturnsService.js")).DhlReturnsApi().checkAccess(),
};
const uuid = z.string().uuid().transform(value => value.toLowerCase());
const callSchema = z.object({
  procedure: z.string().min(1).max(160).regex(/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/),
  input: z.unknown().optional(), requestId: uuid.optional(),
}).strict();
const scopesSchema = z.array(z.enum(EXTERNAL_AGENT_SCOPES)).min(1).max(EXTERNAL_AGENT_SCOPES.length)
  .refine(scopes => new Set(scopes).size === scopes.length);
const createKeySchema = z.object({
  name: z.string().trim().min(1).max(100).refine(name => !/[\u0000-\u001f\u007f]/.test(name)),
  scopes: scopesSchema,
  expiresAt: z.string().datetime({ offset: true }).refine(value => new Date(value).getTime() > Date.now()).nullable().optional(),
}).strict();
const updateKeySchema = z.object({ scopes: scopesSchema }).strict();
const KEY_FORMAT = /^369a_(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.[A-Za-z0-9_-]{43}$/;

const publicErrors: Record<string, { status: number; message: string }> = {
  BAD_REQUEST: { status: 400, message: "Ungültige Anfrage oder Eingabedaten" },
  UNAUTHORIZED: { status: 401, message: "Gültiger Agentenschlüssel bzw. menschliche Anmeldung erforderlich" },
  FORBIDDEN: { status: 403, message: "Keine Berechtigung für diese Operation" },
  NOT_FOUND: { status: 404, message: "Operation oder Datensatz nicht gefunden" },
  METHOD_NOT_SUPPORTED: { status: 405, message: "HTTP-Methode nicht unterstützt" },
  CONFLICT: { status: 409, message: "Konflikt; aktuellen Zustand und Request-Beleg prüfen" },
  PRECONDITION_FAILED: { status: 412, message: "Voraussetzung nicht erfüllt; aktuellen Geschäftszustand prüfen" },
  PAYLOAD_TOO_LARGE: { status: 413, message: "JSON-Anfrage maximal 2 MiB" },
  UNSUPPORTED_MEDIA_TYPE: { status: 415, message: "Nur unkomprimiertes application/json wird unterstützt" },
  UNPROCESSABLE_CONTENT: { status: 422, message: "Eingabedaten nicht verarbeitbar" },
  TOO_MANY_REQUESTS: { status: 429, message: "Zu viele Anfragen; später erneut versuchen" },
  INTERNAL_SERVER_ERROR: { status: 500, message: "Interner Fehler; bei Schreibaufrufen Request-Beleg prüfen" },
  NOT_IMPLEMENTED: { status: 501, message: "Operation nicht verfügbar" },
  BAD_GATEWAY: { status: 502, message: "Geschäftsdienst vorübergehend nicht verfügbar" },
  SERVICE_UNAVAILABLE: { status: 503, message: "Agentendienst vorübergehend nicht verfügbar" },
  GATEWAY_TIMEOUT: { status: 504, message: "Zeitüberschreitung; Request-Beleg prüfen" },
  TIMEOUT: { status: 504, message: "Zeitüberschreitung; Request-Beleg prüfen" },
};
function sendError(res: Response, code: string): void {
  const safe = Object.hasOwn(publicErrors, code) ? publicErrors[code] : publicErrors.INTERNAL_SERVER_ERROR;
  res.status(safe.status).json({ ok: false, error: { code: Object.hasOwn(publicErrors, code) ? code : "INTERNAL_SERVER_ERROR", message: safe.message } });
}
const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  if (res.headersSent) return;
  // Never echo TRPCError.message: legacy messages can contain SQL, submitted
  // values, downstream responses or tokens. No stack/cause/Zod payload escapes.
  if (error instanceof z.ZodError) return sendError(res, "BAD_REQUEST");
  if (error instanceof TRPCError) return sendError(res, error.code);
  if (error?.type === "entity.too.large") return sendError(res, "PAYLOAD_TOO_LARGE");
  if (error?.type === "encoding.unsupported" || error?.type === "charset.unsupported") return sendError(res, "UNSUPPORTED_MEDIA_TYPE");
  if (["entity.parse.failed","request.aborted","request.size.invalid"].includes(error?.type)) return sendError(res, "BAD_REQUEST");
  return sendError(res, "INTERNAL_SERVER_ERROR");
};
const asyncRoute = (work: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => { void work(req, res).catch(next); };
const ok = (res: Response, data: unknown, status = 200) => { res.status(status).json({ ok: true, data: data === undefined ? null : data }); };

/** Reject dangerous JSON keys even in read inputs; never use recursive stack walks. */
function assertSafeJson(value: unknown): void {
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let nodes = 0;
  while (pending.length) {
    const item = pending.pop()!;
    if (++nodes > 100000 || item.depth > 64) throw new TRPCError({ code: "BAD_REQUEST" });
    if (!item.value || typeof item.value !== "object") continue;
    if (Object.keys(item.value).some(key => ["__proto__", "prototype", "constructor"].includes(key))) throw new TRPCError({ code: "BAD_REQUEST" });
    for (const child of Object.values(item.value)) pending.push({ value: child, depth: item.depth + 1 });
  }
}

function openApi(registry: ExternalAgentRegistry, principal: Principal) {
  const operations = [...registry.values()].filter(operation => operation.scopes.every(scope => principal.scopes.includes(scope))
    && (!operation.allowedAgentIds || operation.allowedAgentIds.includes(principal.id)));
  const success = { description: "JSON-Ergebnis ohne SuperJSON", content: { "application/json": { schema: { type: "object", required: ["ok","data"], properties: { ok: { type: "boolean", enum: [true] }, data: {} } } } } };
  const failure = { description: "Begrenzter öffentlicher Fehler {ok:false,error:{code,message}}" };
  const responses = { "200": success, "400": failure, "401": failure, "403": failure, "409": failure, "413": failure, "429": failure, "503": failure };
  const keyRequest = { type: "object", required: ["name","scopes"], additionalProperties: false, properties: {
    name: { type: "string", minLength: 1, maxLength: 100 }, scopes: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: EXTERNAL_AGENT_SCOPES } },
    expiresAt: { type: "string", format: "date-time", nullable: true },
  } };
  return {
    openapi: "3.0.3", info: { title: "369 Research External Agent API", version: "1.0.0", description: "Explizite kanonische Geschäftsoperationen. Bestehende Zod-Validierung ist maßgeblich; Refinements/Transforms sind nicht vollständig als JSON Schema darstellbar." },
    servers: [{ url: "/api/agents/v1" }], security: [{ ExternalAgentKey: [] }],
    components: { securitySchemes: { ExternalAgentKey: { type: "http", scheme: "bearer", bearerFormat: "369a API key" }, HumanSession: { type: "http", scheme: "bearer", bearerFormat: "existing human JWT (management only)" } } },
    paths: {
      "/capabilities": { get: { operationId: "getCapabilities", responses } },
      "/openapi.json": { get: { operationId: "getOpenApi", responses: { "200": { description: "Native OpenAPI JSON document (no result envelope)" }, "401": failure } } },
      "/call": { post: { operationId: "callBusinessOperation", requestBody: { required: true, content: { "application/json": { schema: operations.length ? { oneOf: operations.map(operation => ({
        type: "object", additionalProperties: false, required: operation.type === "mutation" ? ["procedure","requestId"] : ["procedure"],
        properties: { procedure: { type: "string", enum: [operation.procedure] }, input: operation.inputSchema, requestId: { type: "string", format: "uuid" } },
        "x-required-scopes": operation.scopes, "x-trpc-type": operation.type,
      })) } : { type: "object", description: "No operations granted for this key" } } } }, responses } },
      "/operations/{requestId}": { get: { operationId: "getOwnOperationReceipt", parameters: [{ name: "requestId", in: "path", required: true, schema: { type: "string", format: "uuid" } }], responses } },
      "/keys": {
        get: { operationId: "listAgentKeys", security: [{ HumanSession: [] }], responses },
        post: { operationId: "createAgentKey", security: [{ HumanSession: [] }], requestBody: { required: true, content: { "application/json": { schema: keyRequest } } }, responses: { ...responses, "201": success } },
      },
      "/keys/{id}": {
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
        delete: { operationId: "revokeAgentKey", security: [{ HumanSession: [] }], responses },
        patch: { operationId: "replaceAgentKeyScopes", security: [{ HumanSession: [] }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", additionalProperties: false, required: ["scopes"], properties: { scopes: keyRequest.properties.scopes } } } } }, responses },
      },
    }, "x-operations": operations.map(describeExternalAgentOperation),
  };
}

export function createExternalAgentRouter(overrides: Partial<ExternalAgentRouterDependencies> = {}) {
  const deps = { ...defaults, ...overrides };
  const router = express.Router();
  router.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store, private"); res.setHeader("Pragma", "no-cache"); next(); });
  router.use(rateLimit({ windowMs: 60000, limit: 120, standardHeaders: "draft-7", legacyHeaders: false,
    handler: (_req, res) => sendError(res, "TOO_MANY_REQUESTS"),
  }));
  router.use((req, res, next) => {
    if (["POST","PATCH","PUT"].includes(req.method) && !req.is("application/json")) return sendError(res, "UNSUPPORTED_MEDIA_TYPE");
    if (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity") return sendError(res, "UNSUPPORTED_MEDIA_TYPE");
    next();
  });
  router.use(express.json({ limit: "2mb", inflate: false, strict: true }));
  router.use((req, _res, next) => { try { assertSafeJson(req.body); next(); } catch (error) { next(error); } });

  async function human(req: Request): Promise<Manager> {
    // A bearer API key never becomes a human JWT manager, even with cookies.
    if (req.headers.authorization?.startsWith("Bearer 369a_") || Object.keys(req.query).length) throw new TRPCError({ code: "UNAUTHORIZED" });
    const manager = await deps.getUserFromRequest(req);
    if (!manager) throw new TRPCError({ code: "UNAUTHORIZED" });
    await deps.assertExternalAgentManager(manager);
    return manager;
  }
  async function agent(req: Request): Promise<Principal> {
    if (req.headers.cookie || Object.keys(req.query).length) throw new TRPCError({ code: "UNAUTHORIZED" });
    const authorization = req.headers.authorization;
    if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) throw new TRPCError({ code: "UNAUTHORIZED" });
    const token = authorization.slice(7);
    if (!KEY_FORMAT.test(token)) throw new TRPCError({ code: "UNAUTHORIZED" });
    return deps.authenticateExternalAgent(token);
  }
  router.get("/keys", asyncRoute(async (req,res) => { const manager = await human(req); ok(res, await deps.listExternalAgents(manager)); }));
  router.post("/keys", asyncRoute(async (req,res) => {
    const manager = await human(req); const input = createKeySchema.parse(req.body);
    ok(res, await deps.createExternalAgent(manager, input), 201);
  }));
  router.delete("/keys/:id", asyncRoute(async (req,res) => { const manager = await human(req); ok(res, await deps.revokeExternalAgent(manager, uuid.parse(req.params.id))); }));
  router.patch("/keys/:id", asyncRoute(async (req,res) => { const manager = await human(req); const input = updateKeySchema.parse(req.body); ok(res, await deps.updateExternalAgentScopes(manager, uuid.parse(req.params.id), input.scopes)); }));
  router.get("/capabilities", asyncRoute(async (req,res) => {
    const principal = await agent(req); const registry = await deps.getRegistry();
    ok(res, { key: { id: principal.id, name: principal.name }, scopes: principal.scopes,
      operations: [...registry.values()].filter(operation => operation.scopes.every(scope => principal.scopes.includes(scope))
        && (!operation.allowedAgentIds || operation.allowedAgentIds.includes(principal.id))).map(describeExternalAgentOperation),
      limits: { jsonBytes: 2 * 1024 * 1024, requestsPerMinutePerIp: 120 },
      mutationReceiptPolicy: "UUID requestId required; processing/unknown never auto-reexecuted; receipts are key-bound" });
  }));
  router.get("/openapi.json", asyncRoute(async (req,res) => { const principal = await agent(req); res.json(openApi(await deps.getRegistry(), principal)); }));
  router.get("/operations/:requestId", asyncRoute(async (req,res) => {
    const principal = await agent(req); const requestId = uuid.parse(req.params.requestId);
    ok(res, { requestId, ...await deps.getExternalAgentOperation(principal, requestId) });
  }));
  // Operator-authorized read diagnosis only. No shipping mutations, credential
  // access, human-session bypass, recipient data or new key grants.
  router.get("/diagnostics/dhl-returns", asyncRoute(async (req,res) => {
    const principal = await agent(req);
    if (principal.id !== "c3de5af0-8240-48d7-8377-67b8b0625cc8" || !principal.scopes.includes("orders.read"))
      throw new TRPCError({ code: "FORBIDDEN" });
    await deps.authorizeExternalAgentOperation(principal, ["orders.read"]);
    const result = await deps.diagnoseDhlReturns();
    try { await deps.auditExternalAgentRequest(principal, "dhlReturns.accessCheck", "succeeded"); } catch { /* Read-only result remains usable. */ }
    ok(res, result);
  }));
  router.post("/call", asyncRoute(async (req,res) => {
    const principal = await agent(req); const call = callSchema.parse(req.body); const registry = await deps.getRegistry();
    // Map lookup has no prototype chain and grants no arbitrary string dispatch.
    const operation = registry.get(call.procedure);
    if (!operation) throw new TRPCError({ code: "NOT_FOUND" });
    const audit = async (status: "succeeded" | "rejected" | "unknown") => {
      try { await deps.auditExternalAgentRequest(principal, operation.procedure, status); } catch { /* Never turn committed business success into an automatic retry. */ }
    };
    if (!operation.scopes.every(scope => principal.scopes.includes(scope))
      || (operation.allowedAgentIds && !operation.allowedAgentIds.includes(principal.id))) {
      await audit("rejected"); throw new TRPCError({ code: "FORBIDDEN" });
    }
    if (operation.type === "mutation" && !call.requestId) throw new TRPCError({ code: "BAD_REQUEST" });
    // No-input JSON is absent/undefined for caller validation, null for stable
    // receipt hashing (JSON cannot encode undefined).
    try { await operation.validateInput(call.input); } catch (error) { await audit("rejected"); throw error; }
    if (operation.type === "query") {
      try { const fresh = await deps.authorizeExternalAgentOperation(principal, operation.scopes); const result = await deps.dispatch(operation, fresh, call.input, req, res); await audit("succeeded"); ok(res, result); }
      catch (error) { await audit("rejected"); throw error; }
      return;
    }
    const requestId = call.requestId!;
    const receipt = await deps.beginExternalAgentOperation(principal, { requestId, procedure: operation.procedure, input: call.input === undefined ? null : call.input }, operation.scopes);
    if (receipt.state === "succeeded") { ok(res, receipt.result); return; }
    if (receipt.state === "processing" || receipt.state === "unknown") {
      res.status(409).json({ ok: false, error: { code: "CONFLICT", message: "Ausgang offen oder unbekannt; Beleg prüfen, nicht automatisch wiederholen" }, operation: { requestId, state: receipt.state } });
      return;
    }
    if (receipt.state !== "new") throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
    try {
      const result = await deps.dispatch(operation, receipt.principal, call.input, req, res);
      await deps.finishExternalAgentOperation(receipt.principal, requestId, result === undefined ? null : result);
      ok(res, result);
    } catch (error) {
      // A business mutation and its generic receipt are separate transactions.
      // Even handler errors can happen after side effects: fail closed as unknown.
      try { await deps.failExternalAgentOperation(principal, requestId); } catch { /* Existing processing receipt already prevents a replay. */ }
      await audit("unknown");
      throw error;
    }
  }));
  router.use((_req, res) => sendError(res, "NOT_FOUND"));
  router.use(errorHandler);
  return router;
}

export const externalAgentRouter = createExternalAgentRouter();
export default externalAgentRouter;
