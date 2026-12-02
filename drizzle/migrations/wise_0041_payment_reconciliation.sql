-- Lazy Wise-only installation. Never part of mandatory application readiness.
-- No core table alterations, history backfill, credentials or public ingestion.
CREATE TABLE IF NOT EXISTS public.wise_payment_control (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  enabled boolean NOT NULL DEFAULT false,
  activated_at timestamptz,
  baseline_complete boolean NOT NULL DEFAULT false,
  last_scan_at timestamptz,
  last_success_at timestamptz,
  last_error text,
  CHECK (NOT enabled OR (activated_at IS NOT NULL AND baseline_complete))
);
INSERT INTO public.wise_payment_control(singleton) VALUES(true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS public.wise_transfer_baseline (
  profile_id bigint NOT NULL CHECK(profile_id=82107617),
  balance_id bigint NOT NULL CHECK(balance_id=146183881),
  transfer_id bigint NOT NULL,
  created_at timestamptz NOT NULL,
  initial_status text NOT NULL,
  pending_at_activation boolean NOT NULL,
  evidence jsonb NOT NULL,
  PRIMARY KEY(profile_id,balance_id,transfer_id)
);
CREATE TABLE IF NOT EXISTS public.wise_payment_ledger (
  profile_id bigint NOT NULL CHECK(profile_id=82107617),
  balance_id bigint NOT NULL CHECK(balance_id=146183881),
  transfer_id bigint NOT NULL,
  amount_cents bigint,
  currency text,
  transfer_created_at timestamptz,
  first_observed_at timestamptz NOT NULL,
  confirmed_observed_at timestamptz,
  decision text NOT NULL CHECK(decision IN ('baseline_ignored','pending','review','applied','already_paid')),
  review_reason text,
  order_id varchar(32),
  matched_order_total_cents bigint,
  receipt_snapshot jsonb,
  evidence jsonb NOT NULL,
  evidence_sha256 text NOT NULL,
  latest_evidence jsonb NOT NULL,
  latest_status text NOT NULL,
  PRIMARY KEY(profile_id,balance_id,transfer_id),
  CHECK(decision <> 'applied' OR (order_id IS NOT NULL AND amount_cents > 0 AND currency='EUR' AND matched_order_total_cents=amount_cents AND receipt_snapshot IS NOT NULL AND confirmed_observed_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS wise_payment_single_full_payment ON public.wise_payment_ledger(order_id) WHERE decision='applied';
CREATE INDEX IF NOT EXISTS wise_payment_review_idx ON public.wise_payment_ledger(decision,first_observed_at);
CREATE TABLE IF NOT EXISTS public.wise_payment_journal_consumption (
  body_sha256 text PRIMARY KEY,
  transfer_id bigint,
  decision text NOT NULL,
  consumed_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION public.wise_payment_immutable_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='wise_payment_control' THEN
    IF OLD.activated_at IS NOT NULL AND (NEW.activated_at IS DISTINCT FROM OLD.activated_at OR NOT NEW.baseline_complete) THEN
      RAISE EXCEPTION 'WISE_ACTIVATION_IMMUTABLE';
    END IF;
  ELSIF TG_TABLE_NAME='wise_payment_ledger' AND OLD.decision='applied' THEN
    IF (to_jsonb(NEW)-'latest_evidence'-'latest_status'-'review_reason') IS DISTINCT FROM (to_jsonb(OLD)-'latest_evidence'-'latest_status'-'review_reason') THEN
      RAISE EXCEPTION 'WISE_APPLIED_PAYMENT_IMMUTABLE';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS wise_payment_activation_guard ON public.wise_payment_control;
CREATE TRIGGER wise_payment_activation_guard BEFORE UPDATE ON public.wise_payment_control FOR EACH ROW EXECUTE FUNCTION public.wise_payment_immutable_guard();
DROP TRIGGER IF EXISTS wise_payment_applied_guard ON public.wise_payment_ledger;
CREATE TRIGGER wise_payment_applied_guard BEFORE UPDATE ON public.wise_payment_ledger FOR EACH ROW EXECUTE FUNCTION public.wise_payment_immutable_guard();
REVOKE ALL ON public.wise_payment_control,public.wise_transfer_baseline,public.wise_payment_ledger,public.wise_payment_journal_consumption FROM PUBLIC;
