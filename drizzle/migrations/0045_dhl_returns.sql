-- Additive, isolated DHL returns. Does not alter orders, customers, stock or payments.
CREATE TABLE IF NOT EXISTS dhl_returns (
  id UUID PRIMARY KEY,
  request_id UUID NOT NULL UNIQUE,
  payload_hash CHAR(64) NOT NULL,
  -- Historical identity survives customer deletion; existence is checked when creating a draft.
  customer_id INTEGER NOT NULL,
  customer_name TEXT NOT NULL,
  order_id VARCHAR(32) REFERENCES orders(order_id) ON DELETE SET NULL,
  receiver_id TEXT NOT NULL,
  sender JSONB NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','creating','created','rejected','unknown')),
  tracking_number TEXT,
  retoure_id TEXT,
  international_shipment_no TEXT,
  pdf BYTEA,
  qr BYTEA,
  error TEXT,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS dhl_returns_created_at_idx ON dhl_returns(created_at DESC);
CREATE INDEX IF NOT EXISTS dhl_returns_customer_idx ON dhl_returns(customer_id);
CREATE TABLE IF NOT EXISTS dhl_return_operations (
  request_id UUID PRIMARY KEY,
  return_id UUID NOT NULL REFERENCES dhl_returns(id),
  payload_hash CHAR(64) NOT NULL,
  request_payload JSONB NOT NULL,
  receiver_snapshot JSONB NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending','succeeded','rejected','unknown')),
  result JSONB,
  actor TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);
-- No TTL: an unresolved or successful operation blocks another POST permanently.
CREATE UNIQUE INDEX IF NOT EXISTS dhl_return_one_booking_guard
  ON dhl_return_operations(return_id) WHERE state IN ('pending','unknown','succeeded');
