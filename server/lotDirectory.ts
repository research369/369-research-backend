import { z } from "zod";
import { getPool } from "./db.js";
import { adminProcedure } from "./trpc.js";
import { scannedProductToken, resolveProductQr } from "./productQrScan.js";

async function database() {
  const pool = await getPool();
  if (!pool) throw new Error("Datenbank nicht verfügbar.");
  return pool;
}

export const lotDirectoryProcedures = {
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
