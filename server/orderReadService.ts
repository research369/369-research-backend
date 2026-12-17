import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { and, desc, eq, getTableColumns, or, sql, type SQL } from 'drizzle-orm';
import { orders, orderItems } from '../drizzle/schema.js';

// Identical list projection: exclude large shipping-label fields, preserve presence.
const { shippingLabelContent: _content, shippingLabelUrl: _url, ...listColumns } = getTableColumns(orders);
const listColumnsWithLabelPresence = {
  ...listColumns,
  hasShippingLabel: sql<boolean>`CASE WHEN ${orders.shippingLabelUrl} IS NOT NULL THEN TRUE ELSE FALSE END`.as('has_shipping_label'),
};

/** Shared by the unchanged authorized order.list route and the internal native job. */
export async function readOrderListRows(db: NodePgDatabase, conditions: SQL[] = []) {
  return conditions.length > 0
    ? db.select(listColumnsWithLabelPresence).from(orders).where(and(...conditions)).orderBy(desc(orders.orderDate))
    : db.select(listColumnsWithLabelPresence).from(orders).orderBy(desc(orders.orderDate));
}

/** Exact former order.get source. Auth remains at the route, never manufactured here. */
export async function readOrderDetailRows(db: NodePgDatabase, orderId: string) {
  const [order] = await db.select().from(orders).where(or(
    eq(orders.orderId, orderId), eq(orders.externalOrderReference, orderId),
  )).limit(1);
  if (!order) throw new Error('Order not found');
  const items = await db.select().from(orderItems).where(eq(orderItems.orderId, order.orderId));
  return { order, items };
}
