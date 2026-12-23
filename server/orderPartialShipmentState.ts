import { sql } from "drizzle-orm";
import { resultRows } from "./priorityOrderIntegrity.js";

export async function assertNoPartialShipment(tx: any, orderId: string) {
  // Older installations can still use the ordinary order flow during rollout.
  const [schema] = resultRows(await tx.execute(sql`SELECT to_regclass('public.order_partial_shipments') IS NOT NULL AS ready`));
  if (!schema?.ready) return;
  const [existing] = resultRows(await tx.execute(sql`
    SELECT 1 FROM order_partial_shipments WHERE order_id=${orderId} AND status<>'rejected' LIMIT 1
  `));
  if (existing) throw Error("ORDER_PARTIAL_SHIPMENT_USE_PACKING");
}

export async function partialShipmentProgress(db: any, orderIds: string[]) {
  const result = new Map<string, { sent: number; remaining: number }>();
  if (!orderIds.length) return result;
  const [schema] = resultRows(await db.execute(sql`SELECT to_regclass('public.order_partial_shipments') IS NOT NULL AS ready`));
  if (!schema?.ready) return result;
  const rows = resultRows(await db.execute(sql`
    SELECT p.order_id, sum(sent.qty)::int AS sent,
      (SELECT sum(i.quantity)::int FROM order_items i WHERE i.order_id=p.order_id) AS ordered
    FROM order_partial_shipments p
    CROSS JOIN LATERAL (
      SELECT sum((line->>'quantity')::int) AS qty FROM jsonb_array_elements(p.items) line
    ) sent
    WHERE p.status='dispatched' AND p.order_id IN (${sql.join(orderIds.map(id => sql`${id}`), sql`,`)})
    GROUP BY p.order_id
  `));
  for (const row of rows) result.set(row.order_id, { sent: row.sent, remaining: row.ordered - row.sent });
  return result;
}

export type ShipmentLine = { itemId: number; quantity: number; batchId?: number; articleId?: number; name?: string };
export type OpenLine = { itemId: number; name: string; ordered: number; sent: number; remaining: number };

export function openShipmentLines(
  orderItems: Array<{ itemId: number; name: string; quantity: number }>,
  dispatched: ShipmentLine[][],
): OpenLine[] {
  const sent = new Map<number, number>();
  for (const shipment of dispatched) {
    for (const item of shipment) sent.set(item.itemId, (sent.get(item.itemId) ?? 0) + item.quantity);
  }
  return orderItems.map(({ itemId, name, quantity }) => {
    const shipped = sent.get(itemId) ?? 0;
    return { itemId, name, ordered: quantity, sent: shipped, remaining: quantity - shipped };
  });
}
