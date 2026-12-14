import { createHash } from "node:crypto";
import { z } from "zod";
import { asc, eq, sql } from "drizzle-orm";
import { articles } from "../drizzle/schema.js";
import {
  audit, canonicalJson, fail, inspectProductSchema, lock, readFamilyFaqs, replay,
  type ProductDraftDb, type ProductDb, type ProductSchema,
} from "./productFamily.js";

// Content-only, exact existing family. No product creation, publication, prices,
// stock, variants, translations or existing FAQ text can be changed here.
export const productFaqSnapshotInput = z.object({
  shopProductId: z.string().min(1).max(200),
  articleId: z.number().int().positive(),
}).strict();
export const appendProductFaqsInput = productFaqSnapshotInput.extend({
  requestKey: z.string().uuid(),
  expectedFaqHash: z.string().regex(/^[a-f0-9]{64}$/),
  faqs: z.array(z.object({
    lang: z.literal("de").default("de"),
    question: z.string().trim().min(3).max(300),
    answer: z.string().trim().min(3).max(3000),
  }).strict()).min(1).max(6),
}).strict();
export type AppendProductFaqsInput = z.infer<typeof appendProductFaqsInput>;

export function faqQuestionKey(lang: string, question: string): string {
  return `${lang.toLowerCase()}:${question.normalize("NFKC").replace(/\s+/g, " ").trim().toLocaleLowerCase("de")}`;
}
export function onlyMissingFaqs<T extends { lang: string; question: string }>(existing: T[], proposed: T[]): T[] {
  const seen = new Set(existing.map(f => faqQuestionKey(f.lang, f.question)));
  return proposed.filter(f => {
    const key = faqQuestionKey(f.lang, f.question);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
function requireFaqLayout(schema: ProductSchema) {
  const missing = schema.status.missingRequiredFields.filter(f => f.startsWith("article_faq."));
  if (!schema.status.tables.article_faq || missing.length)
    fail("Native Produkt-FAQs können mit diesem Schema nicht sicher ergänzt werden", "CONFLICT");
}
async function readSnapshot(db: ProductDb, input: z.infer<typeof productFaqSnapshotInput>, forUpdate = false) {
  const query = db.select({ id: articles.id, sku: articles.sku, shopProductId: articles.shopProductId })
    .from(articles).where(eq(articles.shopProductId, input.shopProductId)).orderBy(asc(articles.id));
  const rows = await (forUpdate ? query.for("update") : query);
  if (!rows.some(a => a.id === input.articleId)) fail("Artikel gehört nicht zur angegebenen Produktfamilie", "NOT_FOUND");
  const schema = await inspectProductSchema(db);
  requireFaqLayout(schema);
  const faqs = await readFamilyFaqs(db, schema, rows.map(a => a.id));
  const hash = createHash("sha256").update(canonicalJson({ rows, faqs })).digest("hex");
  return { schema, response: {
    shopProductId: input.shopProductId, articleId: input.articleId,
    articleIds: rows.map(a => a.id), faqs, faqSnapshotHash: hash,
  } };
}
export async function readProductFaqSnapshot(db: ProductDraftDb, input: z.infer<typeof productFaqSnapshotInput>) {
  return db.transaction(async tx => (await readSnapshot(tx, input)).response,
    { isolationLevel: "repeatable read", accessMode: "read only" });
}
export async function appendProductFaqs(db: ProductDraftDb, input: AppendProductFaqsInput, actor: string) {
  const action = "APPEND_PRODUCT_FAQS";
  return db.transaction(async tx => {
    await lock(tx, `editorial-faq:${input.shopProductId}`);
    const previous = await replay<{
      success: true; articleId: number; shopProductId: string; appended: number; skipped: number; faqSnapshotHash: string;
    }>(tx, input.requestKey, action, input);
    if (previous.response) return previous.response;
    const before = await readSnapshot(tx, input, true);
    if (before.response.faqSnapshotHash !== input.expectedFaqHash)
      fail("Produkt-FAQs wurden inzwischen verändert; zuerst neu lesen", "CONFLICT");
    const additions = onlyMissingFaqs<{lang: string; question: string; answer: string}>(before.response.faqs, input.faqs);
    if (additions.length) {
      const flags = (["is_visible", "active"] as const).filter(name => before.schema.columns.article_faq.has(name));
      if (!flags.length) fail("Native Produkt-FAQ-Sichtbarkeit nicht verfügbar", "CONFLICT");
      const columns = sql.join(flags.map(name => sql.identifier(name)), sql`, `);
      const sortStart = before.response.faqs.reduce((max, faq) => Math.max(max, faq.sortOrder ?? 0), 0);
      const values = additions.map((faq, index) => sql`(${input.articleId}, ${faq.lang}, ${faq.question}, ${faq.answer}, ${sortStart + index + 1}, ${sql.join(flags.map(() => sql`1`), sql`, `)})`);
      await tx.execute(sql`INSERT INTO article_faq (article_id, lang, question, answer, sort_order, ${columns}) VALUES ${sql.join(values, sql`, `)}`);
    }
    const after = (await readSnapshot(tx, input)).response;
    const response = { success: true as const, articleId: input.articleId, shopProductId: input.shopProductId,
      appended: additions.length, skipped: input.faqs.length - additions.length, faqSnapshotHash: after.faqSnapshotHash };
    await audit(tx, input.articleId, action, input.requestKey, previous.fingerprint, response, actor,
      { addedFaqs: additions }, before.response.faqs);
    return response;
  });
}
