import { randomInt } from "node:crypto";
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

function randomLetters(length: number): string {
  return Array.from({ length }, () => String.fromCharCode(65 + randomInt(26))).join("");
}

function createBarcodeValue(familyNumber: string, strength: string): string {
  // Agreed format: family number + two neutral letters + numeric strength + two neutral letters.
  return `${familyNumber}${randomLetters(2)}${strength}${randomLetters(2)}`;
}

export const internalBarcodeRouter = router({
  /** Creates one reusable code per physical inventory article/variant. */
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
      if (existing.rows[0]) return existing.rows[0];

      const familyNumber = getFamilyNumber(String(article.name ?? ""), String(article.sku ?? ""));
      const strength = getStrength(String(article.name ?? ""), String(article.sku ?? ""));

      // The unique article constraint makes repeated calls safe. If concurrent
      // requests race, the loser reads the code created by the winner. A rare
      // collision on the neutral letters is retried; both unique constraints
      // are enforced by PostgreSQL.
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const inserted = await pool.query(
          `INSERT INTO internal_article_barcodes (article_id, barcode_value, created_by)
           VALUES ($1, $2, $3)
           ON CONFLICT DO NOTHING
           RETURNING article_id AS "articleId", barcode_value AS "barcodeValue", symbology`,
          [input.articleId, createBarcodeValue(familyNumber, strength), ctx.user.id],
        );
        if (inserted.rows[0]) return inserted.rows[0];

        const raced = await pool.query(
          `SELECT article_id AS "articleId", barcode_value AS "barcodeValue", symbology
             FROM internal_article_barcodes WHERE article_id = $1`,
          [input.articleId],
        );
        if (raced.rows[0]) return raced.rows[0];
      }

      throw new Error("Es konnte kein eindeutiger Barcode erzeugt werden; bitte erneut versuchen");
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
