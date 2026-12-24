import assert from "node:assert/strict";
import test, { after, beforeEach, mock } from "node:test";
import { Socket } from "node:net";
import { getTableName, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { zodToJsonSchema } from "zod-to-json-schema";

// Synthetic only: replace the DB module before loading the real router, and
// fail closed on any attempted socket/HTTP access (including during imports).
let networkAttempts = 0;
mock.method(Socket.prototype, "connect", function () {
  networkAttempts++;
  throw new Error("NETWORK_FORBIDDEN_IN_ARTICLE_TARGET_TEST");
});
mock.method(globalThis, "fetch", async () => {
  networkAttempts++;
  throw new Error("HTTP_FORBIDDEN_IN_ARTICLE_TARGET_TEST");
});

const dialect = new PgDialect();
type Row = Record<string, any>;
const tables = new Map<string, Row[]>();
const reads: Array<{ table: string; sql: string; params: unknown[]; limit?: number }> = [];
const writes: Array<{ table: string; kind: string; value: Row }> = [];
let dbCalls = 0;
const family = "tirzepatide";
const procedures = ["preview", "updateBasicInfo", "updateSeo", "updateMerchant"] as const;
const fields: Record<string, string> = { id: "id", shop_product_id: "shopProductId", article_id: "articleId", lang: "lang" };

function predicate(condition: SQL) {
  const query = dialect.sqlToQuery(condition);
  const terms = [...query.sql.matchAll(/"([^"]+)"\."([^"]+)" = \$(\d+)/g)];
  assert.ok(terms.length > 0, `Unexpected predicate: ${query.sql}`);
  assert.equal(query.sql.replace(/"[^"]+"\."[^"]+" = \$\d+/g, "").replace(/\band\b|[()\s]/g, ""), "");
  return {
    query,
    matches: (row: Row) => terms.every(term => {
      assert.ok(fields[term[2]], `Unexpected selector column: ${term[2]}`);
      return row[fields[term[2]]] === query.params[Number(term[3]) - 1];
    }),
  };
}
const rows = (table: string) => {
  assert.ok(tables.has(table), `Forbidden table: ${table}`);
  return tables.get(table)!;
};
const db: any = {
  select: () => ({ from: (table: any) => ({ where: (condition: SQL) => {
    const name = getTableName(table), { query, matches } = predicate(condition);
    const execute = (limit?: number) => {
      reads.push({ table: name, sql: query.sql, params: query.params, limit });
      const selected = rows(name).filter(matches);
      return structuredClone(limit === undefined ? selected : selected.slice(0, limit));
    };
    return { limit: async (limit: number) => execute(limit), then: (resolve: any, reject: any) => Promise.resolve().then(() => execute()).then(resolve, reject) };
  } }) }),
  update: (table: any) => ({ set: (value: Row) => ({ where: async (condition: SQL) => {
    const name = getTableName(table), { matches } = predicate(condition);
    writes.push({ table: name, kind: "update", value: structuredClone(value) });
    rows(name).filter(matches).forEach(row => Object.assign(row, structuredClone(value)));
  } }) }),
  insert: (table: any) => ({ values: async (value: Row) => {
    const name = getTableName(table);
    writes.push({ table: name, kind: "insert", value: structuredClone(value) });
    rows(name).push({ id: 1000 + rows(name).length, ...structuredClone(value) });
  } }),
};
mock.module(new URL("./db.ts", import.meta.url).href, { namedExports: {
  getDb: async () => { dbCalls++; return db; }, getPool: async () => null,
  closeDb: async () => {}, withReadOnlyDatabase: async (work: () => unknown) => work(),
} });
mock.module(new URL("./env.ts", import.meta.url).href, { namedExports: { ENV: { databaseUrl: "", jwtSecret: "synthetic-only" } } });
mock.module(new URL("./adminChangeLogService.ts", import.meta.url).href, { namedExports: { recordAdminMutation: async () => {} } });
const { productAdminRouter } = await import("./productAdminRouter.js");
const caller = (role: string | null = "product_manager"): any => productAdminRouter.createCaller({
  req: { headers: {} }, res: {},
  user: role ? { id: 1, username: "synthetic-manager", name: null, email: "synthetic@example.invalid", role } : null,
} as any);
const snapshot = () => structuredClone([...tables]);
function seed() {
  tables.clear(); reads.length = 0; writes.length = 0; dbCalls = 0;
  // Deliberately put sibling 137 before target 51: no accidental reliance on
  // sorted IDs, visibility, price, or which sibling a family lookup returns.
  tables.set("articles", [137, 51, 999].map(id => ({
    id, shopProductId: id === 999 ? "other-family" : family,
    name: `Original ${id}`, description: `Description ${id}`, shortDescription: `Short ${id}`,
    sku: `SYNTHETIC-${id}`, sellingPrice: "99.00", salePrice: "89.00", saleActive: 1,
    stock: id, shopVisible: id === 51 ? 1 : 0,
    variants: [{ sku: `SYNTHETIC-${id}`, price: 99, stock: id }],
  })));
  tables.set("article_seo", [137, 51, 999].map(id => ({ id: id + 100, articleId: id, seoTitle: `SEO ${id}`, slug: `slug-${id}` })));
  tables.set("article_merchant", [137, 51, 999].map(id => ({ id: id + 200, articleId: id, merchantTitle: `Merchant ${id}`, brand: "369 Research" })));
  tables.set("article_translations", [137, 51, 999].map(id => ({ id: id + 300, articleId: id, locale: "en", name: `Translation ${id}` })));
  tables.set("product_audit_log", []);
}
const payload = (procedure: typeof procedures[number]) => procedure === "updateBasicInfo" ? { shortDescription: "Exact content" }
  : procedure === "updateSeo" ? { seoTitle: "Exact SEO" }
  : procedure === "updateMerchant" ? { merchantTitle: "Exact Merchant" } : {};
const contentTable = (procedure: typeof procedures[number]) => procedure === "updateBasicInfo" ? "articles"
  : procedure === "updateSeo" ? "article_seo" : "article_merchant";
function assertSelection(id?: number, shopProductId = family) {
  const first = reads[0];
  assert.equal(first.table, "articles");
  assert.equal(first.limit, 1);
  assert.equal(first.sql, id === undefined ? '"articles"."shop_product_id" = $1'
    : '("articles"."shop_product_id" = $1 and "articles"."id" = $2)');
  assert.deepEqual(first.params, id === undefined ? [shopProductId] : [shopProductId, id]);
}
function assertOnlyTargetChanged(before: ReturnType<typeof snapshot>, table: string, id: number) {
  for (const [name, original] of before) {
    if (name === "product_audit_log") continue;
    const current = rows(name);
    for (const row of original) {
      const key = name === "articles" ? row.id : row.articleId;
      if (name !== table || key !== id) assert.deepEqual(current.find(value => value.id === row.id), row);
    }
  }
  const audit = rows("product_audit_log");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].articleId, id);
  assert.equal(audit[0].changedBy, "synthetic@example.invalid");
}
beforeEach(seed);
after(() => { assert.equal(networkAttempts, 0); mock.restoreAll(); });

for (const procedure of procedures) {
  for (const id of [51, 137]) {
    test(`${procedure}: exact article ${id}, independent of first sibling`, async () => {
      const before = snapshot();
      const result = await caller()[procedure]({ shopProductId: family, articleId: id, ...payload(procedure) });
      assertSelection(id);
      if (procedure === "preview") {
        assert.equal(result.article.id, id);
        assert.equal(result.seo.articleId, id);
        assert.equal(result.merchant.articleId, id);
        assert.deepEqual(result.translations.map((row: Row) => row.articleId), [id]);
        assert.deepEqual(snapshot(), before); assert.deepEqual(writes, []);
      } else {
        assert.deepEqual(result, { success: true, articleId: id });
        const value = rows(contentTable(procedure)).find(row => (procedure === "updateBasicInfo" ? row.id : row.articleId) === id)!;
        for (const [key, expected] of Object.entries(payload(procedure))) assert.equal(value[key], expected);
        assertOnlyTargetChanged(before, contentTable(procedure), id);
        assert.equal(writes.length, 2);
        assert.deepEqual(Object.keys(writes[0].value).sort(), [...Object.keys(payload(procedure)), ...(procedure === "updateBasicInfo" ? [] : ["articleId"])].sort());
        if (procedure === "updateBasicInfo") {
          const old = before.find(([table]) => table === "articles")![1].find(row => row.id === id)!;
          const { shortDescription: _old, ...protectedBefore } = old;
          const { shortDescription: _new, ...protectedAfter } = value;
          assert.deepEqual(protectedAfter, protectedBefore);
        }
      }
    });
  }
  for (const id of [999, 404]) {
    test(`${procedure}: wrong-family or missing article ${id} rejects before any write/audit`, async () => {
      const before = snapshot();
      await assert.rejects(caller()[procedure]({ shopProductId: family, articleId: id, ...payload(procedure) }), /Produkt 'tirzepatide' nicht gefunden/);
      assertSelection(id);
      assert.equal(reads.length, 1); assert.deepEqual(writes, []); assert.deepEqual(snapshot(), before);
    });
  }
  test(`${procedure}: matching ID cannot bypass a different requested family`, async () => {
    const before = snapshot();
    await assert.rejects(caller()[procedure]({ shopProductId: "other-family", articleId: 51, ...payload(procedure) }), /nicht gefunden/);
    assertSelection(51, "other-family");
    assert.equal(reads.length, 1); assert.deepEqual(writes, []); assert.deepEqual(snapshot(), before);
  });
  test(`${procedure}: omitted articleId preserves legacy first-row result and defaults`, async () => {
    const before = snapshot();
    const result = await caller()[procedure]({ shopProductId: family, ...payload(procedure) });
    assertSelection();
    if (procedure === "preview") {
      assert.equal(result.article.id, 137); assert.equal(result.seo.articleId, 137);
      assert.equal(result.merchant.articleId, 137); assert.equal(result.translations[0].articleId, 137);
      assert.deepEqual(snapshot(), before); assert.deepEqual(writes, []);
    } else {
      assert.deepEqual(result, { success: true, articleId: 137 });
      assertOnlyTargetChanged(before, contentTable(procedure), 137);
    }
  });
  test(`${procedure}: invalid articleId rejects before DB lookup`, async () => {
    const before = snapshot();
    for (const articleId of [0, -1, 51.5, "51", null, NaN, Infinity]) {
      await assert.rejects(caller()[procedure]({ shopProductId: family, articleId, ...payload(procedure) }), (error: any) => error.code === "BAD_REQUEST");
    }
    assert.equal(dbCalls, 0); assert.deepEqual(reads, []); assert.deepEqual(writes, []); assert.deepEqual(snapshot(), before);
  });
  test(`${procedure}: existing authorization remains admin/product_manager only`, async () => {
    const before = snapshot();
    for (const role of [null, "packing", "user", "product_manager_extra"]) {
      await assert.rejects(caller(role)[procedure]({ shopProductId: family, articleId: 51, ...payload(procedure) }),
        (error: any) => error.code === (role === null ? "UNAUTHORIZED" : "FORBIDDEN"));
    }
    assert.equal(dbCalls, 0); assert.deepEqual(snapshot(), before);
    await caller("admin")[procedure]({ shopProductId: family, articleId: 51, ...payload(procedure) });
    assertSelection(51);
  });
  test(`${procedure}: input schema exposes optional integer articleId for existing agent registry`, () => {
    const parser = (productAdminRouter._def.procedures[procedure] as any)._def.inputs[0];
    const schema = zodToJsonSchema(parser, { target: "openApi3", $refStrategy: "none" }) as any;
    assert.equal(schema.properties.articleId.type, "integer");
    assert.equal(schema.properties.articleId.minimum, 0); assert.equal(schema.properties.articleId.exclusiveMinimum, true);
    assert.ok(!schema.required.includes("articleId")); assert.ok(schema.required.includes("shopProductId"));
  });
}
for (const procedure of ["updateSeo", "updateMerchant"] as const) {
  test(`${procedure}: missing target content inserts for exact article only`, async () => {
    const table = contentTable(procedure);
    tables.set(table, rows(table).filter(row => row.articleId !== 51));
    const before = snapshot();
    const result = await caller()[procedure]({ shopProductId: family, articleId: 51, ...payload(procedure) });
    assert.deepEqual(result, { success: true, articleId: 51 }); assertSelection(51);
    assertOnlyTargetChanged(before, table, 51);
    assert.equal(writes[0].kind, "insert"); assert.equal(writes[0].value.articleId, 51);
    assert.equal(rows(table).filter(row => row.articleId === 51).length, 1);
    if (procedure === "updateSeo") assert.equal(writes[0].value.slug, family);
  });
}
test("updateBasicInfo: articleId is a selector, not a patch; exact empty update remains a no-op", async () => {
  const before = snapshot();
  assert.deepEqual(await caller().updateBasicInfo({ shopProductId: family, articleId: 51 }), { success: true, message: "Keine Änderungen" });
  assertSelection(51); assert.deepEqual(writes, []); assert.deepEqual(snapshot(), before);
  await assert.rejects(caller().updateBasicInfo({ shopProductId: family, articleId: 999 }), /nicht gefunden/);
  assert.deepEqual(writes, []); assert.deepEqual(snapshot(), before);
});

function seedTranslations() {
  tables.set("article_translations", [137, 51, 999].flatMap(articleId =>
    ["de", "en", "fr"].map((lang, index) => ({
      id: articleId * 10 + index, articleId, lang,
      name: `Original ${articleId} ${lang}`, shortDescription: `Short ${lang}`,
      description: { summary: `Original ${lang}` }, seoTitle: `Preserved SEO ${lang}`,
      seoDescription: `Preserved meta ${lang}`, imageAlt: `Preserved alt ${lang}`,
    }))));
}
for (const articleId of [51, 137]) {
  for (const lang of ["de", "en", "fr"]) {
    test(`updateTranslation: exact article ${articleId} and locale ${lang}, never first translation`, async () => {
      seedTranslations();
      const before = snapshot();
      const result = await caller().updateTranslation({ shopProductId: family, articleId, lang, description: "Exact translated description" });
      assert.deepEqual(result, { success: true, articleId }); assertSelection(articleId);
      assert.equal(reads[1].sql, '("article_translations"."article_id" = $1 and "article_translations"."lang" = $2)');
      assert.deepEqual(reads[1].params, [articleId, lang]);
      for (const [table, original] of before) {
        if (table === "product_audit_log") continue;
        for (const row of original) {
          const actual = rows(table).find(value => value.id === row.id)!;
          if (table === "article_translations" && row.articleId === articleId && row.lang === lang) {
            assert.deepEqual(actual, { ...row, description: "Exact translated description" });
          } else assert.deepEqual(actual, row);
        }
      }
      assert.equal(writes.length, 2);
      assert.deepEqual(Object.keys(writes[0].value).sort(), ["articleId", "description", "lang"]);
      const audit = rows("product_audit_log");
      assert.equal(audit.length, 1); assert.equal(audit[0].articleId, articleId);
      assert.equal(audit[0].action, "UPDATE_TRANSLATION"); assert.equal(audit[0].fieldName, `lang:${lang}`);
    });
  }
}
test("updateTranslation: missing locale inserts without changing any existing locale", async () => {
  seedTranslations(); const before = snapshot();
  await caller().updateTranslation({ shopProductId: family, articleId: 51, lang: "pl", description: "Polish description" });
  for (const [table, original] of before) {
    if (table === "product_audit_log") continue;
    for (const row of original) assert.deepEqual(rows(table).find(value => value.id === row.id), row);
  }
  assert.equal(rows("article_translations").length, 10);
  assert.equal(writes[0].kind, "insert");
  assert.deepEqual(writes[0].value, { articleId: 51, lang: "pl", description: "Polish description" });
});
test("updateTranslation: wrong family or missing article rejects before write", async () => {
  seedTranslations(); const before = snapshot();
  for (const articleId of [999, 404]) {
    await assert.rejects(caller().updateTranslation({ shopProductId: family, articleId, lang: "en", description: "Denied" }), /nicht gefunden/);
  }
  assert.deepEqual(snapshot(), before); assert.deepEqual(writes, []);
});
test("updateTranslation: omitted article ID keeps legacy family selection but respects language", async () => {
  seedTranslations();
  await caller().updateTranslation({ shopProductId: family, lang: "fr", shortDescription: "French short" });
  assertSelection();
  assert.equal(rows("article_translations").find(row => row.articleId === 137 && row.lang === "fr")!.shortDescription, "French short");
  assert.equal(rows("article_translations").find(row => row.articleId === 137 && row.lang === "de")!.shortDescription, "Short de");
});
test("updateTranslation: invalid exact ID rejected before DB", async () => {
  for (const articleId of [0, -1, 51.5, "51", null, NaN, Infinity]) {
    await assert.rejects(caller().updateTranslation({ shopProductId: family, articleId, lang: "de", description: "Denied" }), (error: any) => error.code === "BAD_REQUEST");
  }
  assert.equal(dbCalls, 0); assert.deepEqual(writes, []);
});
test("updateTranslation: authorization unchanged", async () => {
  for (const role of [null, "packing", "user"]) {
    await assert.rejects(caller(role).updateTranslation({ shopProductId: family, articleId: 51, lang: "de", description: "Denied" }),
      (error: any) => error.code === (role === null ? "UNAUTHORIZED" : "FORBIDDEN"));
  }
  assert.equal(dbCalls, 0); assert.deepEqual(writes, []);
});

function seedMerchantMetadata() {
  rows("article_merchant").forEach(row => Object.assign(row, {
    merchantDescription: `Description ${row.articleId}`, availability: "out_of_stock", condition: "new",
    imageLink: `https://example.invalid/${row.articleId}.png`, gtin: "1234567890123", mpn: `MPN-${row.articleId}`,
    productType: `Original type ${row.articleId}`, googleProductCategory: "123",
  }));
}
const merchantMetadata = { productType: "Research > Materials", googleProductCategory: "491" };
for (const articleId of [51, 137]) {
  test(`updateMerchant: optional metadata updates exact article ${articleId} without unrelated changes`, async () => {
    seedMerchantMetadata();
    const before = snapshot(), original = structuredClone(rows("article_merchant").find(row => row.articleId === articleId)!);
    const result = await caller().updateMerchant({ shopProductId: family, articleId, ...merchantMetadata });
    assert.deepEqual(result, { success: true, articleId }); assertSelection(articleId);
    assert.deepEqual(rows("article_merchant").find(row => row.articleId === articleId), { ...original, ...merchantMetadata });
    assertOnlyTargetChanged(before, "article_merchant", articleId);
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[0], { table: "article_merchant", kind: "update", value: { articleId, ...merchantMetadata } });
    assert.equal(rows("product_audit_log")[0].action, "UPDATE_MERCHANT");
    assert.deepEqual(JSON.parse(rows("product_audit_log")[0].newValue), { articleId, ...merchantMetadata });
  });
}
for (const patch of [{ merchantTitle: "Title only" }, { productType: "New type only" }, { googleProductCategory: "456" }]) {
  test(`updateMerchant: omitted optional fields are preserved with ${Object.keys(patch)[0]} only`, async () => {
    seedMerchantMetadata();
    const before = snapshot(), original = structuredClone(rows("article_merchant").find(row => row.articleId === 51)!);
    await caller().updateMerchant({ shopProductId: family, articleId: 51, ...patch });
    assertSelection(51);
    assert.deepEqual(rows("article_merchant").find(row => row.articleId === 51), { ...original, ...patch });
    assertOnlyTargetChanged(before, "article_merchant", 51);
    assert.deepEqual(writes[0].value, { articleId: 51, ...patch });
  });
}
test("updateMerchant: new metadata inserts only for the exact missing merchant row", async () => {
  seedMerchantMetadata();
  tables.set("article_merchant", rows("article_merchant").filter(row => row.articleId !== 51));
  const before = snapshot();
  await caller().updateMerchant({ shopProductId: family, articleId: 51, ...merchantMetadata });
  assertSelection(51); assertOnlyTargetChanged(before, "article_merchant", 51);
  assert.deepEqual(writes[0], { table: "article_merchant", kind: "insert", value: { articleId: 51, ...merchantMetadata } });
  assert.equal(rows("article_merchant").filter(row => row.articleId === 51).length, 1);
});
test("updateMerchant: new metadata cannot bypass article/family isolation", async () => {
  seedMerchantMetadata(); const before = snapshot();
  for (const target of [{ shopProductId: family, articleId: 999 }, { shopProductId: family, articleId: 404 },
    { shopProductId: "other-family", articleId: 51 }]) {
    await assert.rejects(caller().updateMerchant({ ...target, ...merchantMetadata }), /nicht gefunden/);
  }
  assert.equal(reads.length, 3); assert.deepEqual(writes, []); assert.deepEqual(snapshot(), before);
});
test("updateMerchant: productType length and category digit boundaries are accepted by actual route", async () => {
  seedMerchantMetadata(); const before = snapshot();
  for (const googleProductCategory of ["1", "0123456789"]) {
    const patch = { productType: "x".repeat(200), googleProductCategory };
    const original = structuredClone(rows("article_merchant").find(row => row.articleId === 51)!);
    assert.deepEqual(await caller().updateMerchant({ shopProductId: family, articleId: 51, ...patch }), { success: true, articleId: 51 });
    assert.deepEqual(rows("article_merchant").find(row => row.articleId === 51), { ...original, ...patch });
  }
  for (const [table, original] of before) {
    if (table === "product_audit_log") continue;
    for (const row of original) if (table !== "article_merchant" || row.articleId !== 51)
      assert.deepEqual(rows(table).find(value => value.id === row.id), row);
  }
});
test("updateMerchant: invalid optional metadata rejects before DB access", async () => {
  const before = snapshot();
  const invalid = [
    ...["", "12345678901", "abc", "12a", "-1", "1.5", " 123", "123 ", "123\n", "１２３", 491, null]
      .map(googleProductCategory => ({ googleProductCategory })),
    ...["x".repeat(201), 123, null].map(productType => ({ productType })),
  ];
  for (const patch of invalid) await assert.rejects(caller().updateMerchant({ shopProductId: family, articleId: 51, ...patch }),
    (error: any) => error.code === "BAD_REQUEST");
  assert.equal(dbCalls, 0); assert.deepEqual(reads, []); assert.deepEqual(writes, []); assert.deepEqual(snapshot(), before);
});
test("updateMerchant: agent input schema exposes both optional merchant metadata fields", () => {
  const parser = (productAdminRouter._def.procedures.updateMerchant as any)._def.inputs[0];
  const schema = zodToJsonSchema(parser, { target: "openApi3", $refStrategy: "none" }) as any;
  assert.equal(schema.properties.productType.type, "string"); assert.equal(schema.properties.productType.maxLength, 200);
  assert.equal(schema.properties.googleProductCategory.type, "string");
  assert.equal(schema.properties.googleProductCategory.pattern, "^[0-9]{1,10}$");
  assert.ok(!schema.required.includes("productType")); assert.ok(!schema.required.includes("googleProductCategory"));
});
