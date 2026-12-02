-- Stage-only. AFTER unchanged runtime init creates priority_order_tasks;
-- BEFORE any quote/create. Original integration source: precisionCommerce.postgres.test.ts:69-72.
-- All task UPDATEs are suppressed, including payment/metrics. Durable obligations stay pending.
CREATE OR REPLACE FUNCTION precision_tasks_no_provider() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
DROP TRIGGER IF EXISTS precision_task_claim_block ON priority_order_tasks;
CREATE TRIGGER precision_task_claim_block BEFORE UPDATE ON priority_order_tasks
FOR EACH ROW EXECUTE FUNCTION precision_tasks_no_provider();
