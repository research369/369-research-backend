import assert from "node:assert/strict";
import test, { before, after, beforeEach, mock } from "node:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { ENV } from "./env.js";
import { closeDb, getPool } from "./db.js";
import { router } from "./trpc.js";
import { productAdminRouter } from "./productAdminRouter.js";
import { faqQuestionKey, onlyMissingFaqs } from "./productEditorialFaq.js";

const socket = process.env.FAMILY_TEST_PG_SOCKET;
if (!socket?.startsWith("/tmp/369-product-family.") || !socket.endsWith("/socket")
  || process.env.DATABASE_URL || process.env.RAILWAY_DB_URL
  || process.env.DOTENV_CONFIG_PATH !== "/dev/null" || process.env.FAMILY_TEST_SANITIZED !== "1")
  throw Error("DEDICATED_LOCAL_SECRET_FREE_FIXTURE_REQUIRED");
const app = router({ productAdmin: productAdminRouter });
const manager = { id: 2, username: "local_product_manager", role: "product_manager", name: null, email: null };
const caller = (user: any = manager) => app.createCaller({ req: { headers: {} }, res: {}, user } as any).productAdmin;
let pool: NonNullable<Awaited<ReturnType<typeof getPool>>>;
let networkCalls = 0;
const tables = ["articles", "article_seo", "article_merchant", "article_translations", "article_faq", "article_use_cases", "stock_history", "product_audit_log"];
async function snapshot() {
  const out: Record<string, unknown> = {};
  for (const table of tables) out[table] = (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows;
  return out;
}
async function seed() {
  await pool.query("TRUNCATE articles,article_seo,article_merchant,article_translations,article_faq,article_use_cases,stock_history,product_audit_log RESTART IDENTITY CASCADE");
  await pool.query(`INSERT INTO articles(sku,name,shop_product_id,selling_price,stock,shop_visible,is_active,description,variants) VALUES
    ('LOCAL-5','Local (5 mg)','local',12.34,7,1,1,'{"operatorNotes":"untouched","draftMeta":{"priceStatus":"open"}}','[{"sku":"LOCAL-5","stock":7,"price":12.34}]'),
    ('LOCAL-10','Local (10 mg)','local',45.67,3,0,1,NULL,NULL),
    ('SENTINEL','Other product','other',99.99,15,1,1,NULL,NULL);
    INSERT INTO article_faq(article_id,lang,question,answer,sort_order,is_visible) VALUES
      (1,'de','Was ist Local?','Unveränderte bestehende Antwort.',3,1),
      (2,'de','Verborgene Frage?','Nicht wieder einblenden.',8,0),
      (3,'de','Andere Familie?','Unverändert.',1,1);
    INSERT INTO article_seo(article_id,slug,seo_title) VALUES(1,'local','Untouched title');
    INSERT INTO article_merchant(article_id,brand) VALUES(1,'Untouched brand');
    INSERT INTO stock_history(article_id,change_type,quantity_before,quantity_change,quantity_after,reason) VALUES(1,'wareneingang',0,7,7,'sentinel')`);
}
const input = { shopProductId: "local", articleId: 1 };
const newFaq = { lang: "de" as const, question: "Wofür ist Local bestimmt?", answer: "Ausschließlich für die Laborforschung." };
async function payload() {
  const s = await caller().getFaqSnapshot(input);
  return { ...input, requestKey: randomUUID(), expectedFaqHash: s.faqSnapshotHash, faqs: [newFaq] };
}
const conflict = (e: any) => e.code === "CONFLICT";
before(async () => {
  mock.method(globalThis, "fetch", async () => { networkCalls++; throw Error("NETWORK_FORBIDDEN"); });
  await closeDb();
  for (const key of Object.keys(ENV) as Array<keyof typeof ENV>) if (/key|password|secret/i.test(key)) (ENV as any)[key] = "";
  ENV.databaseUrl = `postgresql://family_local@localhost:55461/postgres?host=${encodeURIComponent(socket!)}`;
  const local = await getPool(); assert(local); pool = local;
  assert.equal((await pool.query("SELECT current_user")).rows[0].current_user, "family_local");
});
beforeEach(seed);
after(async () => { assert.equal(networkCalls, 0); await closeDb(); ENV.databaseUrl = ""; mock.restoreAll(); });

test("native read covers exact existing family incl hidden FAQs without mutating", async () => {
  const before = await snapshot(), s = await caller().getFaqSnapshot(input);
  assert.deepEqual(s.articleIds, [1,2]); assert.equal(s.faqs.length, 2);
  assert.equal(s.faqs[1].isVisible, 0); assert.match(s.faqSnapshotHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(await snapshot(), before);
});
test("append preserves all article/metadata/stock rows and existing FAQ answers", async () => {
  const before: any = await snapshot(), p = await payload();
  const result = await caller().appendFaqs({ ...p, faqs: [newFaq, { ...newFaq }, { lang: "de", question: "  WAS IST LOCAL? ", answer: "Must never overwrite." }] });
  assert.equal(result.appended, 1); assert.equal(result.skipped, 2);
  const after: any = await snapshot();
  for (const table of tables.filter(t => !["article_faq", "product_audit_log"].includes(t))) assert.deepEqual(after[table], before[table]);
  assert.deepEqual(after.article_faq.slice(0,3), before.article_faq);
  assert.equal(after.article_faq[3].article_id, 1); assert.equal(after.article_faq[3].sort_order, 9);
  assert.equal(after.product_audit_log.length, 1); assert.equal(after.product_audit_log[0].action, "APPEND_PRODUCT_FAQS");
});
test("identical concurrent UUID and replay append exactly once", async () => {
  const p = await payload(), results = await Promise.all([caller().appendFaqs(p), caller().appendFaqs(p), caller().appendFaqs(p)]);
  assert.deepEqual(results[0], results[1]); assert.deepEqual(results[0], results[2]);
  const state = await snapshot(); assert.deepEqual(await caller().appendFaqs(p), results[0]); assert.deepEqual(await snapshot(), state);
});
test("changed payload with used UUID rejects without writing", async () => {
  const p = await payload(); await caller().appendFaqs(p); const state = await snapshot();
  await assert.rejects(caller().appendFaqs({ ...p, faqs: [{...newFaq, answer: "Other answer"}] }), conflict);
  assert.deepEqual(await snapshot(), state);
});
test("stale snapshot rejects before append", async () => {
  const p = await payload(); await pool.query("UPDATE article_faq SET answer='Changed by operator' WHERE id=1"); const state = await snapshot();
  await assert.rejects(caller().appendFaqs(p), conflict); assert.deepEqual(await snapshot(), state);
});
test("unrelated or missing target article rejects", async () => {
  const p = await payload(), state = await snapshot();
  await assert.rejects(caller().getFaqSnapshot({...input,articleId:3}), (e:any)=>e.code==='NOT_FOUND');
  await assert.rejects(caller().appendFaqs({...p,articleId:999}), (e:any)=>e.code==='NOT_FOUND');
  assert.deepEqual(await snapshot(), state);
});
test("current access checks and strict content-only contract remain enforced", async () => {
  const p = await payload(), state = await snapshot();
  for (const user of [null,{...manager,role:'packing'},{...manager,role:'customer'}])
    await assert.rejects(caller(user).appendFaqs(p), (e:any)=>['UNAUTHORIZED','FORBIDDEN'].includes(e.code));
  for (const bad of [{...p,stock:999},{...p,shopVisible:1},{...p,faqs:[]},{...p,faqs:[{...newFaq,lang:'en'}]}])
    await assert.rejects(caller().appendFaqs(bad as any), (e:any)=>e.code==='BAD_REQUEST');
  assert.deepEqual(await snapshot(), state);
});
test("mandatory audit failure rolls native insert back", async () => {
  const p = await payload(), state = await snapshot();
  await pool.query("CREATE FUNCTION local_fail_faq_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'LOCAL_AUDIT_FAILURE'; END $$; CREATE TRIGGER local_faq_audit_failure BEFORE INSERT ON product_audit_log FOR EACH ROW EXECUTE FUNCTION local_fail_faq_audit()");
  try { await assert.rejects(caller().appendFaqs(p)); assert.deepEqual(await snapshot(), state); }
  finally { await pool.query("DROP TRIGGER local_faq_audit_failure ON product_audit_log; DROP FUNCTION local_fail_faq_audit()"); }
});
test("legacy active layout without updated_at is supported and existing hidden FAQ stays hidden", async () => {
  await pool.query("ALTER TABLE article_faq RENAME COLUMN is_visible TO active; ALTER TABLE article_faq DROP COLUMN updated_at");
  try {
    const p = await payload(), s = await caller().getFaqSnapshot(input); assert.equal(s.faqs[1].isVisible,0);
    const result = await caller().appendFaqs(p); assert.equal(result.appended,1);
    const rows = (await pool.query("SELECT active FROM article_faq ORDER BY id")).rows; assert.deepEqual(rows.map(r=>r.active),[1,0,1,1]);
  } finally {
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public"); await pool.query(readFileSync(`${socket}/../schema.sql`,"utf8"));
  }
});
test("both native visibility flags agree on newly inserted rows", async () => {
  await pool.query("ALTER TABLE article_faq ADD COLUMN active integer DEFAULT 1");
  try { await caller().appendFaqs(await payload()); const row=(await pool.query("SELECT is_visible,active FROM article_faq WHERE question=$1",[newFaq.question])).rows[0]; assert.deepEqual(row,{is_visible:1,active:1}); }
  finally { await pool.query("ALTER TABLE article_faq DROP COLUMN active"); }
});
test("question deduplication normalizes Unicode and whitespace, never overwrites", () => {
  assert.equal(faqQuestionKey('DE','  Was\tist Local? '),faqQuestionKey('de','Was ist Local?'));
  assert.deepEqual(onlyMissingFaqs([{lang:'de',question:'A?'}],[{lang:'de',question:'a?'},{lang:'de',question:'B?'},{lang:'de',question:'B?'}]),[{lang:'de',question:'B?'}]);
});
