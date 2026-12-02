-- Stage-only; executed only by bootstrap-base.cjs after identity, database and ownership guards.
-- Source: scripts/checkout-v2-commerce-staging-bootstrap.ts:103-109.
CREATE SEQUENCE IF NOT EXISTS checkout_v2_order_id_sequence START WITH 1000000;
CREATE OR REPLACE FUNCTION next_order_id()
RETURNS varchar
LANGUAGE sql
VOLATILE
AS $$ SELECT '369-' || nextval('checkout_v2_order_id_sequence')::text $$;

-- Source: integration/server/precisionCommerce.postgres.test.ts:68.
-- Startup addressValidationSchema.ts keeps an existing value unchanged.
INSERT INTO shop_settings (key, value)
VALUES ('address_validation_enabled', 'false')
ON CONFLICT (key) DO NOTHING;
