'use strict';
// No dotenv, pg, runtime import, network, or secret values in diagnostics.
const TARGET = Object.freeze({
  project: '1b7e8df2-c4a6-4e30-9df0-101df7cfeae4',
  environment: 'd5ab8284-a530-4698-987b-6e000102c59d',
  service: 'e853d21c-46bd-4315-be7b-23bd079ce57a',
  postgresService: 'f1ea7ac8-6efc-4938-af5f-5fb0150af6ba',
  environmentName: 'commerce-staging',
  serviceName: 'checkout-v2-commerce-staging-backend',
  postgresHost: 'postgres.railway.internal',
  database: 'commerce_precision_20261202',
});
function fail(code) { throw new Error(`STAGING_GUARD_${code}`); }
function assertTarget(env = process.env, nodeVersion = process.versions.node) {
  if (nodeVersion.split('.')[0] !== '22') fail('NODE_22_REQUIRED');
  const exact = {
    RAILWAY_PROJECT_ID: TARGET.project,
    RAILWAY_ENVIRONMENT_ID: TARGET.environment,
    RAILWAY_SERVICE_ID: TARGET.service,
    RAILWAY_ENVIRONMENT_NAME: TARGET.environmentName,
    RAILWAY_SERVICE_NAME: TARGET.serviceName,
    // Explicit deployment assertion, NOT a platform proof of PG service identity.
    STAGING_POSTGRES_SERVICE_ID: TARGET.postgresService,
    NODE_ENV: 'production',
    DOTENV_CONFIG_PATH: '/dev/null',
    CHECKOUT_V2_COMMERCE_STAGING: 'true',
    CHECKOUT_V2_TEST_MODE: 'true',
    FEATURE_CHECKOUT_V2_ENABLED: 'true',
    PRECISION_COMMERCE_ENABLED: 'true',
    FEATURE_KWK_ENABLED: 'false',
    DHL_SANDBOX: 'true',
  };
  for (const [name, expected] of Object.entries(exact)) {
    if (env[name] !== expected) fail(`EXACT_${name}`);
  }
  for (const name of ['OPS_STOCK_ENABLED', 'OPS_PROMOTION_ENABLED', 'OPS_PRODUCT_PUBLISH_ENABLED']) {
    if (env[name] !== undefined && env[name] !== 'false') fail(`DISABLED_${name}`);
  }
  const forbidden = new Set([
    'BUNQ_API_KEY', 'RESEND_API_KEY', 'RESEND_WEBHOOK_SECRET', 'FORGE_API_KEY',
    'DHL_API_KEY', 'DHL_TRACKING_API_KEY', 'DHL_BUSINESS_USERNAME', 'DHL_BUSINESS_PASSWORD',
    'DHL_EKP', 'DHL_BILLING_NUMBER', 'DHL_BILLING_NUMBER_EU', 'DHL_BILLING_NUMBER_CH', 'DHL_BILLING_NUMBER_KLEINPAKET',
    'WAWI_INTERNAL_KEY', 'JARVY_READ_KEY', 'JARVY_WRITE_KEY', 'JARVY_WAWI_ACTOR_ID',
    'GUARDIAN_INVENTORY_READ_KEY', 'PEPGPT_OFFERS_READ_KEY', 'PEPGPT_COMMERCE_BRIDGE_KEY', 'OPS_CONSOLE_KEY',
    'ADMIN_PASSWORD', 'RAILWAY_DB_URL', 'DATABASE_PUBLIC_URL', 'DATABASE_PRIVATE_URL',
    'PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD', 'PGSERVICE', 'PGSERVICEFILE', 'PGOPTIONS',
  ]);
  const providerName = /^(?:BUNQ|RESEND|DHL|FORGE|STRIPE|SENDGRID|PAYPAL|SENDCLOUD|SMTP|MAILGUN|POSTMARK|WAWI|JARVY|GUARDIAN|PEPGPT|OPS)(?:_|$).*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|WEBHOOK|USERNAME|BILLING|EKP)/i;
  for (const name of Object.keys(env)) {
    if (forbidden.has(name) || providerName.test(name)) fail('FORBIDDEN_CREDENTIAL_OR_CONNECTION_NAME');
  }
  // A preload/loader could execute code before this guard or affect npm/tsx.
  if ((env.NODE_OPTIONS || '').trim()) fail('NODE_OPTIONS_NOT_EMPTY');
  if (Object.keys(env).some(name => /^DOTENV_CONFIG_/i.test(name) && name !== 'DOTENV_CONFIG_PATH' && env[name])) fail('DOTENV_OVERRIDE');
  let u;
  try { u = new URL(env.DATABASE_URL || ''); } catch { fail('DATABASE_URL'); }
  if (!['postgres:', 'postgresql:'].includes(u.protocol)) fail('PG_PROTOCOL');
  if (u.hostname !== TARGET.postgresHost) fail('PG_EXACT_HOST');
  if (u.port && u.port !== '5432') fail('PG_PORT');
  if (u.pathname !== `/${TARGET.database}`) fail('PG_EXACT_DATABASE');
  if (!u.username || !u.password || u.hash) fail('PG_AUTH_OR_FRAGMENT');
  // libpq connection parameters can override URL hostname/database. Only sslmode is allowed.
  for (const [key, value] of u.searchParams) {
    if (key !== 'sslmode' || !['disable', 'require', 'verify-ca', 'verify-full'].includes(value)) fail('PG_URL_PARAMETERS');
  }
  if (env.CHECKOUT_V2_COMMERCE_STAGING_DATABASE_ALLOWLIST !== undefined && env.CHECKOUT_V2_COMMERCE_STAGING_DATABASE_ALLOWLIST !== TARGET.database) fail('DATABASE_ALLOWLIST');
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(env.PRECISION_COMMERCE_GATEWAY_KEY || '')) fail('GATEWAY_KEY_FORMAT');
  const jwt = env.JWT_SECRET || '';
  if (Buffer.byteLength(jwt) < 32 || /dev-secret|fallback|changeme|example|replace|placeholder/i.test(jwt)) fail('NEW_STAGE_JWT_REQUIRED');
  if (jwt === env.PRECISION_COMMERCE_GATEWAY_KEY) fail('DISTINCT_STAGE_KEYS_REQUIRED');
  let front;
  try { front = new URL(env.FRONTEND_URL || ''); } catch { fail('FRONTEND_ORIGIN'); }
  if (front.protocol !== 'https:' || front.username || front.password || front.origin !== env.FRONTEND_URL || front.origin !== env.STAGING_FRONTEND_ORIGIN) fail('EXACT_STAGE_FRONTEND_ORIGIN');
  if (['369research.eu', 'www.369research.eu'].includes(front.hostname)) fail('PRODUCTION_FRONTEND');
  if (!/^\d{1,5}$/.test(env.PORT || '') || +env.PORT < 1 || +env.PORT > 65535) fail('PORT');
  return { connectionString: env.DATABASE_URL, target: TARGET };
}
module.exports = { assertTarget, TARGET };
if (require.main === module) {
  try { assertTarget(); console.log('[stage-guard] exact target and credential-name checks passed; no DB connection'); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
