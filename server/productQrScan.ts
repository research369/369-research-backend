import type { PoolClient } from "pg";
import { QR_PUBLIC_BASE_URL } from "./qrCampaignService.js";
import { compactLotCode, lotTokenFromCode } from "./compactLotQr.js";

export async function scannedProductToken(db: Pick<PoolClient, "query">, value: string) {
  const code = compactLotCode(value);
  if (code) return lotTokenFromCode(db, code);
  const prefix = QR_PUBLIC_BASE_URL + "/i/";
  if (!value.startsWith(prefix)) return null;
  const token = value.slice(prefix.length);
  return /^[A-Za-z0-9_-]{8,80}$/.test(token) ? token : null;
}

export async function resolveProductQr(db: Pick<PoolClient, "query">, token: string, lockForPacking = false) {
  const { rows } = await db.query(
    `SELECT t.article_id, a.sku, a.name, t.serial_code, t.batch_id, b.batch_number, t.is_lot_label
       FROM product_qr_tokens t JOIN articles a ON a.id=t.article_id AND a.is_active=1
       LEFT JOIN batches b ON b.id=t.batch_id AND b.article_id=t.article_id AND b.is_active=1
      WHERE t.token=$1 AND t.is_active AND (t.batch_id IS NULL OR b.id IS NOT NULL)
      ${lockForPacking ? "FOR UPDATE OF t FOR SHARE OF a" : ""}`, [token]);
  if (!rows.length) return null;
  const row = rows[0];
  return { articleId: Number(row.article_id), sku: String(row.sku), name: String(row.name),
    serialCode: row.serial_code as string | null, batchId: row.batch_id as number | null,
    batchNumber: row.batch_number as string | null, isLotLabel: row.is_lot_label === true };
}
