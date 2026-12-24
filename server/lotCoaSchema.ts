import type { Pool } from "pg";

export async function ensureLotCoaSchema(pool: Pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wawi_batch_coa_links (
      batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
      drive_file_id VARCHAR(150) NOT NULL,
      title VARCHAR(240) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_by VARCHAR(100) NOT NULL,
      PRIMARY KEY (batch_id, drive_file_id),
      CHECK (drive_file_id ~ '^[A-Za-z0-9_-]{10,150}$')
    );

    CREATE TABLE IF NOT EXISTS wawi_supplier_lot_coas (
      supplier VARCHAR(200) NOT NULL,
      supplier_lot VARCHAR(100) NOT NULL,
      variant VARCHAR(200) NOT NULL,
      supplier_order VARCHAR(100) NOT NULL DEFAULT '',
      article_id INTEGER REFERENCES articles(id) ON DELETE SET NULL,
      drive_file_id VARCHAR(150) NOT NULL,
      title VARCHAR(240) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (supplier, supplier_lot, variant, drive_file_id),
      CHECK (drive_file_id ~ '^[A-Za-z0-9_-]{10,150}$')
    );
  `);
}
