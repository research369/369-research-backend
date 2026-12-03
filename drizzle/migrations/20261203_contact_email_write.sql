-- Additive contact-only authorization; never alter legacy capability constraints.
-- Startup replay must preserve all explicit revocations and original grant reasons.
CREATE TABLE IF NOT EXISTS operations_contact_email_grants (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT CHECK (user_id = 2),
  username VARCHAR(100) NOT NULL CHECK (username = 'product_manager'),
  required_role VARCHAR(40) NOT NULL CHECK (required_role = 'product_manager'),
  grant_reason TEXT NOT NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ
);
INSERT INTO operations_contact_email_grants(user_id, username, required_role, grant_reason)
SELECT id, username, role::text,
  '2026-12-03 Userauthorize: Pakko explicitly reconfirmed contact email write permission for existing account id=2 product_manager; customer and explicitly selected linked order only; no messages, payments, refunds, stock, status, address, DHL or user changes'
FROM users WHERE id = 2 AND username = 'product_manager' AND role::text = 'product_manager'
ON CONFLICT (user_id) DO NOTHING;

-- Receipt and original before/after evidence commit with both email changes.
-- No foreign-key cascade: retain correction evidence after historical cleanup.
CREATE TABLE IF NOT EXISTS customer_order_email_corrections (
  request_id UUID PRIMARY KEY,
  actor_id INTEGER NOT NULL,
  actor_name VARCHAR(100) NOT NULL,
  customer_id INTEGER NOT NULL,
  order_id VARCHAR(32) NOT NULL,
  old_customer_email VARCHAR(320),
  old_order_email VARCHAR(320),
  new_email VARCHAR(320) NOT NULL,
  reason TEXT NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  result JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS customer_order_email_corrections_order_idx
  ON customer_order_email_corrections(order_id, created_at);
