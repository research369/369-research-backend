import { z } from "zod";
import { router, adminProcedure } from "./trpc.js";
import { getPool } from "./db.js";
import { renderInternalBarcodeLabelSvg } from "./internalBarcodeLabel.js";

const BARCODE_FAMILY_NUMBERS: Array<{ match: RegExp; number: string }> = [
  { match: /(?:^|[^a-z])reta(?:trutide)?(?:$|[^a-z])/i, number: "23" },
  { match: /ghk\s*[- ]?\s*cu/i, number: "36" },
];

function getFamilyNumber(name: string, sku: string): string {
  const source = `${name} ${sku}`;
  const familyNumber = BARCODE_FAMILY_NUMBERS.find(({ match }) => match.test(source))?.number;
  if (!familyNumber) {
    throw new Error("Für diese Produktfamilie ist noch keine zweistellige Barcode-Zuordnung festgelegt");
  }
  return familyNumber;
}

function getStrength(name: string, sku: string): string {
  const match = `${name} ${sku}`.match(/(\d+(?:\.\d+)?)\s*(?:mg|mcg|iu|ml)\b/i);
  if (!match) throw new Error("Dosierung/Stärke fehlt oder ist nicht eindeutig; Barcode wurde nicht angelegt");
  return match[1];
}

const SKU_BARCODE_PATTERN = /^(23|36)[A-Z]{2}(\d+(?:\.\d+)?)[A-Z]{2}$/;

function assertSkuBarcodeMatchesArticle(code: string, name: string, currentSku: string): void {
  const parsed = code.match(SKU_BARCODE_PATTERN);
  if (!parsed) throw new Error("Code muss dem Format Familienzahl + 2 Buchstaben + Stärke + 2 Buchstaben entsprechen");
  const family = getFamilyNumber(name, currentSku);
  const strength = getStrength(name, currentSku);
  if (parsed[1] !== family || Number(parsed[2]) !== Number(strength)) {
    throw new Error("Code-Familie oder Stärke passt nicht zum Artikel");
  }
}

export const internalBarcodeRouter = router({
  /**
   * Atomically assigns one opaque SKU/barcode code to an existing inventory article.
   * Only exact references in the article's variant JSON and the legacy SKU-backed
   * bundle model are updated. Stock, prices, names, QR data and order snapshots are untouched.
   */
  assignSkuBarcode: adminProcedure
    .input(z.object({
      articleId: z.number().int().positive(),
      expectedSku: z.string().min(1).max(100),
      nextSku: z.string().min(1).max(40),
    }))
    .mutation(async ({ input, ctx }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL lock_timeout = '2s'");
        await client.query("SET LOCAL statement_timeout = '8s'");

        const locked = await client.query<{ id: number; name: string; sku: string }>(
          `SELECT id, name, sku FROM articles WHERE id = $1 FOR UPDATE`,
          [input.articleId],
        );
        const article = locked.rows[0];
        if (!article) throw new Error("Artikel nicht gefunden; es wurde nichts geändert");
        if (article.sku !== input.expectedSku) throw new Error("SKU hat sich geändert. Bitte Artikel neu laden; es wurde nichts geändert.");
        assertSkuBarcodeMatchesArticle(input.nextSku, article.name, article.sku);

        const skuCollision = await client.query(
          `SELECT id FROM articles WHERE id <> $1 AND LOWER(BTRIM(sku)) = LOWER(BTRIM($2)) LIMIT 1`,
          [input.articleId, input.nextSku],
        );
        if (skuCollision.rows.length) throw new Error("Der Zielcode ist bereits als Artikel-SKU vergeben; es wurde nichts geändert");
        const barcodeCollision = await client.query(
          `SELECT article_id FROM internal_article_barcodes
            WHERE article_id <> $1 AND LOWER(BTRIM(barcode_value)) = LOWER(BTRIM($2)) LIMIT 1`,
          [input.articleId, input.nextSku],
        );
        if (barcodeCollision.rows.length) throw new Error("Der Zielcode ist bereits als Barcode vergeben; es wurde nichts geändert");

        const existingBarcode = await client.query<{ barcode_value: string }>(
          `SELECT barcode_value FROM internal_article_barcodes WHERE article_id = $1 FOR UPDATE`,
          [input.articleId],
        );
        if (existingBarcode.rows[0] && existingBarcode.rows[0].barcode_value !== input.nextSku) {
          throw new Error("Für diesen Artikel ist bereits ein anderer Barcode gespeichert; zuerst muss dessen Etikettenstatus geklärt werden");
        }

        const variantRows = await client.query<{ id: number; variants: unknown }>(
          `SELECT id, variants FROM articles
            WHERE jsonb_typeof(variants::jsonb) = 'array'
              AND EXISTS (
                SELECT 1 FROM jsonb_array_elements(variants::jsonb) AS v
                 WHERE v->>'sku' = $1 OR v->>'inventoryArticleId' = $2
              )
            FOR UPDATE`,
          [input.expectedSku, String(input.articleId)],
        );
        let variantReferenceCount = 0;
        for (const row of variantRows.rows) {
          if (!Array.isArray(row.variants)) continue;
          let changed = false;
          const nextVariants = row.variants.map((raw) => {
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
            const variant = raw as Record<string, unknown>;
            const linksToArticle = Number(variant.inventoryArticleId) === input.articleId;
            const matchesOldSku = variant.sku === input.expectedSku;
            if (linksToArticle && variant.sku !== input.expectedSku && variant.sku !== input.nextSku) {
              throw new Error(`Varianten-SKU in Artikel ${row.id} stimmt nicht mit der erwarteten Alt-SKU überein; es wurde nichts geändert`);
            }
            if (matchesOldSku && !linksToArticle) {
              throw new Error(`SKU-Referenz in Artikel ${row.id} hat keine eindeutige Lagerartikel-ID; es wurde nichts geändert`);
            }
            if (linksToArticle && matchesOldSku) {
              changed = true;
              variantReferenceCount += 1;
              return { ...variant, sku: input.nextSku };
            }
            return raw;
          });
          if (changed) {
            await client.query(`UPDATE articles SET variants = $2::jsonb WHERE id = $1`, [row.id, JSON.stringify(nextVariants)]);
          }
        }

        const bundleRows = await client.query(
          `SELECT id FROM bundle_items WHERE LOWER(BTRIM(article_sku)) = LOWER(BTRIM($1)) FOR UPDATE`,
          [input.expectedSku],
        );
        if (bundleRows.rows.length) {
          await client.query(
            `UPDATE bundle_items SET article_sku = $2 WHERE LOWER(BTRIM(article_sku)) = LOWER(BTRIM($1))`,
            [input.expectedSku, input.nextSku],
          );
        }

        await client.query(
          `UPDATE articles SET sku = $2 WHERE id = $1 AND sku = $3`,
          [input.articleId, input.nextSku, input.expectedSku],
        );
        if (!existingBarcode.rows[0]) {
          await client.query(
            `INSERT INTO internal_article_barcodes (article_id, barcode_value, created_by)
             VALUES ($1, $2, $3)`,
            [input.articleId, input.nextSku, ctx.user.id],
          );
        }

        await client.query("COMMIT");
        return {
          articleId: input.articleId,
          sku: input.nextSku,
          barcodeValue: input.nextSku,
          variantReferenceCount,
          bundleReferenceCount: bundleRows.rows.length,
        };
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }),

  /** Stores the exact SKU as the barcode value; independent random values are not accepted. */
  getOrCreateForArticle: adminProcedure
    .input(z.object({ articleId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");

      const articleResult = await pool.query(
        `SELECT id, name, sku FROM articles WHERE id = $1`,
        [input.articleId],
      );
      const article = articleResult.rows[0];
      if (!article) throw new Error("Artikel nicht gefunden; es wurde kein Barcode angelegt");

      const existing = await pool.query(
        `SELECT article_id AS "articleId", barcode_value AS "barcodeValue", symbology
           FROM internal_article_barcodes WHERE article_id = $1`,
        [input.articleId],
      );
      if (existing.rows[0]) {
        if (existing.rows[0].barcodeValue !== article.sku) throw new Error("Gespeicherter Barcode und SKU weichen voneinander ab; bitte erst gemeinsam angleichen");
        return existing.rows[0];
      }

      assertSkuBarcodeMatchesArticle(String(article.sku ?? ""), String(article.name ?? ""), String(article.sku ?? ""));
      const inserted = await pool.query(
        `INSERT INTO internal_article_barcodes (article_id, barcode_value, created_by)
         VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING
         RETURNING article_id AS "articleId", barcode_value AS "barcodeValue", symbology`,
        [input.articleId, article.sku, ctx.user.id],
      );
      if (inserted.rows[0]) return inserted.rows[0];

      const raced = await pool.query(
        `SELECT article_id AS "articleId", barcode_value AS "barcodeValue", symbology
           FROM internal_article_barcodes WHERE article_id = $1`,
        [input.articleId],
      );
      if (raced.rows[0]?.barcodeValue === article.sku) return raced.rows[0];
      throw new Error("SKU ist bereits vergeben oder wurde parallel geändert; es wurde kein abweichender Barcode gespeichert");
    }),

  /** Lists only barcode assignments. Protected from public and packing roles. */
  list: adminProcedure.query(async () => {
    const pool = await getPool();
    if (!pool) return [];
    const result = await pool.query(
      `SELECT b.article_id, b.barcode_value, b.symbology, b.created_at,
              a.sku, a.name
         FROM internal_article_barcodes b
         JOIN articles a ON a.id = b.article_id
        ORDER BY b.created_at DESC, b.article_id DESC`,
    );
    return result.rows.map((row) => ({
      articleId: row.article_id,
      barcodeValue: row.barcode_value,
      symbology: row.symbology,
      createdAt: row.created_at,
      sku: row.sku,
      name: row.name,
    }));
  }),

  /** Returns the agreed opaque 40 x 20 mm SVG artwork for the NIIMBOT label app. */
  getLabelSvg: adminProcedure
    .input(z.object({ articleId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const result = await pool.query(
        `SELECT barcode_value FROM internal_article_barcodes WHERE article_id = $1`,
        [input.articleId],
      );
      const barcodeValue = result.rows[0]?.barcode_value;
      if (!barcodeValue) throw new Error("Für diesen Artikel ist noch kein Barcode angelegt");
      return renderInternalBarcodeLabelSvg(barcodeValue);
    }),
});
