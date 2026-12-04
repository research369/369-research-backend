-- Wise-only lazy schema; no core table changes or historical authorization.
CREATE TABLE IF NOT EXISTS public.wise_payment_review_resolutions (
  profile_id bigint NOT NULL CHECK(profile_id=82107617),
  balance_id bigint NOT NULL CHECK(balance_id=146183881),
  transfer_id bigint NOT NULL,
  idempotency_key uuid NOT NULL UNIQUE,
  actor_username varchar(100) NOT NULL,
  previous_reason text NOT NULL,
  chosen_order_id varchar(32),
  action text NOT NULL CHECK(action IN ('confirm','reject','reassign')),
  decided_at timestamptz NOT NULL,
  reason text NOT NULL CHECK(length(reason) BETWEEN 1 AND 500),
  evidence_fingerprint text NOT NULL CHECK(length(evidence_fingerprint)=64),
  original_evidence jsonb NOT NULL,
  original_evidence_sha256 text NOT NULL,
  decision_evidence jsonb NOT NULL,
  request_payload jsonb NOT NULL,
  PRIMARY KEY(profile_id,balance_id,transfer_id),
  FOREIGN KEY(profile_id,balance_id,transfer_id) REFERENCES public.wise_payment_ledger(profile_id,balance_id,transfer_id),
  CHECK((action='reject' AND chosen_order_id IS NULL) OR (action<>'reject' AND chosen_order_id IS NOT NULL))
);
CREATE OR REPLACE FUNCTION public.wise_review_resolution_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'WISE_REVIEW_AUDIT_IMMUTABLE'; END $$;
DROP TRIGGER IF EXISTS wise_review_resolution_guard ON public.wise_payment_review_resolutions;
CREATE TRIGGER wise_review_resolution_guard BEFORE UPDATE OR DELETE ON public.wise_payment_review_resolutions FOR EACH ROW EXECUTE FUNCTION public.wise_review_resolution_immutable();
REVOKE ALL ON public.wise_payment_review_resolutions FROM PUBLIC;
