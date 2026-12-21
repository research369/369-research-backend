import type { PoolClient } from "pg";
import { QR_PUBLIC_BASE_URL } from "./qrCampaignService.js";

// One alphanumeric segment fits QR version 2-L (47 symbols, 25 modules).
// This is an alternate URL for an existing lot, never another token or stock record.
const prefix = QR_PUBLIC_BASE_URL.toUpperCase() + "/L/";
const validCode = /^[0-9A-F]{20}$/i;
type Db = Pick<PoolClient, "query">;

export function compactLotUrl(token: string): string {
  const url = prefix + token.slice(0, 20).toUpperCase();
  if (!/^[0-9a-f]{48}$/.test(token) || url.length > 47 ||
      !/^HTTPS:\/\/[A-Z0-9.-]+\/L\/[0-9A-F]{20}$/.test(url)) {
    throw new Error("Kein kompaktes Chargenetikett möglich");
  }
  return url;
}

export function compactLotCode(scan: string): string | null {
  const code = scan.slice(prefix.length);
  return scan.slice(0, prefix.length).toUpperCase() === prefix && validCode.test(code)
    ? code.toLowerCase() : null;
}

export async function lotTokenFromCode(db: Db, code: string): Promise<string | null> {
  if (!validCode.test(code)) return null;
  // Include retired labels in collision detection. Never pick the first match.
  const { rows } = await db.query(
    `SELECT t.token, (t.is_active AND a.is_active=1 AND b.is_active=1) AS usable
       FROM product_qr_tokens t
       LEFT JOIN articles a ON a.id=t.article_id
       LEFT JOIN batches b ON b.id=t.batch_id AND b.article_id=t.article_id
      WHERE t.is_lot_label AND left(t.token,20)=$1 AND t.token ~ '^[0-9a-f]{48}$'
      LIMIT 2`, [code.toLowerCase()]);
  return rows.length === 1 && rows[0].usable === true ? rows[0].token : null;
}
