import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { articles } from "../drizzle/schema.js";
import { getDb, getPool } from "./db.js";
import { registerLot } from "./articleLot.js";
import { QR_PUBLIC_BASE_URL } from "./qrCampaignService.js";
import { adminProcedure } from "./trpc.js";

const id = z.number().int().positive();
const selection = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("range"), prefix: z.string().min(1).max(190),
    first: z.number().int().min(1).max(9999), last: z.number().int().min(1).max(9999) }),
  z.object({ mode: z.literal("scan"), code: z.string().trim().min(1).max(500) }),
]);
const assignment = z.object({ articleId: id, batchId: id, selection });

async function processLabels(input: z.infer<typeof assignment>, actor?: string) {
  const pool = await getPool();
  if (!pool) throw new Error("Database not available");
  const source = input.selection;
  let identifiers: string[];
  let byUrl = false;
  if (source.mode === "range") {
    if (source.last < source.first) throw new Error("Die Endnummer liegt vor der Startnummer.");
    identifiers = Array.from({ length: source.last - source.first + 1 }, (_, index) =>
      source.prefix + "-" + String(index + source.first).padStart(4, "0"));
  } else if (source.code.startsWith(QR_PUBLIC_BASE_URL + "/i/")) {
    const token = source.code.slice((QR_PUBLIC_BASE_URL + "/i/").length);
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(token)) throw new Error("Ungültige Etiketten-URL.");
    identifiers = [token];
    byUrl = true;
  } else {
    identifiers = [source.code];
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const batch = await client.query(
      "SELECT b.id FROM batches b JOIN articles a ON a.id=b.article_id WHERE b.id=$1 AND a.id=$2 AND b.is_active=1 AND a.is_active=1 FOR SHARE",
      [input.batchId, input.articleId]);
    if (!batch.rowCount) throw new Error("Charge und aktive Artikelvariante passen nicht zusammen.");
    const column = byUrl ? "token" : "serial_code";
    const records = await client.query(
      `SELECT token, ${column} AS identifier, batch_id, is_active FROM product_qr_tokens
        WHERE article_id=$1 AND ${column}=ANY($2::varchar[]) ORDER BY token FOR UPDATE`, [input.articleId, identifiers]);
    const found = new Map(records.rows.map(row => [row.identifier, row]));
    const free: string[] = [];
    for (const identifier of identifiers) {
      const row = found.get(identifier);
      if (!row?.is_active) throw new Error(`Kein aktives Etikett für diese Variante: ${identifier}`);
      if (row.batch_id == null) free.push(row.token);
      else if (row.batch_id !== input.batchId) throw new Error(`Etikett bereits einer anderen Charge zugeordnet: ${identifier}`);
    }
    if (actor && free.length) {
      await client.query("UPDATE product_qr_tokens SET batch_id=$1, updated_at=now(), updated_by=$2 WHERE token=ANY($3::varchar[])", [input.batchId, actor, free]);
    }
    await client.query("COMMIT");
    return { total: identifiers.length, newCount: free.length, existingCount: identifiers.length - free.length };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

export const qrLotProcedures = {
  createLot: adminProcedure.input(z.object({ articleId: id, lot: z.string().trim().max(100).default(""), registrationId: z.string().uuid().optional(),
    supplier: z.string().trim().min(1).max(200) })).mutation(async ({ input }) => {
    const db = await getDb();
    if (!db) throw new Error("Database not available");
    return db.transaction(async tx => {
      const [article] = await tx.select({ name: articles.name }).from(articles)
        .where(and(eq(articles.id, input.articleId), eq(articles.isActive, 1))).for("share");
      if (!article) throw new Error("Artikel inaktiv oder nicht gefunden.");
      if (!input.lot && !input.registrationId) throw new Error("Bitte die Chargenerfassung erneut öffnen.");
      const { batch, created } = await registerLot(tx, { articleId: input.articleId, articleName: article.name,
        supplier: input.supplier, reference: input.lot, registrationId: input.registrationId });
      return { id: batch.id, created, code: batch.batchNumber };
    });
  }),
  printSeries: adminProcedure.input(z.object({ articleId: id })).query(async ({ input }) => {
    const pool = await getPool();
    if (!pool) throw new Error("Database not available");
    const result = await pool.query(`SELECT DISTINCT left(serial_code, -5) AS prefix FROM product_qr_tokens
      WHERE article_id=$1 AND is_active AND serial_code ~ '^.+-[0-9]{4}$' ORDER BY prefix`, [input.articleId]);
    return result.rows.map(row => String(row.prefix));
  }),
  previewLabelAssignment: adminProcedure.input(assignment).query(({ input }) => processLabels(input)),
  assignLabels: adminProcedure.input(assignment).mutation(({ input, ctx }) => processLabels(input, ctx.user.username || "admin")),
};
