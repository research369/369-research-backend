'use strict';
const http = require('node:http');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { assertTarget } = require('./guard.cjs');
const { fixture, fail, withDatabase, verifyMarker, verifyBase, safeFailure } = require('./db-safety.cjs');
async function ready() {
  assertTarget();
  // Loopback only, no redirects, no public host or external provider access.
  const result = await new Promise((resolve, reject) => {
    const req = http.get({ hostname:'127.0.0.1', port:Number(process.env.PORT), path:'/health/ready', timeout:10000 }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; if(body.length > 16384) req.destroy(new Error('oversized')); });
      res.on('end', () => { try { resolve({ status:res.statusCode, body:JSON.parse(body) }); } catch { reject(new Error('invalid readiness')); } });
    });
    req.on('timeout', () => req.destroy(new Error('readiness timeout')));
    req.on('error', reject);
  });
  const b = result.body;
  if (result.status !== 200 || b.status !== 'ok' || b.database !== 'ready' ||
    !['orderIntegrityReady','permissionsSchemaReady','accountSecurityReady','partnerFinancialLedgerReady'].every(k => b[k] === true)) fail('RUNTIME_NOT_READY');
}
async function main() {
  await ready();
  const base = fixture();
  await withDatabase(async client => {
    await verifyMarker(client);
    await verifyBase(client, base);
    const present = (await client.query("SELECT to_regclass('public.priority_order_tasks') IS NOT NULL AS tasks, to_regclass('public.priority_checkout_receipts') IS NOT NULL AS receipts, to_regclass('public.substitution_config') IS NOT NULL AS substitution")).rows[0];
    if (!present.tasks || !present.receipts || !present.substitution) fail('RUNTIME_TABLES_MISSING');
    // Prevent concurrent task claims during trigger installation/verification.
    await client.query('LOCK TABLE public.priority_order_tasks IN ACCESS EXCLUSIVE MODE');
    const acted = (await client.query("SELECT EXISTS(SELECT 1 FROM public.priority_order_tasks WHERE state <> 'pending') AS present")).rows[0];
    if (acted.present) fail('TASK_ALREADY_PROCESSED');
    const prior = (await client.query("SELECT tgname FROM pg_trigger WHERE tgrelid='public.priority_order_tasks'::regclass AND NOT tgisinternal AND tgname <> 'precision_task_claim_block'")).rows;
    if (prior.length) fail('UNEXPECTED_TASK_TRIGGER');
    await client.query(readFileSync(path.join(__dirname, 'sql/20-block-task-claims.sql'), 'utf8'));
    const installed = (await client.query(`SELECT t.tgtype, t.tgenabled, p.proname, p.prosrc
      FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
      WHERE t.tgrelid='public.priority_order_tasks'::regclass AND t.tgname='precision_task_claim_block' AND NOT t.tgisinternal`)).rows;
    if (installed.length !== 1 || installed[0].tgtype !== 19 || installed[0].tgenabled !== 'O' || installed[0].proname !== 'precision_tasks_no_provider' || installed[0].prosrc.trim() !== 'BEGIN RETURN NULL; END') fail('TASK_BLOCK_NOT_VERIFIED');
  });
  console.log('[stage-bootstrap] post-ready task claim blocker verified; handlers remain unexecuted; obligations stay pending');
}
if (require.main === module) main().catch(safeFailure);
module.exports = { main };
