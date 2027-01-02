import jwt from "jsonwebtoken";
import { z } from "zod";
import { sql } from "drizzle-orm";

export const RPP_REFERRAL_SYNC_AUDIENCE = "369-wawi-rpp-referral-sync-v1";
export const RPP_EVENT_FEED_AUDIENCE = "369-wawi-rpp-event-feed-v1";
const CODE = /^RPP-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/;
const uuid = z.string().uuid();

const syncClaimsSchema = z.object({
  iss: z.literal("369-rpp"),
  aud: z.literal(RPP_REFERRAL_SYNC_AUDIENCE),
  sub: z.literal("rpp-partner-sync-v1"),
  store_key: z.literal("369research"),
  partner_contact_id: uuid,
  sponsor_contact_id: uuid.nullable(),
  referral_code: z.string().regex(CODE),
  route_key: z.literal("369-research"),
  iat: z.number().int().positive(),
  exp: z.number().int().positive(),
}).strict();
export type RppReferralSyncClaims = z.infer<typeof syncClaimsSchema>;

const feedClaimsSchema = z.object({
  iss: z.literal("369-rpp"),
  aud: z.literal(RPP_EVENT_FEED_AUDIENCE),
  sub: z.literal("rpp-order-feed-v1"),
  store_key: z.literal("369research"),
  cursor: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(100),
  iat: z.number().int().positive(),
  exp: z.number().int().positive(),
}).strict();
export type RppEventFeedClaims = z.infer<typeof feedClaimsSchema>;

function verify<T>(token: string, secret: string, audience: string, schema: z.ZodType<T>, now: number): T | null {
  try {
    const parsed = schema.safeParse(jwt.verify(token, secret, {
      algorithms: ["HS256"], issuer: "369-rpp", audience, clockTimestamp: now,
    }));
    if (!parsed.success) return null;
    const claims = parsed.data as T & { iat: number; exp: number };
    if (claims.iat > now + 15 || claims.exp <= claims.iat || claims.exp - claims.iat > 60 || claims.exp <= now || now - claims.iat > 60) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

export function verifyRppReferralSyncAssertion(token: string, secret: string, now = Math.floor(Date.now() / 1000)) {
  return verify(token, secret, RPP_REFERRAL_SYNC_AUDIENCE, syncClaimsSchema, now);
}

export function verifyRppEventFeedAssertion(token: string, secret: string, now = Math.floor(Date.now() / 1000)) {
  return verify(token, secret, RPP_EVENT_FEED_AUDIENCE, feedClaimsSchema, now);
}

type RawClient = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }>;
  release?: () => void;
};
type RawPool = { connect: () => Promise<RawClient> };
type Executor = { execute: (query: any) => Promise<any> };

function resultRows<T = any>(result: any): T[] {
  return Array.isArray(result) ? result : Array.isArray(result?.rows) ? result.rows : [];
}

export async function syncRppPartner(pool: RawPool, claims: RppReferralSyncClaims) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL SERIALIZABLE");
    await client.query("SET LOCAL statement_timeout='5000ms'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `rpp-partner:${claims.partner_contact_id}`,
    ]);
    const existing = await client.query(
      `SELECT partner_contact_id::text,code,route_key,sponsor_contact_id::text,active
       FROM rpp_partner_codes
       WHERE partner_contact_id=$1 OR upper(code)=upper($2)
       ORDER BY partner_contact_id=$1 DESC FOR UPDATE`,
      [claims.partner_contact_id, claims.referral_code],
    );
    for (const row of existing.rows) {
      if (row.partner_contact_id !== claims.partner_contact_id
        || row.code !== claims.referral_code
        || row.route_key !== claims.route_key
        || (row.sponsor_contact_id ?? null) !== claims.sponsor_contact_id) {
        throw new Error("RPP_PARTNER_IDENTITY_CONFLICT");
      }
    }
    if (existing.rows.length === 0) {
      await client.query(
        `INSERT INTO rpp_partner_codes(partner_contact_id,code,route_key,sponsor_contact_id)
         VALUES($1,$2,$3,$4)`,
        [claims.partner_contact_id, claims.referral_code, claims.route_key, claims.sponsor_contact_id],
      );
    } else if (!existing.rows[0].active) {
      throw new Error("RPP_PARTNER_INACTIVE");
    }
    await client.query("COMMIT");
    return { v: 1 as const, status: "ready" as const, partnerContactId: claims.partner_contact_id, code: claims.referral_code };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release?.();
  }
}

export type ResolvedRppReferralCode = {
  partnerContactId: string;
  sponsorContactId: string | null;
  code: string;
  routeKey: string;
};

export async function resolveRppReferralCode(db: Executor, rawCode: string): Promise<ResolvedRppReferralCode | null> {
  const code = rawCode.trim().toUpperCase();
  if (!CODE.test(code)) return null;
  const rows = resultRows(await db.execute(sql`
    SELECT partner_contact_id::text AS "partnerContactId",
      sponsor_contact_id::text AS "sponsorContactId",
      code,route_key AS "routeKey"
    FROM rpp_partner_codes
    WHERE upper(code)=${code} AND active=true
    LIMIT 1
  `));
  return rows.length === 1 ? rows[0] as ResolvedRppReferralCode : null;
}

export type RppPublicPromo = {
  valid: true;
  reason: null;
  discountPercent: 10;
  fixedAmount: 0;
  discountType: "percent";
  description: "RPP Neukundenempfehlung";
  isOrderIssuedCode: false;
};

export async function resolveRppPublicPromo(db: Executor, rawCode: string): Promise<RppPublicPromo | null> {
  const referral = await resolveRppReferralCode(db, rawCode);
  if (!referral) return null;
  return {
    valid: true,
    reason: null,
    discountPercent: 10,
    fixedAmount: 0,
    discountType: "percent",
    description: "RPP Neukundenempfehlung",
    isOrderIssuedCode: false,
  };
}

/** Existing assignments are authoritative, including when another code is presented.
 * This read does not bind or overwrite a customer; new bindings are rechecked in
 * the order transaction by bindRppReferralInTransaction.
 */
export async function readRppCheckoutEligibility(db: Executor, customerId:number|null):Promise<'new'|'assigned'|'existing'> {
  if(customerId===null)return 'new';
  if(!Number.isSafeInteger(customerId)||customerId<=0)throw Error('RPP_KUNDENIDENTITAET_UNGEKLAERT');
  const rows=resultRows(await db.execute(sql`SELECT
    EXISTS(SELECT 1 FROM rpp_customer_referrals WHERE store_key='369research' AND customer_id=${customerId}) AS assigned,
    EXISTS(SELECT 1 FROM orders WHERE store_key='369research' AND customer_id=${customerId} AND status::text<>'storniert' AND cancelled_at IS NULL) AS ordered`));
  if(rows[0]?.assigned===true)return 'assigned';
  if(rows[0]?.ordered===true)return 'existing';
  return 'new';
}

export async function assertRppNewCustomerPreflight(
  db: Executor,
  customerId: number | null,
): Promise<void> {
  if (customerId === null) return;
  const rows = resultRows(await db.execute(sql`
    SELECT
      EXISTS(SELECT 1 FROM rpp_customer_referrals
        WHERE store_key='369research' AND customer_id=${customerId}) AS assigned,
      EXISTS(SELECT 1 FROM orders
        WHERE store_key='369research' AND customer_id=${customerId}
          AND status::text<>'storniert' AND cancelled_at IS NULL) AS ordered
  `));
  if (rows[0]?.assigned) throw new Error("RPP_ZUORDNUNG_BESTEHT");
  if (rows[0]?.ordered) throw new Error("RPP_NEUKUNDENRABATT_NICHT_VERFUEGBAR");
}

export async function bindRppReferralInTransaction(
  tx: Executor,
  input: { customerId: number; orderId: string; referral: ResolvedRppReferralCode; welcomeDiscountApplied?: boolean },
): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`rpp-customer:${input.customerId}`},0))`);
  const partner = resultRows(await tx.execute(sql`
    SELECT partner_contact_id::text AS id,code,active
    FROM rpp_partner_codes
    WHERE partner_contact_id=${input.referral.partnerContactId}::uuid
    FOR SHARE
  `));
  if (partner.length !== 1 || !partner[0].active || partner[0].code !== input.referral.code) {
    throw new Error("RPP_CODE_UNGUELTIG");
  }
  const current = resultRows(await tx.execute(sql`
    SELECT partner_contact_id::text AS "partnerContactId",first_order_id AS "firstOrderId"
    FROM rpp_customer_referrals
    WHERE store_key='369research' AND customer_id=${input.customerId}
    FOR SHARE
  `));
  if (current.length) {
    if (input.welcomeDiscountApplied === false) {
      // The immutable original partner wins, even when a different code is supplied.
      await tx.execute(sql`SELECT rpp_record_order_event(${input.orderId})`);
      return;
    }
    if (current[0].partnerContactId !== input.referral.partnerContactId) throw new Error("RPP_ZUORDNUNG_BESTEHT");
    if (current[0].firstOrderId !== input.orderId) throw new Error("RPP_NEUKUNDENRABATT_NICHT_VERFUEGBAR");
    return;
  }
  const prior = resultRows(await tx.execute(sql`
    SELECT 1 FROM orders
    WHERE store_key='369research' AND customer_id=${input.customerId}
      AND order_id<>${input.orderId}
      AND status::text<>'storniert' AND cancelled_at IS NULL
    LIMIT 1 FOR SHARE
  `));
  if (prior.length && input.welcomeDiscountApplied !== false) throw new Error("RPP_NEUKUNDENRABATT_NICHT_VERFUEGBAR");
  await tx.execute(sql`
    INSERT INTO rpp_customer_referrals(
      store_key,customer_id,partner_contact_id,first_order_id,referral_code_snapshot
    ) VALUES(
      '369research',${input.customerId},${input.referral.partnerContactId}::uuid,
      ${input.orderId},${input.referral.code}
    )
  `);
  await tx.execute(sql`SELECT rpp_record_order_event(${input.orderId})`);
}

export async function readRppOrderEvents(pool: RawPool, claims: RppEventFeedClaims) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout='5000ms'");
    const result = await client.query(
      `SELECT e.event_id::text AS "eventId",e.order_id AS "orderId",
        e.customer_id::text AS "customerId",e.partner_contact_id::text AS "partnerContactId",
        e.order_status AS "orderStatus",e.order_updated_at AS "orderUpdatedAt",e.created_at AS "createdAt"
       FROM rpp_order_events e
       JOIN orders o ON o.order_id=e.order_id AND o.store_key=e.store_key
       JOIN rpp_customer_referrals r ON r.store_key=e.store_key AND r.customer_id=e.customer_id AND r.partner_contact_id=e.partner_contact_id
       JOIN orders first_order ON first_order.order_id=r.first_order_id AND first_order.store_key=r.store_key
       WHERE e.store_key=$1 AND e.event_id>$2 AND o.id>=first_order.id
       ORDER BY e.event_id
       LIMIT $3`,
      [claims.store_key, claims.cursor, claims.limit],
    );
    await client.query("COMMIT");
    const events = result.rows.map(row => ({
      ...row,
      orderUpdatedAt: row.orderUpdatedAt instanceof Date ? row.orderUpdatedAt.toISOString() : row.orderUpdatedAt,
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
    }));
    return {
      v: 1 as const,
      status: "ok" as const,
      events,
      nextCursor: events.length ? events[events.length - 1].eventId : String(claims.cursor),
      hasMore: events.length === claims.limit,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release?.();
  }
}
