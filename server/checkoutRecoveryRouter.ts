import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { articles } from '../drizzle/schema.js';
import { router, scopedOperationsReadProcedure } from './trpc.js';
import { getPool, getDb } from './db.js';
import { findOrderVariantArticles, resolveSubstitutionProductFamily } from './orderItemIdentity.js';
import { isSubstitutionEnabled, extractDosageMg, isSubstitutionEligible, resolveSubstitution } from './substitutionService.js';

export function summarizeCheckoutFailure(row: Record<string, any>) {
  const parse = (value: unknown, fallback: unknown) => {
    try { return typeof value === 'string' ? JSON.parse(value) : value || fallback; }
    catch { return fallback; }
  };
  const payload = parse(row.input_json, {}) as Record<string, unknown>;
  return {
    failureReference: row.attempted_order_id, createdAt: row.created_at,
    customerName: row.customer_name, customerEmail: row.customer_email,
    customerPhone: row.customer_phone, total: Number(row.total), error: row.error_message,
    snapshot: { timestamp: payload?.timestamp, customer: payload?.customer,
      items: parse(row.items_json, []), subtotal: payload?.subtotal, discount: payload?.discount,
      discountCode: payload?.discountCode, shipping: payload?.shipping,
      paymentMethod: payload?.paymentMethod },
    sideEffects: false,
  };
}

/** Current read-only fulfillment evidence; no reservation or checkout execution. */
export function inspectFailureInventory(items: Array<Record<string, any>>, catalog: Array<typeof articles.$inferSelect>, enabled: boolean) {
  const mutable = catalog.map(a => ({ ...a }));
  const lines: any[] = [];
  for (const item of items) {
    if (item.type !== 'peptide') {
      lines.push({ name: item.name, checked: false, reason: 'existing_non_peptide_stock_policy' });
      continue;
    }
    const matches = findOrderVariantArticles({ name: String(item.name || ''), dosage: item.dosage, shopProductId: item.shopProductId }, mutable);
    const requested = Number(item.quantity);
    if (!Number.isSafeInteger(requested) || requested < 1) {
      lines.push({ name: item.name, checked: true, available: false, reason: 'invalid_quantity' });
      continue;
    }
    const ownStock = matches.reduce((sum, a) => sum + a.stock, 0);
    if (ownStock >= requested) {
      let remaining = requested;
      const components: Array<{articleId: number; sku: string; quantity: number}> = [];
      for (const a of matches) {
        const quantity = Math.min(remaining, a.stock);
        if (quantity > 0) components.push({ articleId: a.id, sku: a.sku, quantity });
        a.stock -= quantity; remaining -= quantity;
      }
      lines.push({ name: item.name, dosage: item.dosage, checked: true, available: true, substituted: false, components });
      continue;
    }
    const family = resolveSubstitutionProductFamily(item.shopProductId, matches);
    const dosage = extractDosageMg(String(item.dosage || item.name || ''));
    const sub = enabled && matches.length && family && dosage !== null && isSubstitutionEligible(matches[0].category)
      ? resolveSubstitution(family, dosage, requested, mutable, matches[0]) : null;
    if (sub?.possible) {
      for (const component of sub.components) mutable.find(a => a.id === component.articleId)!.stock -= component.quantity;
    }
    lines.push({ name: item.name, dosage: item.dosage, checked: true, available: Boolean(sub?.possible),
      matchedArticleIds: matches.map(a => a.id), substituted: Boolean(sub?.possible), components: sub?.components || [] });
  }
  return { available: lines.filter(l => l.checked).every(l => l.available), lines, reservation: false };
}

/** Failed checkouts are read-only operational order evidence, not executable orders. */
export const checkoutRecoveryRouter = router({
  inspect: scopedOperationsReadProcedure
    .input(z.object({ failureReference: z.string().regex(/^FEHLER-369-\d{10,16}$/) }).strict())
    .query(async ({ input }) => {
      const pool = await getPool();
      const db = await getDb();
      if (!pool || !db) throw Error('Database not available');
      const rows = await pool.query(`SELECT id,attempted_order_id,customer_name,customer_email,customer_phone,
        total,input_json,items_json,error_message,created_at FROM failed_orders
        WHERE attempted_order_id=$1 ORDER BY id DESC LIMIT 1`, [input.failureReference]);
      if (!rows.rows.length) throw Error('CHECKOUT_FAILURE_NOT_FOUND');
      const summary = summarizeCheckoutFailure(rows.rows[0]);
      const catalog = await db.select().from(articles).where(eq(articles.isActive, 1));
      return { ...summary, stockCheck: inspectFailureInventory(Array.isArray(summary.snapshot.items) ? summary.snapshot.items : [], catalog, await isSubstitutionEnabled()) };
    }),
});
