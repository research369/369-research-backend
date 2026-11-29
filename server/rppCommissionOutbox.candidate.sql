-- NONPRODUCTION CANDIDATE. Explicit install on disposable databases only.
-- This is not wired to an order, payment, shipping, cancellation, or refund path.
CREATE SCHEMA rpp_commission_outbox_v1;
REVOKE ALL ON SCHEMA rpp_commission_outbox_v1 FROM PUBLIC;
CREATE TABLE rpp_commission_outbox_v1.events (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id text NOT NULL, brand_id text NOT NULL, source text NOT NULL,
  event_id text NOT NULL, store_id text NOT NULL, order_id text NOT NULL,
  event_type text NOT NULL, occurred_at timestamptz NOT NULL, body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_token uuid, lease_until timestamptz, delivered_at timestamptz,
  quarantined_at timestamptz, last_error_code text,
  UNIQUE (tenant_id, brand_id, source, event_id),
  CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
  CHECK (delivered_at IS NULL OR (lease_token IS NULL AND quarantined_at IS NULL)),
  CHECK (quarantined_at IS NULL OR lease_token IS NULL)
);
CREATE INDEX outbox_order ON rpp_commission_outbox_v1.events (tenant_id,brand_id,source,store_id,order_id,seq);
CREATE INDEX outbox_dispatch ON rpp_commission_outbox_v1.events (next_attempt_at,seq) WHERE delivered_at IS NULL AND quarantined_at IS NULL;
REVOKE ALL ON rpp_commission_outbox_v1.events FROM PUBLIC;
CREATE FUNCTION rpp_commission_outbox_v1.protect() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN RAISE EXCEPTION 'outbox history is append-only'; END IF;
  IF (NEW.seq,NEW.tenant_id,NEW.brand_id,NEW.source,NEW.event_id,NEW.store_id,NEW.order_id,NEW.event_type,NEW.occurred_at,NEW.body,NEW.created_at)
     IS DISTINCT FROM
     (OLD.seq,OLD.tenant_id,OLD.brand_id,OLD.source,OLD.event_id,OLD.store_id,OLD.order_id,OLD.event_type,OLD.occurred_at,OLD.body,OLD.created_at)
     OR OLD.delivered_at IS NOT NULL OR OLD.quarantined_at IS NOT NULL OR NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'outbox history is immutable';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION rpp_commission_outbox_v1.protect() FROM PUBLIC;
CREATE TRIGGER outbox_protect BEFORE UPDATE OR DELETE ON rpp_commission_outbox_v1.events FOR EACH ROW EXECUTE FUNCTION rpp_commission_outbox_v1.protect();
CREATE TRIGGER outbox_no_truncate BEFORE TRUNCATE ON rpp_commission_outbox_v1.events FOR EACH STATEMENT EXECUTE FUNCTION rpp_commission_outbox_v1.protect();
