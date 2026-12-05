import { getPool } from "./db.js";

/**
 * Product QR pages are independent from marketing QR campaigns and barcodes.
 * This additive schema does not rewrite existing QR URLs or inventory records.
 */
export async function ensureProductQrSchema(): Promise<void> {
  const pool = await getPool();
  if (!pool) throw new Error("Database not available");

  await pool.query(`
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
    CREATE INDEX IF NOT EXISTS product_qr_tokens_article_idx
      ON product_qr_tokens (article_id, created_at);
    CREATE INDEX IF NOT EXISTS product_qr_tokens_batch_idx
      ON product_qr_tokens (batch_id) WHERE batch_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS product_qr_tokens_serial_unique_idx
      ON product_qr_tokens (serial_code) WHERE serial_code IS NOT NULL;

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
