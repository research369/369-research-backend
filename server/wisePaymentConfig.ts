import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { getPool } from './db.js';

const PURPOSE = '369:wise-payment-api:read-token:v1';
const PROFILE_ID = 82107617;
const BALANCE_ID = 146183881;
const TARGET_ACCOUNT_ID = 1316379192;
const AUTHORIZATION = '2026-12-02 Pakko authorized automatic Wise order reconciliation and approved the payment receipt. Extended 2026-12-04 by Pakko to explicit manual review (confirm/reject/reassign) of current unresolved Wise ledger entries, preserving every financial/source guard and excluding completed activation history. This grant permits only Wise token configuration, enable/disable, status and guarded manual review; no arbitrary order/payment amounts, refunds, payouts, users or general settings.';
let schemaReady = false;

function credentialKey(secret = process.env.WISE_CREDENTIAL_KEY ?? process.env.JWT_SECRET): Buffer {
  if (!secret || Buffer.byteLength(secret, 'utf8') < 32 || /dev-secret|change.?me|fallback/i.test(secret) || /^(.)\1+$/.test(secret)) throw Error('WISE_CREDENTIAL_KEY_UNAVAILABLE');
  return Buffer.from(hkdfSync('sha256', secret, '369:wise-payment-api:hkdf-salt:v1', PURPOSE, 32));
}
export function encryptWiseToken(token: string, secret?: string): string {
  if (!token || token.length < 10 || token.length > 4096 || /[\r\n]/.test(token) || token.startsWith('mtr_fake_')) throw Error('WISE_TOKEN_INVALID');
  const key = credentialKey(secret);
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(`${PURPOSE}:${PROFILE_ID}:${BALANCE_ID}`));
    const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ciphertext.toString('base64url')].join('.');
  } finally { key.fill(0); }
}
export function decryptWiseToken(payload: string, secret?: string): string {
  const key = credentialKey(secret);
  try {
    const fields = payload.split('.');
    if (fields.length !== 4 || fields[0] !== 'v1' || fields.slice(1).some(value => !/^[A-Za-z0-9_-]+$/.test(value))) throw Error();
    const [, ivText, tagText, ciphertextText] = fields;
    const iv = Buffer.from(ivText, 'base64url');
    const tag = Buffer.from(tagText, 'base64url');
    const ciphertext = Buffer.from(ciphertextText, 'base64url');
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length < 10 || ciphertext.length > 4096) throw Error();
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(`${PURPOSE}:${PROFILE_ID}:${BALANCE_ID}`));
    decipher.setAuthTag(tag);
    const clear = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    try { return clear.toString('utf8'); } finally { clear.fill(0); }
  } catch { throw Error('WISE_CREDENTIAL_UNAVAILABLE'); }
  finally { key.fill(0); }
}

export async function ensureWiseConfigSchema(): Promise<void> {
  if (schemaReady) return;
  const pool = await getPool();
  if (!pool) throw Error('WISE_CONFIG_DATABASE_UNAVAILABLE');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='500ms'; SET LOCAL statement_timeout='3000ms'");
    await client.query(`CREATE TABLE IF NOT EXISTS wise_api_credentials (
      id smallint PRIMARY KEY CHECK(id=1), ciphertext text NOT NULL,
      updated_by varchar(100) NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
    ); CREATE TABLE IF NOT EXISTS wise_setup_account_grants (
      user_id integer PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
      username varchar(100) NOT NULL, required_role varchar(40) NOT NULL,
      grant_reason text NOT NULL, granted_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz
    ); REVOKE ALL ON wise_api_credentials, wise_setup_account_grants FROM PUBLIC`);
    await client.query(`INSERT INTO wise_setup_account_grants(user_id,username,required_role,grant_reason)
      SELECT id,username,role::text,$1 FROM users WHERE id=2 AND username='product_manager' AND role::text='product_manager'
      ON CONFLICT(user_id) DO NOTHING`, [AUTHORIZATION]);
    await client.query('COMMIT');
    schemaReady = true;
  } catch {
    await client.query('ROLLBACK').catch(() => {});
    throw Error('WISE_CONFIG_DATABASE_UNAVAILABLE');
  } finally { client.release(); }
}
export type WiseSetupPrincipal = { id: number; username: string; role: string } | null;
export async function assertWiseSetupPrincipal(user: WiseSetupPrincipal): Promise<void> {
  if (!user) throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Bitte anmelden' });
  if (user.role === 'admin') return;
  if (user.id !== 2 || user.username !== 'product_manager' || user.role !== 'product_manager') throw new TRPCError({ code: 'FORBIDDEN', message: 'Keine Wise-Konfigurationsberechtigung' });
  try {
    await ensureWiseConfigSchema();
    const pool = await getPool();
    if (!pool) throw Error();
    const result = await pool.query(`SELECT 1 FROM wise_setup_account_grants g JOIN users u ON u.id=g.user_id
      WHERE g.user_id=$1 AND g.username=$2 AND g.required_role=$3 AND g.revoked_at IS NULL
      AND u.username=g.username AND u.role::text=g.required_role`, [user.id, user.username, user.role]);
    if (result.rows.length === 1) return;
  } catch { throw new TRPCError({ code: 'FORBIDDEN', message: 'Wise-Konfigurationsberechtigung nicht verfügbar' }); }
  throw new TRPCError({ code: 'FORBIDDEN', message: 'Keine Wise-Konfigurationsberechtigung' });
}

export async function validateWiseReadToken(token: string, request: typeof fetch = fetch): Promise<void> {
  if (!token || token.startsWith('mtr_fake_') || /[\r\n]/.test(token) || token.length > 4096) throw Error('WISE_TOKEN_INVALID');
  async function get(path: string): Promise<any> {
    try {
      const response = await request(`https://api.wise.com/2026Q4${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000), redirect: 'error' });
      if (!response.ok) throw Error();
      return await response.json();
    } catch { throw Error('WISE_READ_ACCESS_NOT_CONFIRMED'); }
  }
  const profiles = await get('/profiles');
  if (!Array.isArray(profiles) || !profiles.some(p => p.id === PROFILE_ID && String(p.type).toUpperCase() === 'BUSINESS')) throw Error('WISE_PROFILE_NOT_CONFIRMED');
  const recipient = await get(`/accounts/${TARGET_ACCOUNT_ID}`);
  const details = recipient?.details;
  if (recipient?.profileId !== PROFILE_ID || recipient?.type !== 'Balance' || recipient?.isInternal !== true || recipient?.ownedByCustomer !== true || recipient?.currency !== 'EUR' ||
      String(details?.balanceId) !== String(BALANCE_ID) || String(details?.targetProfile) !== String(PROFILE_ID)) throw Error('WISE_TARGET_NOT_CONFIRMED');
  const transfers = await get(`/transfers?profile=${PROFILE_ID}&limit=1&offset=0`);
  if (!Array.isArray(transfers)) throw Error('WISE_TRANSFER_ACCESS_NOT_CONFIRMED');
}
export async function saveWiseApiToken(token: string, actor: string): Promise<void> {
  await validateWiseReadToken(token);
  const ciphertext = encryptWiseToken(token);
  await ensureWiseConfigSchema();
  const pool = await getPool();
  if (!pool) throw Error('WISE_CONFIG_DATABASE_UNAVAILABLE');
  await pool.query(`INSERT INTO wise_api_credentials(id,ciphertext,updated_by) VALUES(1,$1,$2)
    ON CONFLICT(id) DO UPDATE SET ciphertext=EXCLUDED.ciphertext,updated_by=EXCLUDED.updated_by,updated_at=now()`, [ciphertext, actor.slice(0, 100)]);
}
export async function getWiseApiTokenForWorker(): Promise<string | null> {
  if (process.env.WISE_API_TOKEN) return process.env.WISE_API_TOKEN;
  const pool = await getPool();
  if (!pool) return null;
  try {
    const result = await pool.query('SELECT ciphertext FROM wise_api_credentials WHERE id=1');
    return result.rows[0] ? decryptWiseToken(result.rows[0].ciphertext) : null;
  } catch (error: any) {
    if (error?.code === '42P01') return null;
    throw Error('WISE_CREDENTIAL_UNAVAILABLE');
  }
}
export async function getWiseCredentialStatus(): Promise<{ configured: boolean; source: 'environment' | 'encrypted_database' | 'none' }> {
  const token = await getWiseApiTokenForWorker();
  return { configured: !!token, source: process.env.WISE_API_TOKEN ? 'environment' : token ? 'encrypted_database' : 'none' };
}
