'use strict';
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { TARGET } = require('./guard.cjs');
const { fixture, FIXTURE_SHA256, fail, withDatabase, verifyMarker, verifyBase, safeFailure } = require('./db-safety.cjs');
async function main() {
  const base = fixture();
  await withDatabase(async client => {
    const marker = (await client.query("SELECT to_regclass('deploy_stage_precision.manifest') IS NOT NULL AS present")).rows[0].present;
    if (!marker) {
      // Refuse ANY pre-existing user-owned relation/function/type/schema. Do not import into an existing DB.
      const existing = (await client.query(`SELECT
        EXISTS(SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('public','information_schema') AND nspname !~ '^pg_') AS schemas,
        EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public') AS relations,
        EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public') AS functions,
        EXISTS(SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public') AS types`)).rows[0];
      if (Object.values(existing).some(Boolean)) fail('DATABASE_NOT_EMPTY');
      // Exact immutable fixture: 59 tables, 19 enums, constraints and indexes. No schema invention/push.
      await client.query(base.text);
      await client.query(readFileSync(path.join(__dirname, 'sql/10-synthetic-base.sql'), 'utf8'));
      // Deployment-only provenance metadata, not application schema.
      await client.query(`CREATE SCHEMA deploy_stage_precision;
        CREATE TABLE deploy_stage_precision.manifest (
          id integer PRIMARY KEY CHECK(id=1), fixture_sha256 text NOT NULL,
          project_id text NOT NULL, environment_id text NOT NULL, service_id text NOT NULL,
          postgres_service_id text NOT NULL, database_name text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now()
        )`);
      await client.query('INSERT INTO deploy_stage_precision.manifest(id,fixture_sha256,project_id,environment_id,service_id,postgres_service_id,database_name) VALUES(1,$1,$2,$3,$4,$5,$6)',
        [FIXTURE_SHA256,TARGET.project,TARGET.environment,TARGET.service,TARGET.postgresService,TARGET.database]);
    }
    await verifyMarker(client);
    await verifyBase(client, base);
  });
  console.log('[stage-bootstrap] owned synthetic base verified; no product/customer/order/provider seed, no runtime import');
}
if (require.main === module) main().catch(safeFailure);
module.exports = { main };
