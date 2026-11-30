import { readFileSync } from 'node:fs';
import { getPool } from './db.js';

/** Explicit owner-authorized account change; never called by a read/API route. */
export async function applyManuelPartnerBenefitBlock(): Promise<void> {
  const pool = await getPool();
  if (!pool) throw Error('partner_benefit_block_database_unavailable');
  const sql = readFileSync(new URL('../drizzle/migrations/0040_manuel_partner_benefit_block.sql', import.meta.url), 'utf8');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='2000ms'");
    await client.query("SET LOCAL statement_timeout='5000ms'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('369:partner-benefit-block:20261130'))");
    await client.query(sql);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
