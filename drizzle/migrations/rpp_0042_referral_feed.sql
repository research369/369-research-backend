BEGIN;

CREATE TABLE IF NOT EXISTS rpp_partner_codes (
  partner_contact_id uuid PRIMARY KEY,
  code text NOT NULL,
  route_key text NOT NULL,
  sponsor_contact_id uuid REFERENCES rpp_partner_codes(partner_contact_id) ON DELETE RESTRICT,
  active boolean NOT NULL DEFAULT true,
  synced_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT rpp_partner_codes_code_format_chk
    CHECK (code ~ '^RPP-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$'),
  CONSTRAINT rpp_partner_codes_route_key_chk
    CHECK (route_key = '369-research'),
  CONSTRAINT rpp_partner_codes_no_self_sponsor_chk
    CHECK (sponsor_contact_id IS NULL OR sponsor_contact_id <> partner_contact_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS rpp_partner_codes_code_uq
  ON rpp_partner_codes ((upper(code)));

CREATE TABLE IF NOT EXISTS rpp_customer_referrals (
  store_key text NOT NULL,
  customer_id integer NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  partner_contact_id uuid NOT NULL REFERENCES rpp_partner_codes(partner_contact_id) ON DELETE RESTRICT,
  first_order_id varchar(32) NOT NULL REFERENCES orders(order_id) ON DELETE RESTRICT,
  referral_code_snapshot text NOT NULL,
  assigned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (store_key, customer_id),
  UNIQUE (first_order_id),
  CONSTRAINT rpp_customer_referrals_store_chk CHECK (store_key = '369research'),
  CONSTRAINT rpp_customer_referrals_code_format_chk
    CHECK (referral_code_snapshot ~ '^RPP-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$')
);

CREATE TABLE IF NOT EXISTS rpp_order_events (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_fingerprint text NOT NULL UNIQUE,
  store_key text NOT NULL,
  order_id varchar(32) NOT NULL REFERENCES orders(order_id) ON DELETE RESTRICT,
  customer_id integer NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  partner_contact_id uuid NOT NULL REFERENCES rpp_partner_codes(partner_contact_id) ON DELETE RESTRICT,
  order_status text NOT NULL,
  order_updated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT rpp_order_events_store_chk CHECK (store_key = '369research')
);
CREATE INDEX IF NOT EXISTS rpp_order_events_cursor_idx ON rpp_order_events(event_id);
CREATE INDEX IF NOT EXISTS rpp_order_events_order_idx ON rpp_order_events(order_id,event_id);

CREATE OR REPLACE FUNCTION rpp_guard_partner_code_identity()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  IF NEW.partner_contact_id IS DISTINCT FROM OLD.partner_contact_id
    OR NEW.code IS DISTINCT FROM OLD.code
    OR NEW.route_key IS DISTINCT FROM OLD.route_key
    OR NEW.sponsor_contact_id IS DISTINCT FROM OLD.sponsor_contact_id
  THEN
    RAISE EXCEPTION 'RPP partner identity is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS rpp_partner_codes_identity_guard ON rpp_partner_codes;
CREATE TRIGGER rpp_partner_codes_identity_guard
BEFORE UPDATE ON rpp_partner_codes
FOR EACH ROW EXECUTE FUNCTION rpp_guard_partner_code_identity();

CREATE OR REPLACE FUNCTION rpp_guard_customer_referral()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  RAISE EXCEPTION 'RPP customer referral is immutable' USING ERRCODE='23514';
END
$$;
DROP TRIGGER IF EXISTS rpp_customer_referrals_update_guard ON rpp_customer_referrals;
CREATE TRIGGER rpp_customer_referrals_update_guard
BEFORE UPDATE OR DELETE ON rpp_customer_referrals
FOR EACH ROW EXECUTE FUNCTION rpp_guard_customer_referral();

CREATE OR REPLACE FUNCTION rpp_record_order_event(p_order_id text)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE o orders%ROWTYPE; r rpp_customer_referrals%ROWTYPE; fingerprint text;
BEGIN
  SELECT * INTO o FROM orders WHERE order_id=p_order_id AND store_key='369research';
  IF NOT FOUND OR o.customer_id IS NULL THEN RETURN false; END IF;
  SELECT * INTO r FROM rpp_customer_referrals
    WHERE store_key=o.store_key AND customer_id=o.customer_id;
  IF NOT FOUND THEN RETURN false; END IF;
  fingerprint := jsonb_build_object(
    'order_id',o.order_id,
    'customer_id',o.customer_id,
    'partner_contact_id',r.partner_contact_id,
    'status',o.status::text,
    'paid_at',o.paid_at,
    'shipped_at',o.shipped_at,
    'cancelled_at',o.cancelled_at,
    'subtotal',o.subtotal,
    'discount',o.discount,
    'shipping',o.shipping,
    'total',o.total,
    'credit_used',o.credit_used,
    'kwk_credit_used',o.kwk_credit_used,
    'updated_at',o.updated_at
  )::text;
  INSERT INTO rpp_order_events(
    event_fingerprint,store_key,order_id,customer_id,partner_contact_id,order_status,order_updated_at
  ) VALUES(
    fingerprint,o.store_key,o.order_id,o.customer_id,r.partner_contact_id,o.status::text,o.updated_at
  ) ON CONFLICT(event_fingerprint) DO NOTHING;
  RETURN true;
END
$$;

CREATE OR REPLACE FUNCTION rpp_capture_order_event()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  PERFORM rpp_record_order_event(NEW.order_id);
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS rpp_orders_event_capture ON orders;
CREATE TRIGGER rpp_orders_event_capture
AFTER INSERT OR UPDATE OF customer_id,status,paid_at,shipped_at,cancelled_at,subtotal,discount,shipping,total,credit_used,kwk_credit_used,updated_at
ON orders FOR EACH ROW
WHEN (NEW.store_key='369research')
EXECUTE FUNCTION rpp_capture_order_event();

REVOKE ALL ON rpp_partner_codes,rpp_customer_referrals,rpp_order_events FROM PUBLIC;
REVOKE ALL ON FUNCTION rpp_guard_partner_code_identity(),rpp_guard_customer_referral(),rpp_record_order_event(text),rpp_capture_order_event() FROM PUBLIC;

COMMIT;
