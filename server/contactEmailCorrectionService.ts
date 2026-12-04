import { createHash } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import type { Pool } from 'pg';
import { z } from 'zod';
import { getPool } from './db.js';
import { isPermissionsSchemaReady } from './permissionsSchema.js';

export type ContactEmailPrincipal = { id: number; username: string; role: string } | null;
export type ContactEmailCorrectionActor = { id: number; username: string };
export const contactEmailCorrectionInputSchema = z.object({
  customerId: z.number().int().positive().safe(),
  orderId: z.string().trim().min(1).max(32),
  email: z.string().trim().max(320).email().transform(value => value.toLowerCase()),
  // Expectations retain exact stored bytes, including null and empty string.
  expectedCustomerEmail: z.string().max(320).nullable(),
  expectedOrderEmail: z.string().max(320).nullable(),
  reason: z.string().trim().min(1).max(500),
  requestId: z.string().uuid().transform(value => value.toLowerCase()),
}).strict();
export type ContactEmailCorrectionInput = z.input<typeof contactEmailCorrectionInputSchema>;
export type ContactEmailCorrectionResult = {
  success: true; customerId: number; orderId: string; email: string; unchanged: boolean;
  deliveryIssuesResolved?: number;
};
const conflict = (message: string) => new TRPCError({ code: 'CONFLICT', message });

/** Router calls this before any business action; never grants an entire role.
 * Dependencies exist exclusively for dedicated isolated PostgreSQL tests.
 */
export async function assertContactEmailCorrectionCapability(
  user: ContactEmailPrincipal,
  dependencies?: { pool?: Pool; isSchemaReady?: () => boolean },
): Promise<void> {
  if (!user) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Bitte anmelden' });
  if (user.role === 'admin') return;
  if (user.id !== 2 || user.username !== 'product_manager' || user.role !== 'product_manager') {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Keine kontogebundene Kontaktberechtigung' });
  }
  if (!(dependencies?.isSchemaReady ?? isPermissionsSchemaReady)()) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Berechtigungsschema nicht bereit' });
  }
  try {
    const pool = dependencies?.pool ?? await getPool();
    if (!pool) throw Error('CONTACT_PERMISSION_DATABASE_UNAVAILABLE');
    const grant = await pool.query(`SELECT 1 FROM operations_contact_email_grants g
      JOIN users u ON u.id = g.user_id
      WHERE g.user_id = $1 AND g.username = $2 AND g.required_role = $3
        AND g.revoked_at IS NULL AND u.username = $2 AND u.role::text = $3 LIMIT 1`,
    [user.id, user.username, user.role]);
    if (grant.rows.length === 1) return;
  } catch {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Kontaktberechtigung nicht verfügbar' });
  }
  throw new TRPCError({ code: 'FORBIDDEN', message: 'Keine kontogebundene Kontaktberechtigung' });
}

/** Auth/CSRF stay at the protected router boundary. No mail, financial, stock,
 * address, identity matching/merge, or customer.update helper is called here.
 */
export async function correctCustomerOrderEmail(
  rawInput: ContactEmailCorrectionInput,
  actor: ContactEmailCorrectionActor,
  testPool?: Pool,
): Promise<ContactEmailCorrectionResult> {
  const parsed = contactEmailCorrectionInputSchema.safeParse(rawInput);
  if (!parsed.success || !actor || !Number.isSafeInteger(actor.id) || actor.id <= 0
    || typeof actor.username !== 'string' || !actor.username.trim() || actor.username.length > 100) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Ungültige Kontaktkorrektur' });
  }
  const input = parsed.data;
  const payloadHash = createHash('sha256').update(JSON.stringify({
    customerId: input.customerId, orderId: input.orderId, email: input.email,
    expectedCustomerEmail: input.expectedCustomerEmail, expectedOrderEmail: input.expectedOrderEmail,
    reason: input.reason, requestId: input.requestId, actorId: actor.id, actorName: actor.username,
  })).digest('hex');
  const pool = testPool ?? await getPool();
  if (!pool) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Kontaktdatenbank nicht verfügbar' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5000ms'");
    await client.query("SET LOCAL statement_timeout = '10000ms'");
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`contact-email:${input.requestId}`]);
    const receipt = (await client.query(`SELECT actor_id, actor_name, customer_id, order_id, payload_hash, result
      FROM customer_order_email_corrections WHERE request_id = $1`, [input.requestId])).rows[0];
    if (receipt) {
      if (receipt.payload_hash !== payloadHash || receipt.actor_id !== actor.id
        || receipt.actor_name !== actor.username || receipt.customer_id !== input.customerId || receipt.order_id !== input.orderId) {
        throw conflict('Diese Anfrage-ID wurde bereits für eine andere Korrektur verwendet.');
      }
      await client.query('COMMIT');
      return receipt.result as ContactEmailCorrectionResult;
    }
    // Match customer.update lock order; never lock order before its customer.
    const customer = (await client.query('SELECT id, email FROM customers WHERE id = $1 FOR UPDATE', [input.customerId])).rows[0];
    if (!customer) throw new TRPCError({ code: 'NOT_FOUND', message: 'Kunde nicht gefunden' });
    const order = (await client.query('SELECT order_id, customer_id, email FROM orders WHERE order_id = $1 FOR UPDATE', [input.orderId])).rows[0];
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Bestellung nicht gefunden' });
    if (order.customer_id !== input.customerId) throw conflict('Die Bestellung gehört nicht zu diesem Kunden.');
    if (customer.email !== input.expectedCustomerEmail || order.email !== input.expectedOrderEmail) {
      throw conflict('Die E-Mail-Adresse wurde inzwischen geändert. Bitte neu laden.');
    }
    const customerChanged = customer.email !== input.email;
    const orderChanged = order.email !== input.email;
    if (customerChanged) {
      await client.query('UPDATE customers SET email = $2, updated_at = NOW() WHERE id = $1', [input.customerId, input.email]);
    }
    if (orderChanged) {
      // Some legacy order schemas have no updated_at; inspect, never add columns.
      const metadata = await client.query(`SELECT EXISTS(SELECT 1 FROM pg_attribute
        WHERE attrelid = to_regclass('orders') AND attname = 'updated_at' AND NOT attisdropped) AS present`);
      await client.query(`UPDATE orders SET email = $2${metadata.rows[0]?.present ? ', updated_at = NOW()' : ''} WHERE order_id = $1`,
      [input.orderId, input.email]);
    }
    // Resolve only obsolete delivery incidents for this exact customer/order. The old
    // address must be provable from the values locked above, or from an earlier
    // committed correction receipt (important for an unchanged replay with a new id).
    const resolved = await client.query(`
      UPDATE customer_communications AS comm
      SET delivery_issue_resolved_at = NOW(),
          delivery_issue_resolved_by = $4,
          delivery_issue_resolution = $5
      WHERE comm.customer_id = $1 AND comm.order_id = $2
        AND comm.delivery_issue_resolved_at IS NULL
        AND lower(trim(comm.delivery_status)) IN ('delayed','bounced','failed','suppressed')
        AND lower(trim(comm.recipient_email)) <> lower(trim($3))
        AND (
          lower(trim(comm.recipient_email)) = lower(trim($6))
          OR lower(trim(comm.recipient_email)) = lower(trim($7))
          OR EXISTS (
            SELECT 1 FROM customer_order_email_corrections prior
            WHERE prior.customer_id = $1 AND prior.order_id = $2
              AND lower(trim(prior.new_email)) = lower(trim($3))
              AND (lower(trim(comm.recipient_email)) = lower(trim(prior.old_customer_email))
                OR lower(trim(comm.recipient_email)) = lower(trim(prior.old_order_email)))
          )
        )
      RETURNING id`,
    [input.customerId, input.orderId, input.email, actor.username, input.reason,
      input.expectedCustomerEmail, input.expectedOrderEmail]);
    const deliveryIssuesResolved = resolved.rowCount ?? 0;
    const result: ContactEmailCorrectionResult = { success: true, customerId: input.customerId,
      orderId: input.orderId, email: input.email,
      unchanged: !customerChanged && !orderChanged && deliveryIssuesResolved === 0,
      ...(deliveryIssuesResolved > 0 ? { deliveryIssuesResolved } : {}) };
    await client.query(`INSERT INTO customer_order_email_corrections
      (request_id, actor_id, actor_name, customer_id, order_id, old_customer_email, old_order_email, new_email, reason, payload_hash, result)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
    [input.requestId, actor.id, actor.username, input.customerId, input.orderId, customer.email,
      order.email, input.email, input.reason, payloadHash, JSON.stringify(result)]);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (['40001', '40P01', '55P03'].includes((error as { code?: string }).code ?? '')) {
      throw conflict('Die Kontaktkorrektur ist derzeit gesperrt. Bitte erneut prüfen.');
    }
    throw error;
  } finally { client.release(); }
}
