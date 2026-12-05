import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { getPool } from './db.js';
import {readRppOrderSource,verifyRppOrderSourceAssertion} from './rppOrderSource.js';
import {readRppOrderEvents,verifyRppEventFeedAssertion} from './rppReferralService.js';

// RPP has one explicitly enabled store, not a caller-selected CRM or order API.
const STORE = '369research';
const ISSUER = '369-rpp';
const AUDIENCE = '369-wawi-rpp-read';
const MAX_ASSERTION_SECONDS = 300;
const MAX_CLOCK_SKEW_SECONDS = 15;
const inputSchema = z.object({ assertion: z.string().min(1).max(4096) }).strict();
const claimsSchema = z.object({
  iss: z.literal(ISSUER), aud: z.literal(AUDIENCE),
  sub: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  store_key: z.literal(STORE),
  email: z.string().max(320).email().refine(v => v === v.trim() && /^[\x21-\x7e]+$/.test(v)),
  email_verified_at: z.number().int().positive(),
  iat: z.number().int().positive(), exp: z.number().int().positive(),
}).strict();
type Claims = z.infer<typeof claimsSchema>;

function configuredSecrets(env: NodeJS.ProcessEnv) {
  const bearer = env.RPP_WAWI_READ_SECRET;
  const signing = env.RPP_WAWI_ASSERTION_SECRET;
  // Hex-encoded 32 random bytes; validation does not itself prove randomness.
  if (!bearer || !signing || !/^[a-f0-9]{64}$/i.test(bearer) || !/^[a-f0-9]{64}$/i.test(signing) || bearer === signing) return null;
  for (const name of ['JARVY_READ_KEY', 'JARVY_WRITE_KEY', 'WAWI_INTERNAL_KEY', 'JWT_SECRET', 'PEPGPT_OFFERS_READ_KEY', 'GUARDIAN_INVENTORY_READ_KEY', 'OPS_CONSOLE_KEY']) {
    const other = env[name];
    if (other && (bearer === other || signing === other)) return null;
  }
  return { bearer, signing };
}
function constantEqual(a: string, b: string): boolean {
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
export function verifyRppAssertion(token: string, secret: string, now = Math.floor(Date.now() / 1000)): Claims | null {
  try {
    const decoded = jwt.verify(token, secret, { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE, clockTimestamp: now, clockTolerance: MAX_CLOCK_SKEW_SECONDS });
    const result = claimsSchema.safeParse(decoded);
    if (!result.success) return null;
    const c = result.data;
    if (c.iat > now + MAX_CLOCK_SKEW_SECONDS || c.exp <= c.iat || c.exp - c.iat > MAX_ASSERTION_SECONDS || c.exp <= now || c.email_verified_at > c.iat || now - c.iat > MAX_ASSERTION_SECONDS) return null;
    return c;
  } catch { return null; }
}

type Queryable = { query: (text: string, values?: any[]) => Promise<{ rows: any[] }> };
type Client = Queryable & { release: () => void };
type Pool = { connect: () => Promise<Client> };
export type RppResult = { status: 'manual_review' } | {
  status: 'ok'; store_key: typeof STORE; currency: 'EUR'; gross_total_cents: string;
  threshold_cents: 15000; threshold_reached: boolean; eligible_order_count: string; as_of: string;
  scope: 'linked_orders_only'; admission_decision: 'manual_review';
};

/** Verified mailbox selects a single customer; only immutable RPP IDs leave WaWi. */
export async function readRppCustomerSponsor(pool: Pool, claims: Claims) {
  const client=await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout='5000ms'");
    const matches=await client.query(`SELECT id::text,email=$1 AS exact_match FROM customers
      WHERE lower(btrim(email))=lower($1) ORDER BY id LIMIT 2`,[claims.email]);
    let result: Record<string,unknown>={v:1,status:'manual_review'};
    let reviewReason=matches.rows.length>1?'multiple_customers':'mailbox_spelling';
    if(matches.rows.length===0)result={v:1,status:'unlinked'};
    if(matches.rows.length===1&&matches.rows[0].exact_match===true){
      const customerId=matches.rows[0].id;
      const conflicts=await client.query(`SELECT EXISTS(SELECT 1 FROM orders WHERE store_key=$2
        AND lower(btrim(email))=lower($1) AND customer_id::text IS DISTINCT FROM $3) AS conflict,
        EXISTS(SELECT 1 FROM orders WHERE store_key=$2 AND lower(btrim(email))=lower($1)
          AND customer_id IS NOT NULL AND customer_id::text<>$3) AS conflicting_customer`,[claims.email,STORE,customerId]);
      if(conflicts.rows[0]?.conflict===false){
        reviewReason='sponsor_unavailable';
        const referral=await client.query(`SELECT r.partner_contact_id::text AS sponsor_id,p.active
          FROM rpp_customer_referrals r LEFT JOIN rpp_partner_codes p ON p.partner_contact_id=r.partner_contact_id
          WHERE r.store_key=$1 AND r.customer_id::text=$2`,[STORE,customerId]);
        if(referral.rows.length===0)result={v:1,status:'ok',storeKey:STORE,customerId,sponsorContactId:null};
        else if(referral.rows.length===1&&referral.rows[0].active===true)
          result={v:1,status:'ok',storeKey:STORE,customerId,sponsorContactId:referral.rows[0].sponsor_id};
      } else reviewReason=conflicts.rows[0]?.conflicting_customer===false?'unlinked_historical_orders':'order_customer_conflict';
    }
    await client.query('COMMIT');
    // Operator diagnostics only: never log email, contact/customer IDs, assertions or order data.
    if(result.status==='manual_review') console.warn('rpp_customer_sponsor_review',reviewReason);
    return result;
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
  finally{client.release();}
}

/** One repeatable snapshot; email is never used to merge orders into a customer. */
export async function readRppAggregate(pool: Pool, claims: Claims): Promise<RppResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout = '5000ms'");
    const asOf = new Date().toISOString();
    // Candidate comparison catches duplicates with whitespace/case differences; actual match must be exact.
    const matches = await client.query(`SELECT id, (email = $1) AS exact_match FROM customers
      WHERE lower(btrim(email)) = lower($1) ORDER BY id LIMIT 2`, [claims.email]);
    if (matches.rows.length !== 1 || matches.rows[0].exact_match !== true) {
      await client.query('COMMIT');
      return { status: 'manual_review' };
    }
    const id = matches.rows[0].id;
    const result = await client.query(`
      SELECT
        EXISTS (SELECT 1 FROM orders o WHERE o.store_key = $2
          AND lower(btrim(o.email)) = lower($1) AND o.customer_id IS DISTINCT FROM $3) AS ambiguous_links,
        COALESCE(bool_or(
          o.status::text <> 'storniert' AND o.cancelled_at IS NULL AND (
            (o.status::text IN ('versendet','zugestellt') AND (o.paid_at IS NULL OR o.shipped_at IS NULL)) OR
            (o.paid_at IS NOT NULL AND o.shipped_at IS NOT NULL AND o.status::text NOT IN ('versendet','zugestellt')) OR
            (o.shipped_at IS NOT NULL AND o.paid_at IS NULL) OR
            o.total IS NULL OR o.subtotal IS NULL OR o.discount IS NULL OR o.shipping IS NULL OR
            o.total::text IN ('NaN','Infinity','-Infinity') OR o.total < 0 OR
            o.subtotal::text IN ('NaN','Infinity','-Infinity') OR o.discount::text IN ('NaN','Infinity','-Infinity') OR o.shipping::text IN ('NaN','Infinity','-Infinity') OR
            o.subtotal < 0 OR o.discount < 0 OR o.shipping < 0 OR o.total <> o.subtotal - o.discount + o.shipping
          )
        ), false) AS inconsistent,
        (COALESCE(sum(o.total) FILTER (WHERE o.status::text IN ('versendet','zugestellt') AND o.cancelled_at IS NULL
          AND o.paid_at IS NOT NULL AND o.shipped_at IS NOT NULL AND o.total > 0), 0) * 100)::numeric(30,0)::text AS cents,
        count(*) FILTER (WHERE o.status::text IN ('versendet','zugestellt') AND o.cancelled_at IS NULL
          AND o.paid_at IS NOT NULL AND o.shipped_at IS NOT NULL AND o.total > 0)::text AS order_count
      FROM orders o WHERE o.customer_id = $3 AND o.store_key = $2`, [claims.email, STORE, id]);
    const row = result.rows[0];
    await client.query('COMMIT');
    if (!row || row.ambiguous_links || row.inconsistent || !/^\d+$/.test(row.cents) || !/^\d+$/.test(row.order_count)) return { status: 'manual_review' };
    return { status: 'ok', store_key: STORE, currency: 'EUR', gross_total_cents: row.cents,
      threshold_cents: 15000, threshold_reached: BigInt(row.cents) >= 15000n, eligible_order_count: row.order_count,
      scope: 'linked_orders_only', admission_decision: 'manual_review', as_of: asOf };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

export function createRppReadRouter(options: { getPool?: () => Promise<Pool | null>; env?: NodeJS.ProcessEnv; limit?: number } = {}) {
  const router = Router();
  const env = options.env ?? process.env;
  const getReadPool = options.getPool ?? (getPool as () => Promise<Pool | null>);
  // Both limits are local to each process; edge/distributed enforcement is required for multiple replicas.
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); res.set('Pragma', 'no-cache'); next(); });
  router.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false, message: { error: 'rate_limited' } }));
  router.use((req, res, next) => {
    const secrets = configuredSecrets(env);
    if (!secrets) { res.status(503).json({ error: 'rpp_not_configured' }); return; }
    if (req.get('origin')) { res.status(403).json({ error: 'server_to_server_only' }); return; }
    const auth = req.get('authorization');
    if (!auth?.startsWith('Bearer ') || !constantEqual(auth.slice(7), secrets.bearer)) { res.status(401).json({ error: 'unauthorized' }); return; }
    if (req.method !== 'POST' || !['/aggregate','/order-source','/event-feed','/customer-sponsor'].includes(req.path)) { res.status(405).json({ error: 'rpp_read_only' }); return; }
    if (Object.keys(req.query).length) { res.status(400).json({ error: 'invalid_request' }); return; }
    next();
  });
  router.use(rateLimit({ windowMs: 60_000, limit: options.limit ?? 30, keyGenerator: () => 'rpp-authenticated', standardHeaders: true, legacyHeaders: false, message: { error: 'rate_limited' } }));
  router.post('/customer-sponsor',async(req,res)=>{
    const body=inputSchema.safeParse(req.body);if(!body.success){res.status(400).json({error:'invalid_request'});return;}
    const claims=verifyRppAssertion(body.data.assertion,configuredSecrets(env)!.signing);
    if(!claims){res.status(401).json({error:'invalid_assertion'});return;}
    try{
      const pool=await getReadPool();if(!pool){res.status(503).json({error:'wawi_unavailable'});return;}
      res.status(200).json(await readRppCustomerSponsor(pool,claims));
    }catch{res.status(503).json({error:'wawi_unavailable'});}
  });
  router.post('/order-source',async(req,res)=>{
    const body=inputSchema.safeParse(req.body);if(!body.success){res.status(400).json({error:'invalid_request'});return;}
    const claims=verifyRppOrderSourceAssertion(body.data.assertion,configuredSecrets(env)!.signing);
    if(!claims){res.status(401).json({error:'invalid_assertion'});return;}
    try{
      const pool=await getReadPool();if(!pool){res.status(503).json({error:'wawi_unavailable'});return;}
      res.status(200).json(await readRppOrderSource(pool,claims));
    }catch{res.status(503).json({error:'wawi_unavailable'});}
  });
  router.post('/event-feed',async(req,res)=>{
    const body=inputSchema.safeParse(req.body);if(!body.success){res.status(400).json({error:'invalid_request'});return;}
    const claims=verifyRppEventFeedAssertion(body.data.assertion,configuredSecrets(env)!.signing);
    if(!claims){res.status(401).json({error:'invalid_assertion'});return;}
    try{
      const pool=await getReadPool();if(!pool){res.status(503).json({error:'wawi_unavailable'});return;}
      res.status(200).json(await readRppOrderEvents(pool,claims));
    }catch{res.status(503).json({error:'wawi_unavailable'});}
  });
  router.post('/aggregate', async (req, res) => {
    const body = inputSchema.safeParse(req.body);
    if (!body.success) { res.status(400).json({ error: 'invalid_request' }); return; }
    const secrets = configuredSecrets(env)!;
    const claims = verifyRppAssertion(body.data.assertion, secrets.signing);
    if (!claims) { res.status(401).json({ error: 'invalid_assertion' }); return; }
    // No currency column exists. An explicit operator attestation is required, never a silent EUR assumption.
    if (env.RPP_WAWI_369RESEARCH_EUR_GROSS_CONFIRMED !== 'true') { res.status(503).json({ error: 'store_currency_not_confirmed' }); return; }
    try {
      const pool = await getReadPool();
      if (!pool) { res.status(503).json({ error: 'wawi_unavailable' }); return; }
      const result = await readRppAggregate(pool, claims);
      res.status(200).json(result);
    } catch { res.status(503).json({ error: 'wawi_unavailable' }); }
  });
  return router;
}
export const rppReadRouter = createRppReadRouter();
