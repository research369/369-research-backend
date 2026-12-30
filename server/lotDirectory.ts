import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { getPool } from "./db.js";
import { ensureLotCoaSchema } from "./lotCoaSchema.js";
import { adminProcedure } from "./trpc.js";
import { scannedProductToken, resolveProductQr } from "./productQrScan.js";

async function database() {
  const pool = await getPool();
  if (!pool) throw new Error("Datenbank nicht verfügbar.");
  return pool;
}

let coaSchemaReady: Promise<void> | undefined;
async function coaDatabase() {
  const pool = await database();
  coaSchemaReady ??= ensureLotCoaSchema(pool).catch(error => {
    coaSchemaReady = undefined;
    throw error;
  });
  await coaSchemaReady;
  return pool;
}

export const lotDirectoryProcedures = {
  agentBatchMeasurement: adminProcedure.input(z.object({ articleId: z.number().int().positive(), batchId: z.number().int().positive() }).strict()).query(async ({ input }) => {
    const pool = await database();
    const result = await pool.query(`SELECT b.id AS "batchId", b.article_id AS "articleId", b.batch_number AS "batchCode",
      b.supplier_name AS supplier, m.mean_mg::text AS "meanMg" FROM batches b
      LEFT JOIN product_qr_batch_measurements m ON m.batch_id=b.id WHERE b.id=$1 AND b.article_id=$2`, [input.batchId, input.articleId]);
    if (!result.rowCount) throw new TRPCError({ code: "NOT_FOUND", message: "Artikel und Charge stimmen nicht überein." });
    return result.rows[0];
  }),
  agentSaveBatchMeasurement: adminProcedure.input(z.object({ articleId: z.number().int().positive(), batchId: z.number().int().positive(),
    expectedMeanMg: z.number().positive().nullable(), meanMg: z.number().finite().positive().max(99999999) }).strict()).mutation(async ({ input }) => {
    const pool = await database();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const batch = await client.query('SELECT id FROM batches WHERE id=$1 AND article_id=$2 FOR UPDATE', [input.batchId, input.articleId]);
      if (!batch.rowCount) throw new TRPCError({ code: 'NOT_FOUND', message: 'Artikel und Charge stimmen nicht überein.' });
      const current = await client.query('SELECT mean_mg::text AS value FROM product_qr_batch_measurements WHERE batch_id=$1 FOR UPDATE', [input.batchId]);
      const before = current.rowCount ? Number(current.rows[0].value) : null;
      if (before !== input.expectedMeanMg) throw new TRPCError({ code: 'CONFLICT', message: 'Chargenwert wurde zwischenzeitlich geändert.' });
      const result = await client.query(`INSERT INTO product_qr_batch_measurements(batch_id,mean_mg) VALUES($1,$2)
        ON CONFLICT(batch_id) DO UPDATE SET mean_mg=excluded.mean_mg, updated_at=NOW()
        WHERE product_qr_batch_measurements.mean_mg IS NOT DISTINCT FROM $3::numeric
        RETURNING mean_mg::text AS value`, [input.batchId, input.meanMg, input.expectedMeanMg]);
      if (!result.rowCount) throw new TRPCError({ code: 'CONFLICT', message: 'Chargenwert wurde zwischenzeitlich geändert.' });
      await client.query('COMMIT');
      return { articleId: input.articleId, batchId: input.batchId, previousMeanMg: before, meanMg: result.rows[0].value };
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }),
  batchMeasurement: adminProcedure.input(z.object({ batchId: z.number().int().positive() })).query(async ({ input }) => {
    const pool = await database();
    const result = await pool.query('SELECT mean_mg::text AS value FROM product_qr_batch_measurements WHERE batch_id=$1', [input.batchId]);
    return { value: result.rows[0]?.value ?? null };
  }),
  saveBatchMeasurement: adminProcedure.input(z.object({
    batchId: z.number().int().positive(),
    meanMg: z.number().finite().positive().max(99999999).nullable(),
  })).mutation(async ({ input }) => {
    const pool = await database();
    if (input.meanMg === null) {
      await pool.query('DELETE FROM product_qr_batch_measurements WHERE batch_id=$1', [input.batchId]);
    } else {
      const result = await pool.query(`INSERT INTO product_qr_batch_measurements(batch_id,mean_mg)
        SELECT id,$2 FROM batches WHERE id=$1 ON CONFLICT(batch_id) DO UPDATE SET mean_mg=excluded.mean_mg, updated_at=NOW()`, [input.batchId, input.meanMg]);
      if (!result.rowCount) throw new Error('Charge nicht gefunden.');
    }
    return { success: true };
  }),
  supplierLotCoas: adminProcedure.query(async () => {
    const pool = await coaDatabase();
    const result = await pool.query(`
      SELECT supplier, supplier_lot AS "supplierLot", variant, supplier_order AS "supplierOrder",
             drive_file_id AS "fileId", title
      FROM wawi_supplier_lot_coas
      ORDER BY supplier, variant, supplier_lot, title, drive_file_id`);
    return result.rows;
  }),
  batchCoas: adminProcedure
    .input(z.object({ batchId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const pool = await coaDatabase();
      const result = await pool.query<{ fileId: string; title: string }>(
        `SELECT DISTINCT ON ("fileId") "fileId", title FROM (
           SELECT drive_file_id AS "fileId", title, 0 AS priority FROM wawi_batch_coa_links WHERE batch_id=$1
           UNION ALL
           SELECT c.drive_file_id, c.title, 1 FROM batches b
           JOIN product_lot_origins o ON o.batch_id=b.id
           JOIN wawi_supplier_lot_coas c ON c.article_id=b.article_id
             AND lower(btrim(c.supplier))=lower(btrim(b.supplier_name))
             AND upper(btrim(c.supplier_lot))=upper(btrim(o.supplier_lot))
           WHERE b.id=$1
         ) docs ORDER BY "fileId", priority`,
        [input.batchId],
      );
      return result.rows;
    }),
  addBatchCoa: adminProcedure
    .input(z.object({
      batchId: z.number().int().positive(),
      fileId: z.string().regex(/^[A-Za-z0-9_-]{10,150}$/),
      title: z.string().trim().min(1).max(240),
    }))
    .mutation(async ({ input, ctx }) => {
      const pool = await coaDatabase();
      const result = await pool.query(
        `INSERT INTO wawi_batch_coa_links (batch_id, drive_file_id, title, created_by)
         SELECT id, $2, $3, $4 FROM batches WHERE id=$1
         ON CONFLICT (batch_id, drive_file_id) DO NOTHING`,
        [input.batchId, input.fileId, input.title, ctx.user!.username || "admin"],
      );
      if (!result.rowCount) {
        const existing = await pool.query(
          "SELECT 1 FROM wawi_batch_coa_links WHERE batch_id=$1 AND drive_file_id=$2",
          [input.batchId, input.fileId],
        );
        if (!existing.rowCount) throw new Error("Charge nicht gefunden.");
      }
      return { added: result.rowCount === 1 };
    }),
  lotOverview: adminProcedure.query(async () => {
    const pool = await database();
    const result = await pool.query(`
      SELECT b.id, a.id AS "articleId", a.name, a.sku, b.batch_number AS code,
        b.supplier_name AS supplier, o.supplier_lot AS "supplierLot",
        b.quantity, b.remaining_qty AS remaining, (b.is_active=1 AND a.is_active=1) AS active,
        coalesce(to_char(b.received_date,'MM/YYYY'),
          substring(b.notes from '(?i)Liefermonat: *([^.;]+)')) AS delivery,
        ARRAY(SELECT t.serial_code FROM product_qr_tokens t
          WHERE t.batch_id=b.id AND t.article_id=a.id AND t.is_active
          AND t.serial_code IS NOT NULL ORDER BY t.serial_code) AS serials,
        EXISTS(SELECT 1 FROM product_qr_tokens t WHERE t.batch_id=b.id
          AND t.article_id=a.id AND t.is_active AND t.is_lot_label) AS "lotQr"
      FROM batches b JOIN articles a ON a.id=b.article_id
      LEFT JOIN product_lot_origins o ON o.batch_id=b.id ORDER BY b.created_at DESC, b.id DESC`);
    return result.rows;
  }),
  supplierDirectory: adminProcedure.query(async () => {
    const pool = await database();
    const result = await pool.query(`
      WITH names AS (
        SELECT supplier_name AS name FROM batches UNION SELECT supplier_name FROM purchase_orders
        UNION SELECT name FROM wawi_supplier_profiles
      ), unique_names AS (
        SELECT lower(btrim(name)) AS key, min(btrim(name)) AS name FROM names
        WHERE btrim(name)<>'' GROUP BY lower(btrim(name))
      )
      SELECT coalesce(p.name,n.name) AS name, p.contact, p.note
      FROM unique_names n LEFT JOIN wawi_supplier_profiles p ON p.name_key=n.key ORDER BY n.key`);
    return result.rows;
  }),
  saveSupplier: adminProcedure
    .input(
      z.object({
        name: z.string().trim().min(1).max(200),
        contact: z.string().trim().max(500),
        note: z.string().trim().max(2000),
        previous: z
          .object({ contact: z.string(), note: z.string() })
          .nullable(),
      }),
    )
    .mutation(async ({ input }) => {
      const pool = await database();
      const values = [input.name, input.contact, input.note];
      const result = input.previous
        ? await pool.query(
            `UPDATE wawi_supplier_profiles SET contact=$2,note=$3
          WHERE name_key=lower(btrim($1)) AND contact=$4 AND note=$5`,
            [...values, input.previous.contact, input.previous.note],
          )
        : await pool.query(
            `INSERT INTO wawi_supplier_profiles(name_key,name,contact,note)
          VALUES(lower(btrim($1)), $1, $2, $3) ON CONFLICT DO NOTHING`,
            values,
          );
      if (!result.rowCount)
        throw new Error(
          "Lieferant bereits gespeichert oder geändert. Bitte neu laden.",
        );
      return { name: input.name };
    }),
  scanLotCode: adminProcedure
    .input(z.object({ scan: z.string().trim().min(1).max(500) }))
    .query(async ({ input }) => {
      const pool = await database();
      const token = await scannedProductToken(pool, input.scan);
      if (token) {
        const qr = await resolveProductQr(pool, token);
        if (qr) return { kind: "qr" as const, ...qr };
      } else {
        const { rows } = await pool.query(
          `SELECT a.id AS "articleId", a.name, a.sku
        FROM internal_article_barcodes b JOIN articles a ON a.id=b.article_id
        WHERE b.barcode_value=$1 AND a.sku=b.barcode_value AND a.is_active=1`,
          [input.scan],
        );
        if (rows.length === 1) return { kind: "sku" as const, ...rows[0] };
      }
      throw new Error("Kein aktives Etikett oder Artikelbarcode gefunden.");
    }),
};
