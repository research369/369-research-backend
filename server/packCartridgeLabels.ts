import type { PoolClient } from "pg";
import { compactProductLotLabelAsset, getOrCreateProductLotLabel } from "./productLotLabel.js";
import { PackError } from "./packShipment.js";

type PackLineIdentity = { key: string; sku: string | null };
export async function packCartridgeScans(db: PoolClient, orderId: string, lines: PackLineIdentity[]) {
  const liveLines = new Map(lines.map(line => [line.key, line.sku]));
  const { rows } = await db.query<{
    request_id: string; line_key: string; sku: string; product_name: string; dosage: string | null;
    article_id: number | null; batch_id: number | null; batch_number: string | null;
  }>(`
    SELECT s.request_id,s.line_key,s.sku,i.name AS product_name,i.dosage,
           CASE WHEN b.id IS NOT NULL AND a.sku=s.sku THEN a.id END AS article_id,
           b.id AS batch_id,b.batch_number
      FROM pack_unit_scans s JOIN order_items i ON i.order_id=s.order_id AND i.id::text=split_part(s.line_key,'/',2)
      LEFT JOIN product_qr_tokens t ON t.token=s.qr_token AND t.is_active AND t.batch_id=s.batch_id
      LEFT JOIN articles a ON a.id=t.article_id AND a.is_active=1
      LEFT JOIN batches b ON b.id=s.batch_id AND b.article_id=a.id AND b.is_active=1
      WHERE s.order_id=$1 AND split_part(s.line_key,'/',1)='i'
        AND i.is_plug_play AND NOT (i.is_nasal_spray OR i.is_nasal_diy_set)
      ORDER BY s.scanned_at,s.request_id
  `, [orderId]);
  return rows.filter(row => liveLines.get(row.line_key) === row.sku);
}

export function cartridgeScanSummary(scan: Awaited<ReturnType<typeof packCartridgeScans>>[number]) {
  return {
    requestId: scan.request_id,
    productName: scan.product_name,
    dosage: scan.dosage,
    batchNumber: scan.batch_number,
    labelAvailable: Boolean(scan.article_id && scan.batch_id),
  };
}

export async function buildCartridgeLabel(
  db: PoolClient, orderId: string, requestId: string, lines: PackLineIdentity[], actor: string,
) {
  const scan = (await packCartridgeScans(db, orderId, lines)).find(row => row.request_id === requestId);
  if (!scan) throw new PackError(404, "Patronenscan gehört nicht zur aktuellen Packliste.");
  if (!scan.article_id || !scan.batch_id || !scan.batch_number) {
    throw new PackError(409, "Für das Patronenetikett wird ein Vial-QR mit gültiger Charge benötigt.");
  }
  const { token } = await getOrCreateProductLotLabel(db, scan.article_id, scan.batch_id, actor);
  return { ...cartridgeScanSummary(scan), ...(await compactProductLotLabelAsset(db, token)) };
}

export async function buildCartridgeLabelFromBatch(
  db: PoolClient, orderId: string, itemId: number, batchId: number,
  lines: Array<PackLineIdentity & { origin: string; sourceId: number; quantity: number }>, actor: string,
) {
  const itemLines = lines.filter(line => line.origin === "i" && line.sourceId === itemId);
  const [line] = itemLines;
  if (itemLines.length !== 1 || !line.sku) {
    throw new PackError(409, "Für diese Position zuerst den Vial-QR scannen.");
  }

  const { rows } = await db.query<{
    article_id: number; batch_id: number; batch_number: string; product_name: string; dosage: string | null;
  }>(`
    SELECT a.id AS article_id, b.id AS batch_id, b.batch_number, i.name AS product_name, i.dosage
    FROM order_items i JOIN articles a ON a.sku=$3 AND a.is_active=1
    JOIN batches b ON b.article_id=a.id AND b.is_active=1
    WHERE i.order_id=$1 AND i.id=$2 AND i.quantity=$4
      AND i.is_plug_play AND NOT (i.is_nasal_spray OR i.is_nasal_diy_set)
    ORDER BY b.id LIMIT 2
  `, [orderId, itemId, line.sku, line.quantity]);
  const [batch] = rows;
  if (rows.length !== 1 || batch.batch_id !== batchId || !batch.batch_number) {
    throw new PackError(409, "Für das Etikett muss genau eine aktive Charge zur Position passen. Bitte den Vial-QR scannen.");
  }

  const conflictingScans = await db.query(`
    SELECT 1 FROM pack_unit_scans WHERE order_id=$1 AND line_key=$2 AND batch_id<>$3 LIMIT 1
  `, [orderId, line.key, batchId]);
  if (conflictingScans.rowCount) throw new PackError(409, "Zu dieser Position wurde bereits eine andere Charge gescannt.");
  const { token } = await getOrCreateProductLotLabel(db, batch.article_id, batch.batch_id, actor);
  return {
    productName: batch.product_name, dosage: batch.dosage, batchNumber: batch.batch_number,
    ...(await compactProductLotLabelAsset(db, token)),
  };
}
