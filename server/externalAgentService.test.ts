import assert from "node:assert/strict";
import test from "node:test";
import { ENV } from "./env.js";
import { canonicalExternalAgentJson, validateExternalAgentScopes, authenticateExternalAgent, ensureExternalAgentSchema } from "./externalAgentService.js";

if (process.env.EXTERNAL_AGENT_TEST_SANITIZED !== "1" || process.env.DATABASE_URL || process.env.RAILWAY_DB_URL || process.env.DOTENV_CONFIG_PATH !== "/dev/null") throw Error("SANITIZED_TEST_RUNNER_REQUIRED");
ENV.databaseUrl = "";
const bad = (error: any) => error.code === "BAD_REQUEST";

test("canonical JSON is order-independent without conflating arrays or types", () => {
  assert.equal(canonicalExternalAgentJson({ b: [1, null], a: { d: false, c: "1" } }), canonicalExternalAgentJson({ a: { c: "1", d: false }, b: [1, null] }));
  assert.notEqual(canonicalExternalAgentJson([1, 2]), canonicalExternalAgentJson([2, 1]));
  assert.notEqual(canonicalExternalAgentJson({ a: "1" }), canonicalExternalAgentJson({ a: 1 }));
});
test("reject non-JSON, nonfinite numbers, cycles, holes, prototypes and accessor ambiguity", () => {
  const cyclic: any = {}; cyclic.self = cyclic;
  const getter = Object.defineProperty({}, "secret", { enumerable: true, get() { throw Error("GETTER_MUST_NOT_RUN"); } });
  const symbol = { [Symbol("hidden")]: 1 };
  for (const value of [NaN, Infinity, -Infinity, undefined, BigInt(1), () => 1, new Date(), new Map(), cyclic, [1, , 2], getter, symbol, Object.create({ inherited: 1 }), JSON.parse('{"__proto__":1}'), { constructor: 1 }, { prototype: 1 }]) assert.throws(() => canonicalExternalAgentJson(value), bad);
});
test("canonical JSON rejects excessive size and nesting", () => {
  assert.throws(() => canonicalExternalAgentJson("a".repeat(1024 * 1024)), bad);
  let value: any = 1;
  for (let i = 0; i < 66; i++) value = { value };
  assert.throws(() => canonicalExternalAgentJson(value), bad);
});
test("scope core bounds are defensive; registry remains the router's responsibility", () => {
  assert.deepEqual(validateExternalAgentScopes(["business:write", "business:read"]), ["business:read", "business:write"]);
  for (const value of [[], ["a", "a"], ["*"], ["a b"], ["a".repeat(101)], Array.from({ length: 101 }, (_, i) => `scope${i}`), [null], "read"]) assert.throws(() => validateExternalAgentScopes(value as any), bad);
});
test("ordinary JWTs, empty tokens and malformed API keys fail without database access", async () => {
  for (const token of ["", "synthetic.jwt.token", "Bearer x", "369a_bad.notakey", "369a_" + "a".repeat(32) + "." + "b".repeat(42)]) await assert.rejects(authenticateExternalAgent(token), (error: any) => error.code === "UNAUTHORIZED");
});
test("missing configuration never enables agent schema or authentication", async () => {
  await assert.rejects(ensureExternalAgentSchema(), (error: any) => error.code === "SERVICE_UNAVAILABLE");
  const token = `369a_${"a".repeat(32)}.${Buffer.alloc(32, 1).toString("base64url")}`;
  await assert.rejects(authenticateExternalAgent(token), (error: any) => error.code === "SERVICE_UNAVAILABLE");
});
