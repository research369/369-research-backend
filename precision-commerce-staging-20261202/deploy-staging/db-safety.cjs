'use strict';
const { assertTarget, TARGET } = require('./guard.cjs');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const FIXTURE_SHA256 = '9cebe015a6f2092cfc463f0085c49da35b905a18e2f4a2df3c4017ecdea0e754';
function fail(code) { throw new Error(`STAGING_BOOTSTRAP_${code}`); }
function fixture() {
  const text = readFileSync(path.join(ROOT, 'tests/fixtures/ledger-current-schema.sql'), 'utf8');
  if (createHash('sha256').update(text).digest('hex') !== FIXTURE_SHA256) fail('FIXTURE_HASH');
  const tables = [...text.matchAll(/CREATE TABLE "([^"]+)"/g)].map(m => m[1]);
  const enums = [...text.matchAll(/CREATE TYPE "public"\."([^"]+)"/g)].map(m => m[1]);
  if (tables.length !== 59 || new Set(tables).size !== 59 || enums.length !== 19) fail('FIXTURE_SHAPE');
  if (/^\s*(?:INSERT|UPDATE|DELETE|COPY|TRUNCATE|DROP|CONNECT)\b/im.test(text)) fail('FIXTURE_NOT_DDL_ONLY');
  return { text, tables, enums };
}
async function withDatabase(work) {
  // MUST precede requiring pg, constructing Client, or opening a connection.
  const { connectionString } = assertTarget();
  const { Client } = require('pg');
  const client = new Client({ connectionString, connectionTimeoutMillis: 10000,
    application_name: '369-precision-stage-bootstrap', query_timeout: 60000 });
  try {
    await client.connect();
    await client.query('BEGIN');
    await client.query("SET LOCAL search_path TO public, pg_catalog");
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query("SET LOCAL statement_timeout = '60s'");
    const identity = await client.query('SELECT current_database() AS database, inet_server_port() AS port, pg_is_in_recovery() AS replica');
    if (identity.rows[0]?.database !== TARGET.database || identity.rows[0]?.port !== 5432 || identity.rows[0]?.replica !== false) fail('CONNECTED_DATABASE_IDENTITY');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('369-precision-commerce-stage-bootstrap-20261202',0))");
    const unsafe = await client.query(`SELECT
      EXISTS(SELECT 1 FROM pg_foreign_server) AS foreign_servers,
      EXISTS(SELECT 1 FROM pg_foreign_table) AS foreign_tables,
      EXISTS(SELECT 1 FROM pg_subscription) AS subscriptions`);
    if (Object.values(unsafe.rows[0]).some(Boolean)) fail('REMOTE_DATA_LINKS');
    await work(client);
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    throw error;
  } finally { await client.end().catch(() => {}); }
}
async function verifyMarker(client) {
  const { rows } = await client.query("SELECT to_regclass('deploy_stage_precision.manifest') IS NOT NULL AS present");
  if (!rows[0].present) fail('UNOWNED_DATABASE');
  const marker = (await client.query('SELECT id, fixture_sha256, project_id, environment_id, service_id, postgres_service_id, database_name FROM deploy_stage_precision.manifest')).rows;
  if (marker.length !== 1) fail('MARKER_SHAPE');
  const m = marker[0];
  if (m.id !== 1 || m.fixture_sha256 !== FIXTURE_SHA256 || m.project_id !== TARGET.project || m.environment_id !== TARGET.environment || m.service_id !== TARGET.service || m.postgres_service_id !== TARGET.postgresService || m.database_name !== TARGET.database) fail('MARKER_IDENTITY');
}
async function verifyBase(client, base) {
  const tables = (await client.query("SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND c.relname=ANY($1::text[])", [base.tables])).rows.map(x => x.relname);
  if (tables.length !== 59) fail('MISSING_BASE_TABLES');
  const enums = (await client.query("SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public' AND t.typtype='e' AND t.typname=ANY($1::text[])", [base.enums])).rows;
  if (enums.length !== 19) fail('MISSING_BASE_ENUMS');
  const next = (await client.query("SELECT to_regprocedure('public.next_order_id()') IS NOT NULL AS fn, to_regclass('public.checkout_v2_order_id_sequence') IS NOT NULL AS seq")).rows[0];
  if (!next.fn || !next.seq) fail('ORDER_ID_OBJECTS');
  const address = (await client.query("SELECT value FROM public.shop_settings WHERE key='address_validation_enabled'")).rows;
  if (address.length !== 1 || address[0].value !== 'false') fail('ADDRESS_PROVIDER_ENABLED');
  const payment = (await client.query("SELECT EXISTS(SELECT 1 FROM public.shop_settings WHERE key='bank_transfer_payment_instructions') AS present")).rows[0];
  if (payment.present) fail('BANK_CONFIGURATION_PRESENT');
  const sub = (await client.query("SELECT to_regclass('public.substitution_config') IS NOT NULL AS present")).rows[0];
  if (sub.present) {
    const values = (await client.query('SELECT id, enabled FROM public.substitution_config')).rows;
    if (values.length !== 1 || values[0].id !== 1 || values[0].enabled !== false) fail('SUBSTITUTION_NOT_DISABLED');
  }
}
function safeFailure(error) {
  // Never print pg error details, URLs, SQL or credential values.
  const code = typeof error?.message === 'string' && /^(?:STAGING_GUARD_|STAGING_BOOTSTRAP_)[A-Z0-9_]+$/.test(error.message) ? error.message : 'STAGING_BOOTSTRAP_OPERATION_FAILED';
  console.error(`[stage-bootstrap] ${code}`);
  process.exitCode = 1;
}
module.exports = { ROOT, FIXTURE_SHA256, fixture, fail, withDatabase, verifyMarker, verifyBase, safeFailure };
