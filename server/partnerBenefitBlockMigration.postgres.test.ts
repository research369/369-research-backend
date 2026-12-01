import assert from 'node:assert/strict';
import test, { before, after, beforeEach, mock } from 'node:test';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { ENV } from './env.js';
import { getPool, closeDb } from './db.js';
import { ensureAccountSecuritySchema } from './accountSecuritySchema.js';
import { applyManuelPartnerBenefitBlock } from './partnerBenefitBlockMigration.js';

const socket = process.env.PARTNER_BENEFIT_BLOCK_TEST_PG_SOCKET;
if (!socket?.startsWith('/tmp/369-partner-benefit-block.') || !socket.endsWith('/socket')
  || process.env.DATABASE_URL || process.env.RAILWAY_DB_URL || process.env.DOTENV_CONFIG_PATH !== '/dev/null'
  || process.env.PARTNER_BENEFIT_BLOCK_TEST_SANITIZED !== '1') throw Error('DEDICATED_UNIX_FIXTURE_REQUIRED');
const key = '20261130_manuel_partner_benefit_block';
// The exact email is an authorization identity fixture ONLY, never a notification destination.
let pool: any, externalCalls = 0;
before(async () => {
  const fail = () => { externalCalls++; throw Error('NONFIXTURE_NETWORK_FORBIDDEN'); };
  mock.method(globalThis, 'fetch', fail as any);
  mock.method(http, 'request', fail as any); mock.method(http, 'get', fail as any);
  mock.method(https, 'request', fail as any); mock.method(https, 'get', fail as any);
  const connect = net.Socket.prototype.connect;
  mock.method(net.Socket.prototype, 'connect', function (this: net.Socket, ...args: any[]) {
    const first = args[0]; const options = Array.isArray(first) ? first[0] : first;
    const path = typeof options === 'string' ? options : options?.path;
    if (path !== `${socket}/.s.PGSQL.55469`) return fail();
    return (connect as any).apply(this, args);
  });
  await closeDb();
  ENV.databaseUrl = `postgresql://benefit_block_local@localhost:55469/postgres?host=${encodeURIComponent(socket!)}`;
  ENV.resendApiKey = ''; pool = await getPool();
  await ensureAccountSecuritySchema();
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name IN ('partners','kwk_accounts') AND column_name='session_version'")).rows[0].n, 2);
  // Actual migration creates its tables before any id=9 fixture exists: safe fresh-db no-op.
  await applyManuelPartnerBenefitBlock();
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM partner_benefit_block_receipts')).rows[0].n, 0);
});
beforeEach(async () => {
  await pool.query(`TRUNCATE partner_benefit_block_receipts,partner_benefit_blocks,partner_transactions,kwk_ledger,orders,users,partner_codes,partners,kwk_accounts,partner_programs RESTART IDENTITY CASCADE;
    INSERT INTO partner_programs(key,label,customer_discount_policy,commission_policy,settlement_method,allow_self_order_credit,active)
      VALUES('partner','Partner','first_paid_code_use','first_paid_code_order','shop_credit',true,true);
    INSERT INTO partners(id,name,email,phone,code,partner_number,program_key,credit_balance,is_active,session_version,password_hash,notes)
      VALUES(9,'Manuel Moser','manuel.moser@mail.ch','+41 (79) 123 45 67','ENERGIE','P-1225','partner',-12.95,1,7,'UNCHANGED_HASH','UNCHANGED_NOTES'),
            (9001,'Unrelated fixture','other@fixture.invalid','111','OTHER10','P-9001','partner',12.34,1,3,'OTHER_HASH','OTHER_NOTES');
    INSERT INTO partner_codes(id,partner_id,display_code,code_normalized,is_active,commission_percent,customer_discount_percent)
      VALUES(1,9,'ENERGIE','ENERGIE',true,10,10),(2,9,'ENERGIE-RETIRED','ENERGIE-RETIRED',false,10,10),(3,9001,'OTHER10','OTHER10',true,5,3);
    INSERT INTO kwk_accounts(id,kwk_number,referral_code,name,email,phone,password_hash,status,session_version,credit_available,credit_pending,credit_redeemed,deleted_at)
      VALUES(1,'KWK-1','KWK-1','Linked fixture','manuel.moser@mail.ch','1','KWK_HASH','aktiv',4,7.89,2.34,5.67,NULL),
            (2,'KWK-2','KWK-2','Unrelated fixture','kwk@fixture.invalid','2','OTHER_KWK_HASH','aktiv',8,12.34,3.21,1.23,NULL),
            (3,'KWK-3','KWK-3','Deleted fixture',' MANUEL.MOSER@MAIL.CH ','3','DELETED_HASH','deaktiviert',11,4.56,0,0,'2026-01-01');
    INSERT INTO users(id,username,password_hash,role) VALUES(1,'synthetic-admin','USER_HASH','admin');
    INSERT INTO orders(order_id,first_name,last_name,email,phone,street,house_number,zip,city,country,subtotal,shipping,shipping_country,total,payment_method,partner_source_id,partner_code,credit_used,order_date)
      VALUES('FIXTURE-HISTORICAL','Synthetic','Only','history@fixture.invalid','0','Test','1','00000','Fixture','Deutschland',100,0,'DE',87.05,'SEPA',9,'ENERGIE',12.95,'2026-10-01');
    INSERT INTO partner_transactions(partner_id,order_id,type,amount,balance_after,status)
      VALUES(9,'FIXTURE-HISTORICAL','provision',10,10,'normal'),
            (9,'FIXTURE-HISTORICAL','einloesung',-22.95,-12.95,'normal'),
            (9001,'FIXTURE-HISTORICAL','provision',12.34,12.34,'normal');
    INSERT INTO kwk_ledger(kwk_id,order_id,type,amount,status)
      VALUES(1,'FIXTURE-HISTORICAL','credit_released',7.89,'confirmed'),(2,'FIXTURE-HISTORICAL','credit_released',12.34,'confirmed');`);
});
after(async () => { assert.equal(externalCalls, 0); await closeDb(); ENV.databaseUrl = ''; mock.restoreAll(); });
const rows = async (table: string) => (await pool.query(`SELECT * FROM ${table} ORDER BY ${table === 'partner_benefit_blocks' ? 'partner_id' : table === 'partner_benefit_block_receipts' ? 'migration_key' : 'id'}`)).rows;
const snapshot = async () => {
  const result: Record<string, any> = {};
  for (const table of ['partners','partner_codes','kwk_accounts','partner_transactions','kwk_ledger','orders','users','partner_benefit_blocks','partner_benefit_block_receipts']) result[table] = await rows(table);
  return result;
};
const omit = (row: any, fields: string[]) => Object.fromEntries(Object.entries(row).filter(([key]) => !fields.includes(key)));

test('blocks only the authorized partner and linked live KWK; preserves negative balance, all ledger rows, orders, users and unrelated identities', async () => {
  const before = await snapshot();
  await applyManuelPartnerBenefitBlock();
  const after = await snapshot();
  assert.equal(after.partners[0].is_active, 0); assert.equal(after.partners[0].session_version, 8);
  assert.equal(Number(after.partners[0].credit_balance), -12.95);
  assert.deepEqual(omit(after.partners[0], ['is_active','session_version','updated_at']), omit(before.partners[0], ['is_active','session_version','updated_at']));
  assert.deepEqual(after.partners[1], before.partners[1]);
  assert.deepEqual(after.partner_codes.filter((r: any) => r.partner_id === 9).map((r: any) => r.is_active), [false,false]);
  assert.deepEqual(omit(after.partner_codes[0], ['is_active','updated_at']), omit(before.partner_codes[0], ['is_active','updated_at']));
  assert.deepEqual(after.partner_codes[1], before.partner_codes[1]);
  assert.deepEqual(after.partner_codes[2], before.partner_codes[2]);
  assert.equal(after.kwk_accounts[0].status, 'gesperrt'); assert.equal(after.kwk_accounts[0].session_version, 5);
  assert.deepEqual(omit(after.kwk_accounts[0], ['status','session_version','updated_at']), omit(before.kwk_accounts[0], ['status','session_version','updated_at']));
  assert.deepEqual(after.kwk_accounts.slice(1), before.kwk_accounts.slice(1));
  for (const table of ['partner_transactions','kwk_ledger','orders','users']) assert.deepEqual(after[table], before[table], `${table} must stay immutable`);
  assert.equal(after.partner_benefit_blocks.length, 1);
  const block = after.partner_benefit_blocks[0];
  assert.equal(block.partner_id, 9); assert.equal(block.customer_email, 'manuel.moser@mail.ch');
  assert.equal(block.customer_phone, '41791234567'); assert(block.created_at instanceof Date); assert(block.reason.includes('Pakko 2026-11-30'));
  assert.equal(after.partner_benefit_block_receipts.length, 1);
  const receipt = after.partner_benefit_block_receipts[0];
  assert.equal(receipt.migration_key, key); assert.equal(receipt.partner_id, 9); assert(receipt.applied_at instanceof Date);
  assert.deepEqual(receipt.before_state.partner, {id:9,isActive:1,sessionVersion:7,creditBalance:-12.95});
  assert.deepEqual(receipt.after_state.partner, {id:9,isActive:0,sessionVersion:8,creditBalance:-12.95});
  assert.deepEqual(receipt.before_state.codes, [{id:1,code:'ENERGIE',isActive:true},{id:2,code:'ENERGIE-RETIRED',isActive:false}]);
  assert.deepEqual(receipt.after_state.codes, [{id:1,code:'ENERGIE',isActive:false},{id:2,code:'ENERGIE-RETIRED',isActive:false}]);
  assert.deepEqual(receipt.before_state.kwkAccounts, [{id:1,status:'aktiv',sessionVersion:4}]);
  assert.deepEqual(receipt.after_state.kwkAccounts, [{id:1,status:'gesperrt',sessionVersion:5}]);
});

test('restart replay is a complete no-op with no second session-version increment', async () => {
  await applyManuelPartnerBenefitBlock(); const before = await snapshot();
  await closeDb(); pool = await getPool();
  await applyManuelPartnerBenefitBlock(); await applyManuelPartnerBenefitBlock();
  assert.deepEqual(await snapshot(), before);
});

test('no id=9 is a safe no-op, including unrelated rows and empty receipts', async () => {
  await pool.query('DELETE FROM partner_transactions WHERE partner_id=9; DELETE FROM partner_codes WHERE partner_id=9; DELETE FROM partners WHERE id=9');
  const before = await snapshot(); await applyManuelPartnerBenefitBlock();
  assert.deepEqual(await snapshot(), before);
});

for (const [field, value] of [['name','Wrong Person'],['email','wrong@fixture.invalid'],['partner_number','P-WRONG']]) {
  test(`wrong ${field} fails closed and rolls back every row`, async () => {
    await pool.query(`UPDATE partners SET ${field}=$1 WHERE id=9`, [value]);
    const before = await snapshot();
    await assert.rejects(applyManuelPartnerBenefitBlock, /manuel_partner_block_identity_mismatch/);
    assert.deepEqual(await snapshot(), before);
  });
}

test('an intentional historical re-enable after the receipt is never overwritten', async () => {
  await applyManuelPartnerBenefitBlock();
  await pool.query("UPDATE partners SET is_active=1,session_version=42 WHERE id=9; UPDATE partner_codes SET is_active=true WHERE partner_id=9; UPDATE kwk_accounts SET status='aktiv',session_version=43 WHERE id=1");
  const before = await snapshot();
  await closeDb(); pool = await getPool(); await applyManuelPartnerBenefitBlock();
  assert.deepEqual(await snapshot(), before);
});

test('receipt write failure rolls back the block and all partner/code/KWK changes', async () => {
  await pool.query(`CREATE FUNCTION reject_benefit_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'SYNTHETIC_RECEIPT_FAILURE'; END $$;
    CREATE TRIGGER reject_benefit_receipt BEFORE INSERT ON partner_benefit_block_receipts FOR EACH ROW EXECUTE FUNCTION reject_benefit_receipt()`);
  try {
    const before = await snapshot();
    await assert.rejects(applyManuelPartnerBenefitBlock, /SYNTHETIC_RECEIPT_FAILURE/);
    assert.deepEqual(await snapshot(), before);
  } finally { await pool.query('DROP TRIGGER reject_benefit_receipt ON partner_benefit_block_receipts; DROP FUNCTION reject_benefit_receipt()'); }
});

test('static SQL invariant: no balance/cash/ledger/orders/users writes and runner has no notification effects', () => {
  const sql = readFileSync(new URL('../drizzle/migrations/0040_manuel_partner_benefit_block.sql', import.meta.url), 'utf8').replace(/--[^\n]*/g, '');
  const writes = [...sql.matchAll(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+(\w+)/gi)];
  assert(writes.length >= 5);
  for (const [, operation, table] of writes) {
    assert(['partners','partner_codes','kwk_accounts','partner_benefit_blocks','partner_benefit_block_receipts'].includes(table.toLowerCase()), `Forbidden write: ${operation} ${table}`);
    assert(!/DELETE|TRUNCATE/i.test(operation));
  }
  assert(!/\b(?:credit_balance|credit_available|credit_pending|credit_redeemed|balance_after|amount|cash\w*|payout\w*)\s*=/i.test(sql), 'No financial/cache assignment');
  const expected: Record<string, string[]> = {partners:['is_active','session_version','updated_at'],partner_codes:['is_active','updated_at'],kwk_accounts:['status','session_version','updated_at']};
  for (const [, table, assignments] of sql.matchAll(/\bUPDATE\s+(\w+)\s+SET\s+([\s\S]*?)\bWHERE\b/gi)) {
    const fields = [...assignments.matchAll(/\b(\w+)\s*=/g)].map(m => m[1]);
    assert.deepEqual(fields, expected[table], `Only authorized nonfinancial fields may change in ${table}`);
  }
  const runner = readFileSync(new URL('./partnerBenefitBlockMigration.ts', import.meta.url), 'utf8');
  assert(!/\b(?:fetch|sendEmail|sendMail|sendSms|sendNotification|resend|bunq)\b/i.test(runner));
  const imports = [...runner.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m => m[1]);
  assert.deepEqual(imports, ['node:fs','./db.js']);
  assert.equal(externalCalls, 0);
});
