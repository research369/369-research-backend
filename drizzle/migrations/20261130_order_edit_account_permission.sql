-- Explicit owner authorization: normal edit of ONE existing order by ONE account.
-- No role-wide edit/payment/refund/user access; replay never removes revocations.
BEGIN;
ALTER TABLE operations_account_capability_grants ADD COLUMN IF NOT EXISTS order_id VARCHAR(32);
ALTER TABLE operations_account_capability_grants DROP CONSTRAINT IF EXISTS operations_account_capability_grants_capability_check;
ALTER TABLE operations_account_capability_grants ADD CONSTRAINT operations_account_capability_grants_capability_check
  CHECK (capability IN ('operations_read','partner_credit_adjust','order_cleanup','campaign_settings','order_edit')) NOT VALID;
ALTER TABLE operations_account_capability_grants VALIDATE CONSTRAINT operations_account_capability_grants_capability_check;
ALTER TABLE operations_account_capability_grants DROP CONSTRAINT IF EXISTS operations_account_capability_grants_order_scope_check;
ALTER TABLE operations_account_capability_grants ADD CONSTRAINT operations_account_capability_grants_order_scope_check
  CHECK ((capability='order_edit' AND order_id IS NOT NULL AND length(order_id)>0) OR (capability<>'order_edit' AND order_id IS NULL)) NOT VALID;
ALTER TABLE operations_account_capability_grants VALIDATE CONSTRAINT operations_account_capability_grants_order_scope_check;
INSERT INTO operations_account_capability_grants(user_id,username,required_role,capability,order_id,grant_reason)
SELECT id,username,role::text,'order_edit','369-11389',
  '2026-11-30 Userauthorize: Pakko explicitly authorized removing unexpected normal paid-order edit restriction and adding 1x3G10mg with15% discount to order369-11389; existing account id2 product_manager ONLY this order; no payment/refund/status/user access'
FROM users WHERE id=2 AND username='product_manager' AND role::text='product_manager'
ON CONFLICT DO NOTHING;
COMMIT;
