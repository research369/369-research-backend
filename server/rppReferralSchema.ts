import { readFile } from "node:fs/promises";
import { getPool } from "./db.js";

let ready = false;
let pending: Promise<void> | null = null;

export function isRppReferralSchemaReady(): boolean {
  return ready;
}

export async function ensureRppReferralSchema(): Promise<void> {
  if (ready) return;
  if (pending) return pending;
  pending = (async () => {
    const pool = await getPool();
    if (!pool) throw new Error("Database not available");
    const sql = await readFile(
      new URL("../drizzle/migrations/rpp_0042_referral_feed.sql", import.meta.url),
      "utf8",
    );
    const client = await pool.connect();
    try {
      await client.query("SELECT pg_advisory_lock(hashtext($1))", ["rpp-referral-feed-v1"]);
      await client.query(sql);
      const check = await client.query(`
        SELECT
          to_regclass('public.rpp_partner_codes') IS NOT NULL AS partner_codes,
          to_regclass('public.rpp_customer_referrals') IS NOT NULL AS referrals,
          to_regclass('public.rpp_order_events') IS NOT NULL AS events,
          to_regprocedure('public.rpp_record_order_event(text)') IS NOT NULL AS recorder
      `);
      const row = check.rows[0];
      if (!row?.partner_codes || !row?.referrals || !row?.events || !row?.recorder) {
        throw new Error("RPP referral schema incomplete");
      }
      ready = true;
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", ["rpp-referral-feed-v1"]).catch(() => {});
      client.release();
    }
  })();
  try {
    await pending;
  } finally {
    pending = null;
  }
}
