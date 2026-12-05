BEGIN;
SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='15s';
CREATE TABLE IF NOT EXISTS rpp_external_payout_receipts(
 request_id uuid PRIMARY KEY,partner_contact_id uuid NOT NULL,
 tenant_key text NOT NULL,brand_key text NOT NULL,amount_cents bigint NOT NULL CHECK(amount_cents>0),
 paid_on date NOT NULL,bank_reference text NOT NULL,reference_hash text NOT NULL CHECK(reference_hash ~ '^[a-f0-9]{64}$'),
 owner_actor_hash text NOT NULL CHECK(owner_actor_hash ~ '^[a-f0-9]{64}$'),payload_hash text NOT NULL CHECK(payload_hash ~ '^[a-f0-9]{64}$'),
 result jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(tenant_key,brand_key,reference_hash)
);
CREATE INDEX IF NOT EXISTS rpp_external_payout_partner ON rpp_external_payout_receipts(tenant_key,brand_key,partner_contact_id,created_at,request_id);
CREATE OR REPLACE FUNCTION rpp_external_payout_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN RAISE EXCEPTION 'External payout history is append-only'; END $$;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='rpp_external_payout_receipts'::regclass AND tgname='immutable_rows') THEN
  CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE OR TRUNCATE ON rpp_external_payout_receipts FOR EACH STATEMENT EXECUTE FUNCTION rpp_external_payout_immutable();
 END IF;
END $$;
REVOKE ALL ON rpp_external_payout_receipts FROM PUBLIC;
REVOKE ALL ON FUNCTION rpp_external_payout_immutable() FROM PUBLIC;
COMMIT;
