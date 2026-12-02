import assert from "node:assert/strict";
import test, { mock, beforeEach } from "node:test";
import { PgDialect } from "drizzle-orm/pg-core";
import { offersFixture, syntheticExpectedOffers } from "../tests/storefrontOffers.fixture.js";

let rows: any[] = [], dbAvailable = true, writes = 0;
const reads: Array<{ keys: string[]; sql: string; params: unknown[] }> = [];
const forbid = () => { writes++; throw Error("UNEXPECTED_MUTATION"); };
const db: any = {
  select: (fields: any) => ({ from: () => ({ where: async (condition: any) => {
    const query = new PgDialect().sqlToQuery(condition), params = query.params;
    reads.push({ keys: Object.keys(fields), sql: query.sql, params });
    // Synthetic fake only evaluates this read query's family operands. No production DB exists.
    return rows.filter(r => params.includes(r.shopProductId)).map(r => Object.fromEntries(Object.keys(fields).map(key => [key, r[key]])));
  }, limit: forbid }) }),
  insert: forbid, update: forbid, delete: forbid, execute: forbid, transaction: forbid,
};
mock.module(new URL("./db.ts", import.meta.url).href, { namedExports: {
  getDb: async () => dbAvailable ? db : null, getPool: async () => { throw Error("POOL_FORBIDDEN"); }, closeDb: async () => {}, withReadOnlyDatabase: async () => { throw Error("SCOPE_NOT_REQUIRED"); },
} });
const { articleRouter } = await import("./articleRouter.js");
const { router } = await import("./trpc.js");
const caller: any = router({ article: articleRouter }).createCaller({ req: { headers: {} }, res: {}, user: null } as any);
const call = (input: any = { shopProductId: "pt-141" }) => caller.article.shopProductOffers(input);

beforeEach(() => { rows = offersFixture(); reads.length = 0; writes = 0; dbAvailable = true; });
test("new article.shopProductOffers is an additive public query, not mutation", () => {
  const procedure = (articleRouter as any)._def.procedures.shopProductOffers;
  assert.ok(procedure, "RED BEFORE: new candidate endpoint contract is absent; no deployed endpoint claimed");
  assert.equal(procedure._def.type, "query");
  assert.equal((articleRouter as any)._def.procedures.shopProducts._def.type, "query");
  assert.equal((articleRouter as any)._def.procedures.shopArticle._def.type, "query");
});
test("actual router caller reads every raw family row and BAC family without limit/activity/visibility/dedupe", async () => {
  const before = structuredClone(rows); assert.deepEqual(await call(), syntheticExpectedOffers);
  assert.deepEqual(rows, before); assert.equal(writes, 0); assert.equal(reads.length, 1);
  assert.deepEqual(reads[0].params, ["pt-141", "bac-wasser"]);
  assert.match(reads[0].sql, /shop_product_id/); assert.doesNotMatch(reads[0].sql, /limit|is_active|shop_visible|distinct/i);
  assert.deepEqual(reads[0].keys.sort(), ["id", "sku", "name", "shopProductId", "sellingPrice", "salePrice", "variants", "isActive", "shopVisible", "stock", "category", "categories", "mockupImageUrl", "labelImageUrl", "nasalSprayImageUrl"].sort());
});
test("actual caller fails closed for ambiguity in hidden/inactive original references", async () => {
  rows[0].variants[2].dosage = "5mg"; assert.equal(await call(), null); assert.equal(writes, 0);
});
test("actual caller preserves Stock0 without mutation", async () => {
  const result = await call(); assert.equal(result.variants[1].stock, 0); assert.ok(result.variants[1].formats.every((f: any) => !f.directlyAvailable)); assert.equal(writes, 0);
});
test("actual caller null when DB unavailable or family absent", async () => {
  dbAvailable = false; assert.equal(await call(), null); assert.equal(reads.length, 0);
  dbAvailable = true; assert.equal(await call({ shopProductId: "unknown" }), null); assert.equal(writes, 0);
});
test("actual caller input validation cannot request raw data or substitute identity", async () => {
  for (const input of [{}, { shopProductId: "" }, { shopProductId: 123 }, { shopProductId: "pt-141", sku: "OTHER" }]) await assert.rejects(() => call(input));
  assert.equal(reads.length, 0); assert.equal(writes, 0);
});
test("actual caller does not leak cost/notes/address or include unrelated families", async () => {
  Object.assign(rows[1], { purchasePrice: "SECRET", notes: "SECRET", address: "SECRET" });
  rows.push({ ...rows[1], id: 5900, sku: "UNRELATED-5MG", shopProductId: "unrelated" });
  assert.deepEqual(await call(), syntheticExpectedOffers); assert.equal(writes, 0);
});
