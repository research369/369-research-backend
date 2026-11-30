-- Owner authorization, 2026-11-30: Manuel Moser may buy normally and use general
-- promotions, but no Partner/Creator/KWK codes or credit. No financial write.
CREATE TABLE IF NOT EXISTS partner_benefit_blocks (
  partner_id INTEGER PRIMARY KEY REFERENCES partners(id) ON DELETE RESTRICT,
  customer_email TEXT NOT NULL,
  customer_phone TEXT,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS partner_benefit_block_receipts (
  migration_key TEXT PRIMARY KEY,
  partner_id INTEGER NOT NULL REFERENCES partners(id) ON DELETE RESTRICT,
  before_state JSONB NOT NULL,
  after_state JSONB NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DO $migration$
DECLARE
  owner_row partners%ROWTYPE;
  before_snapshot JSONB;
  after_snapshot JSONB;
  contact_phone TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM partner_benefit_block_receipts
      WHERE migration_key='20261130_manuel_partner_benefit_block') THEN RETURN; END IF;
  SELECT * INTO owner_row FROM partners WHERE id=9 FOR UPDATE;
  -- Fresh/non-production databases with no target are a safe no-op.
  IF NOT FOUND THEN RETURN; END IF;
  IF trim(owner_row.name) <> 'Manuel Moser'
      OR lower(trim(owner_row.email)) <> 'manuel.moser@mail.ch'
      OR owner_row.partner_number <> 'P-1225' THEN
    RAISE EXCEPTION 'manuel_partner_block_identity_mismatch';
  END IF;
  contact_phone := NULLIF(regexp_replace(COALESCE(owner_row.phone,''),'[^0-9]','','g'),'');
  PERFORM id FROM partner_codes WHERE partner_id=9 ORDER BY id FOR UPDATE;
  PERFORM id FROM kwk_accounts WHERE lower(trim(email))='manuel.moser@mail.ch'
    AND deleted_at IS NULL ORDER BY id FOR UPDATE;
  before_snapshot := jsonb_build_object(
    'partner',jsonb_build_object('id',9,'isActive',owner_row.is_active,
      'sessionVersion',owner_row.session_version,'creditBalance',owner_row.credit_balance),
    'codes',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'code',display_code,'isActive',is_active) ORDER BY id)
      FROM partner_codes WHERE partner_id=9),'[]'::jsonb),
    'kwkAccounts',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'status',status,'sessionVersion',session_version) ORDER BY id)
      FROM kwk_accounts WHERE lower(trim(email))='manuel.moser@mail.ch' AND deleted_at IS NULL),'[]'::jsonb)
  );
  INSERT INTO partner_benefit_blocks(partner_id,customer_email,customer_phone,reason)
    VALUES(9,'manuel.moser@mail.ch',contact_phone,
      'Pakko 2026-11-30: Manuel Moser Partnerfunktionen gesperrt; nur reguläre Käufe und allgemeine Aktionscodes, kein Partner-/Creator-/KWK-Code und kein Guthabeneinsatz. Historische Buchungen bleiben erhalten.');
  UPDATE partners SET is_active=0,session_version=session_version+1,updated_at=NOW() WHERE id=9;
  UPDATE partner_codes SET is_active=FALSE,updated_at=NOW() WHERE partner_id=9 AND is_active=TRUE;
  UPDATE kwk_accounts SET status='gesperrt',session_version=session_version+1,updated_at=NOW()
    WHERE lower(trim(email))='manuel.moser@mail.ch' AND deleted_at IS NULL;
  after_snapshot := jsonb_build_object(
    'partner',jsonb_build_object('id',9,'isActive',0,'sessionVersion',owner_row.session_version+1,
      'creditBalance',owner_row.credit_balance),
    'codes',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'code',display_code,'isActive',is_active) ORDER BY id)
      FROM partner_codes WHERE partner_id=9),'[]'::jsonb),
    'kwkAccounts',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'status',status,'sessionVersion',session_version) ORDER BY id)
      FROM kwk_accounts WHERE lower(trim(email))='manuel.moser@mail.ch' AND deleted_at IS NULL),'[]'::jsonb)
  );
  INSERT INTO partner_benefit_block_receipts(migration_key,partner_id,before_state,after_state)
    VALUES('20261130_manuel_partner_benefit_block',9,before_snapshot,after_snapshot);
END $migration$;
