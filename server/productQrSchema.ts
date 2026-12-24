import { getPool } from "./db.js";

/**
 * Product QR pages are independent from marketing QR campaigns and barcodes.
 * This additive schema does not rewrite existing QR URLs or inventory records.
 */
export async function ensureProductQrSchema(): Promise<void> {
  const pool = await getPool();
  if (!pool) throw new Error("Database not available");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS product_qr_batch_measurements (
      batch_id INTEGER PRIMARY KEY,
      mean_mg NUMERIC(12,4) NOT NULL CHECK (mean_mg > 0),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS product_qr_pages (
      article_id INTEGER PRIMARY KEY,
      display_name TEXT,
      strength_label VARCHAR(100),
      protocol_text TEXT NOT NULL DEFAULT '',
      product_note TEXT NOT NULL DEFAULT '',
      recommended_shop_product_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      video_entries JSONB NOT NULL DEFAULT '[]'::jsonb,
      coa_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_by VARCHAR(100),
      CONSTRAINT product_qr_recommendations_array_check
        CHECK (jsonb_typeof(recommended_shop_product_ids) = 'array'),
      CONSTRAINT product_qr_recommendations_limit_check
        CHECK (jsonb_array_length(recommended_shop_product_ids) <= 3)
    );
    ALTER TABLE product_qr_pages ADD COLUMN IF NOT EXISTS display_name TEXT;
    ALTER TABLE product_qr_pages ADD COLUMN IF NOT EXISTS strength_label VARCHAR(100);
    ALTER TABLE product_qr_pages ADD COLUMN IF NOT EXISTS video_entries JSONB NOT NULL DEFAULT '[]'::jsonb;

    ALTER TABLE product_qr_pages ADD COLUMN IF NOT EXISTS card_fields JSONB;
    ALTER TABLE product_qr_pages ADD COLUMN IF NOT EXISTS hidden_channels TEXT[] NOT NULL DEFAULT '{}';

    CREATE TABLE IF NOT EXISTS wawi_supplier_profiles (
      name_key TEXT PRIMARY KEY,
      name VARCHAR(200) NOT NULL,
      contact TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      CHECK (name_key = lower(btrim(name)) AND name_key <> '')
    );

    CREATE TABLE IF NOT EXISTS product_lot_origins (
      batch_id INTEGER PRIMARY KEY,
      supplier_lot VARCHAR(100),
      internal_code VARCHAR(24) UNIQUE NOT NULL,
      registration_id UUID UNIQUE
    );
    CREATE TABLE IF NOT EXISTS purchase_receipt_bookings (
      request_id UUID PRIMARY KEY, fingerprint TEXT NOT NULL, result JSONB,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS product_qr_tokens (
      token VARCHAR(80) PRIMARY KEY,
      article_id INTEGER NOT NULL,
      batch_id INTEGER,
      serial_code VARCHAR(200),
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_by VARCHAR(100),
      CONSTRAINT product_qr_token_format_check CHECK (token ~ '^[A-Za-z0-9_-]{8,80}$')
    );
    ALTER TABLE product_qr_tokens ADD COLUMN IF NOT EXISTS is_lot_label BOOLEAN NOT NULL DEFAULT FALSE
      CHECK (NOT is_lot_label OR (batch_id IS NOT NULL AND serial_code IS NULL));
    CREATE UNIQUE INDEX IF NOT EXISTS product_qr_tokens_one_lot_label_idx
      ON product_qr_tokens (article_id, batch_id) WHERE is_lot_label;
    CREATE INDEX IF NOT EXISTS product_qr_tokens_article_idx
      ON product_qr_tokens (article_id, created_at);
    CREATE INDEX IF NOT EXISTS product_qr_tokens_batch_idx
      ON product_qr_tokens (batch_id) WHERE batch_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS product_qr_tokens_serial_unique_idx
      ON product_qr_tokens (serial_code) WHERE serial_code IS NOT NULL;

    -- Each new physical article receives its first printable label within the article transaction.
    CREATE OR REPLACE FUNCTION qr_first_article_label() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO product_qr_tokens(token,article_id,updated_by)
      VALUES (replace(gen_random_uuid()::text,'-',''), NEW.id, 'article.create');
      RETURN NEW;
    END $$;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='articles'::regclass AND tgname='qr_first_article_label') THEN
        CREATE TRIGGER qr_first_article_label AFTER INSERT ON articles
          FOR EACH ROW EXECUTE FUNCTION qr_first_article_label();
      END IF;
    END $$;

    CREATE TABLE IF NOT EXISTS product_qr_documents (
      id VARCHAR(36) PRIMARY KEY,
      article_id INTEGER NOT NULL,
      batch_id INTEGER,
      title VARCHAR(240) NOT NULL,
      original_filename VARCHAR(255) NOT NULL,
      object_key VARCHAR(180) NOT NULL UNIQUE,
      content_type VARCHAR(80) NOT NULL CHECK (content_type IN ('application/pdf','image/jpeg','image/png')),
      size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 8388608),
      is_public BOOLEAN NOT NULL DEFAULT FALSE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      created_by VARCHAR(100),
      updated_by VARCHAR(100)
    );
    CREATE INDEX IF NOT EXISTS product_qr_documents_article_idx
      ON product_qr_documents (article_id, is_active, created_at DESC);
    CREATE INDEX IF NOT EXISTS product_qr_documents_batch_idx
      ON product_qr_documents (batch_id) WHERE batch_id IS NOT NULL;
  `);
}
