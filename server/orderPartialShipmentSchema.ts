import { getPool } from "./db.js";

let ready = false;
export const isOrderPartialShipmentSchemaReady = () => ready;

export async function ensureOrderPartialShipmentSchema() {
  const pool = await getPool();
  if (!pool) throw Error("Database unavailable");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS order_partial_shipments (
      id uuid PRIMARY KEY,
      order_id varchar(32) NOT NULL,
      parcel_number integer NOT NULL CHECK (parcel_number > 0),
      items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array'),
      photo_data text NOT NULL,
      weight_grams integer NOT NULL CHECK (weight_grams > 0),
      shipping_profile text NOT NULL,
      recipient_fingerprint text NOT NULL,
      status text NOT NULL CHECK (status IN ('creating','rejected','unknown','label_ready','dispatched')),
      tracking_number text UNIQUE,
      label_pdf text,
      actor text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      dispatched_at timestamptz,
      UNIQUE (order_id, parcel_number)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS order_partial_one_pending_idx
      ON order_partial_shipments(order_id) WHERE status IN ('creating','unknown','label_ready');
  `);
  ready = true;
}
