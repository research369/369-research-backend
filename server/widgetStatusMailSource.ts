import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { orders } from '../drizzle/schema.js';
import { getDb, withReadOnlyDatabase } from './db.js';
import { readOrderDetailRows, readOrderListRows } from './orderReadService.js';
import type { WidgetOrderStatus, WidgetSourceOrder, WidgetSourceDetail } from './widgetStatusMailContract.js';

/** No independent order.get query: list and every detail share the actual route service. */
export async function readWidgetStatusMailSourceFromDb(db: NodePgDatabase, excluded: WidgetOrderStatus[]) {
  const rows = await readOrderListRows(db);
  const eligible = rows.filter(order => !excluded.includes(order.status));
  const details: WidgetSourceDetail[] = [];
  // All eligible details participate in the full stable fingerprint, not only top 40.
  // A single connection inside a repeatable-read transaction preserves snapshot parity.
  for (const row of eligible) {
    const { order, items } = await readOrderDetailRows(db, row.orderId);
    details.push({ ...order, items: items.map(item => ({ name: item.name, quantity: item.quantity })) });
  }
  return { orders: rows as WidgetSourceOrder[], details };
}

export async function readWidgetStatusMailSource(excluded: WidgetOrderStatus[]) {
  return withReadOnlyDatabase(async () => {
    const db = await getDb();
    if (!db) throw Error('WIDGET_SOURCE_UNAVAILABLE');
    // Protect all native job reads; no schema setup or business mutation in this scope.
    await db.execute(sql`SET LOCAL statement_timeout='8000ms'`);
    return readWidgetStatusMailSourceFromDb(db, excluded);
  });
}
