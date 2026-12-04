BEGIN;
SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='15s';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS rpp_credit_used_cents bigint NOT NULL DEFAULT 0 CHECK(rpp_credit_used_cents>=0);
CREATE TABLE IF NOT EXISTS rpp_credit_receipts(
 request_id uuid PRIMARY KEY,partner_contact_id uuid NOT NULL,customer_id integer NOT NULL,
 store_key text NOT NULL CHECK(store_key='369research'),order_id text NOT NULL,
 amount_cents bigint NOT NULL CHECK(amount_cents>0),order_revision text NOT NULL CHECK(order_revision ~ '^[0-9a-f]{64}$'),
 state text NOT NULL CHECK(state IN('APPLIED','REJECTED')),result jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS rpp_credit_receipts_order ON rpp_credit_receipts(order_id) WHERE state='APPLIED';
CREATE TABLE IF NOT EXISTS rpp_credit_return_reviews(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,request_id uuid NOT NULL REFERENCES rpp_credit_receipts(request_id),
 order_id text NOT NULL,reason text NOT NULL CHECK(reason='REDEEMED_ORDER_RETURN'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),UNIQUE(request_id)
);
CREATE OR REPLACE FUNCTION rpp_credit_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN RAISE EXCEPTION 'RPP credit history is append-only'; END $$;
DROP TRIGGER IF EXISTS immutable_rows ON rpp_credit_receipts;
CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE OR TRUNCATE ON rpp_credit_receipts FOR EACH STATEMENT EXECUTE FUNCTION rpp_credit_immutable();
DROP TRIGGER IF EXISTS immutable_rows ON rpp_credit_return_reviews;
CREATE TRIGGER immutable_rows BEFORE UPDATE OR DELETE OR TRUNCATE ON rpp_credit_return_reviews FOR EACH STATEMENT EXECUTE FUNCTION rpp_credit_immutable();
CREATE OR REPLACE FUNCTION rpp_guard_credit_order() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE applied bigint;
BEGIN
 IF TG_OP='DELETE' THEN
  IF OLD.rpp_credit_used_cents>0 THEN RAISE EXCEPTION 'RPP_CREDIT_ORDER_REVIEW_REQUIRED'; END IF;
  RETURN OLD;
 END IF;
 SELECT COALESCE(SUM(amount_cents),0) INTO applied FROM public.rpp_credit_receipts WHERE order_id=NEW.order_id AND state='APPLIED';
 IF NEW.rpp_credit_used_cents<>applied THEN RAISE EXCEPTION 'RPP_CREDIT_PAYMENT_EVIDENCE_REQUIRED'; END IF;
 IF TG_OP='UPDATE' AND OLD.rpp_credit_used_cents>0 AND NEW.rpp_credit_used_cents=OLD.rpp_credit_used_cents
  AND (NEW.subtotal,NEW.discount,NEW.shipping,NEW.total,NEW.customer_id,NEW.store_key)
    IS DISTINCT FROM (OLD.subtotal,OLD.discount,OLD.shipping,OLD.total,OLD.customer_id,OLD.store_key)
 THEN RAISE EXCEPTION 'RPP_CREDIT_ORDER_REVIEW_REQUIRED'; END IF;
 IF NEW.rpp_credit_used_cents>0 AND (NEW.status::text='storniert' OR NEW.cancelled_at IS NOT NULL) THEN
  INSERT INTO public.rpp_credit_return_reviews(request_id,order_id,reason)
   SELECT request_id,order_id,'REDEEMED_ORDER_RETURN' FROM public.rpp_credit_receipts WHERE order_id=NEW.order_id AND state='APPLIED'
   ON CONFLICT(request_id) DO NOTHING;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS rpp_credit_order_guard ON orders;
CREATE TRIGGER rpp_credit_order_guard BEFORE INSERT OR UPDATE OR DELETE ON orders FOR EACH ROW EXECUTE FUNCTION rpp_guard_credit_order();
REVOKE ALL ON rpp_credit_receipts,rpp_credit_return_reviews FROM PUBLIC;
REVOKE ALL ON FUNCTION rpp_credit_immutable(),rpp_guard_credit_order() FROM PUBLIC;
COMMIT;
