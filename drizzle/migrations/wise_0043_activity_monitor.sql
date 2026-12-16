-- Isolated operational metadata only. Existing orders and ledger rows are untouched.
CREATE TABLE IF NOT EXISTS public.wise_activity_monitor (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  started_at timestamptz NOT NULL DEFAULT now(),
  last_success_at timestamptz,
  last_credit_count integer,
  failure_since timestamptz,
  last_alert_at timestamptz
);
INSERT INTO public.wise_activity_monitor(singleton) VALUES(true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS public.wise_activity_checks (
  transfer_id bigint PRIMARY KEY,
  last_detail_at timestamptz,
  notified_at timestamptz,
  alert_attempt_at timestamptz
);
REVOKE ALL ON public.wise_activity_monitor,public.wise_activity_checks FROM PUBLIC;
