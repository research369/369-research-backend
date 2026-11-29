-- Candidate ONLY: never auto-run, never apply to production without review.
-- Applies to a disposable DB in the accompanying harness. Reversal is manual;
-- no DROP is provided because deleting financial evidence requires a policy.
CREATE TABLE rpp_checkout_snapshots_v1 (
  order_id varchar(32) PRIMARY KEY REFERENCES orders(order_id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('referred_new_customer','partner_self_order')),
  customer_identity_id text,
  attribution_proof_id text,
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  quote_evidence jsonb NOT NULL CHECK (jsonb_typeof(quote_evidence) = 'object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((kind = 'referred_new_customer' AND customer_identity_id IS NOT NULL AND attribution_proof_id IS NOT NULL)
      OR (kind = 'partner_self_order' AND customer_identity_id IS NULL AND attribution_proof_id IS NULL))
);
CREATE UNIQUE INDEX rpp_checkout_first_customer_v1 ON rpp_checkout_snapshots_v1(customer_identity_id) WHERE kind='referred_new_customer';
CREATE UNIQUE INDEX rpp_checkout_proof_v1 ON rpp_checkout_snapshots_v1(attribution_proof_id) WHERE kind='referred_new_customer';
CREATE FUNCTION rpp_checkout_snapshot_immutable_v1() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'RPP_SNAPSHOT_IMMUTABLE'; END $$;
CREATE TRIGGER rpp_checkout_snapshot_immutable_v1 BEFORE UPDATE OR DELETE ON rpp_checkout_snapshots_v1
  FOR EACH ROW EXECUTE FUNCTION rpp_checkout_snapshot_immutable_v1();
