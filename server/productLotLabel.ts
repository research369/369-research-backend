import QRCode from "qrcode";
import type { PoolClient } from "pg";
import { compactLotUrl, lotTokenFromCode, compactLotCode } from "./compactLotQr.js";
import { createOpaqueToken } from "./qrCampaignService.js";

/** Call inside the caller's transaction. The batch lock serializes every print path. */
export async function getOrCreateProductLotLabel(
  db: Pick<PoolClient, "query">, articleId: number, batchId: number, actor: string,
) {
  const identity = [articleId, batchId];
  const batch = await db.query(
    `SELECT b.id FROM batches b JOIN articles a ON a.id=b.article_id
      WHERE a.id=$1 AND b.id=$2 AND a.is_active=1 AND b.is_active=1
      FOR UPDATE OF b FOR SHARE OF a`, identity);
  if (!batch.rowCount) throw new Error("Charge und aktive Artikelvariante passen nicht zusammen.");
  const existing = (await db.query<{ token: string; is_active: boolean }>(
    "SELECT token,is_active FROM product_qr_tokens WHERE article_id=$1 AND batch_id=$2 AND is_lot_label", identity)).rows[0];
  if (existing) {
    if (!existing.is_active) throw new Error("Der Chargen-QR ist deaktiviert.");
    return { token: existing.token, created: false };
  }
  const token = createOpaqueToken();
  await db.query(
    `INSERT INTO product_qr_tokens(article_id,batch_id,token,updated_by,is_lot_label)
      VALUES($1,$2,$3,$4,true)`, [...identity, token, actor]);
  return { token, created: true };
}

export async function compactProductLotLabelAsset(db: Pick<PoolClient, "query">, token: string) {
  const dynamicUrl = compactLotUrl(token);
  const code = compactLotCode(dynamicUrl);
  if (!code || await lotTokenFromCode(db, code) !== token) {
    throw new Error("Chargen-QR nicht eindeutig oder inaktiv");
  }
  const pngDataUrl = await QRCode.toDataURL([{ data: dynamicUrl, mode: "alphanumeric" }],
    { version: 2, errorCorrectionLevel: "L", margin: 4, scale: 4 });
  return { dynamicUrl, pngDataUrl };
}
