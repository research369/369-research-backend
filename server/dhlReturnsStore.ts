import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { getPool } from "./db.js";
import { ensureDhlReturnsSchema, markDhlReturnsSchemaUnavailable } from "./dhlReturnsSchema.js";
import { DhlReturnsError, type ReturnsStore, type ReturnDraft, type ReturnRecord, type ReturnOperation, type ReturnSession } from "./dhlReturnsService.js";

// List/detail never select binary documents. Only the authenticated document route does.
const recordColumns = `id, customer_id, customer_name, order_id, receiver_id, sender, note, status,
  tracking_number, retoure_id, pdf IS NOT NULL AS has_pdf, qr IS NOT NULL AS has_qr, error, created_at, updated_at`;
function record(row: any): ReturnRecord {
  return { id: row.id, customerId: Number(row.customer_id), customerName: row.customer_name, orderId: row.order_id,
    receiverId: row.receiver_id, sender: row.sender, note: row.note, status: row.status, trackingNumber: row.tracking_number,
    retoureId: row.retoure_id, hasPdf: row.has_pdf, hasQr: row.has_qr, error: row.error,
    createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString() };
}
export class PgDhlReturnsStore implements ReturnsStore {
  constructor(private poolProvider: typeof getPool = getPool, private ensure: () => Promise<void> = () => ensureDhlReturnsSchema(poolProvider)) {}
  private async pool() {
    try { await this.ensure(); } catch { throw new DhlReturnsError(503, "RETURNS_UNAVAILABLE", "Retourenspeicherung derzeit nicht verfügbar. Andere Geschäftsabläufe bleiben unverändert."); }
    const pool = await this.poolProvider();
    if (!pool) throw new DhlReturnsError(503, "RETURNS_UNAVAILABLE", "Retourendatenbank nicht verfügbar.");
    return pool;
  }
  private invalidate(error: unknown) {
    if (["42P01", "42703", "42501"].includes(String((error as any)?.code))) markDhlReturnsSchemaUnavailable();
  }
  private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await (await this.pool()).connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT"); return result;
    } catch (error) { await client.query("ROLLBACK").catch(() => {}); this.invalidate(error); throw error; }
    finally { client.release(); }
  }
  async draft(input: ReturnDraft, hash: string, actor: string): Promise<ReturnRecord> {
    return this.transaction(async client => {
      // Cross-instance serialization of creation UUID, before a return row exists.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 36945))", [`dhl-return-draft:${input.requestId}`]);
      const existing = await client.query(`SELECT ${recordColumns}, payload_hash FROM dhl_returns WHERE request_id=$1`, [input.requestId]);
      if (existing.rows[0]) {
        if (existing.rows[0].payload_hash !== hash) throw new DhlReturnsError(409, "IDEMPOTENCY_CONFLICT", "Request-UUID gehört zu anderen Retourendaten.");
        return record(existing.rows[0]);
      }
      const customer = await client.query("SELECT id, name FROM customers WHERE id=$1 FOR KEY SHARE", [input.customerId]);
      if (!customer.rows[0]) throw new DhlReturnsError(404, "CUSTOMER_NOT_FOUND", "Kunde nicht gefunden.");
      if (input.orderId) {
        // Actual schema is orders.customer_id, not email/name heuristics or a camelCase SQL field.
        const order = await client.query("SELECT order_id, customer_id FROM orders WHERE order_id=$1 FOR SHARE", [input.orderId]);
        if (!order.rows[0]) throw new DhlReturnsError(404, "ORDER_NOT_FOUND", "Interne Bestellung nicht gefunden.");
        if (Number(order.rows[0].customer_id) !== input.customerId || order.rows[0].customer_id == null) throw new DhlReturnsError(422, "CUSTOMER_ORDER_MISMATCH", "Interne Bestellung gehört nicht zum ausgewählten Kunden.");
      }
      const inserted = await client.query(`INSERT INTO dhl_returns
        (id, request_id, payload_hash, customer_id, customer_name, order_id, receiver_id, sender, note, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${recordColumns}`,
        [randomUUID(), input.requestId, hash, input.customerId, customer.rows[0].name, input.orderId, input.receiverId, input.sender, input.note, actor]);
      return record(inserted.rows[0]);
    });
  }
  async list(): Promise<ReturnRecord[]> {
    try { const rows = await (await this.pool()).query(`SELECT ${recordColumns} FROM dhl_returns ORDER BY created_at DESC, id DESC LIMIT 100`); return rows.rows.map(record); }
    catch (error) { this.invalidate(error); throw error; }
  }
  async byRequest(requestId: string): Promise<ReturnRecord | null> {
    try {
      const found = await (await this.pool()).query(`SELECT ${recordColumns} FROM dhl_returns WHERE request_id=$1`, [requestId]);
      return found.rows[0] ? record(found.rows[0]) : null;
    } catch (error) { this.invalidate(error); throw error; }
  }
  async withReturn<T>(id: string, work: (session: ReturnSession) => Promise<T>): Promise<T> {
    return this.transaction(async client => {
      // Lock serializes only this return. No order label/status/stock lock or write.
      const found = await client.query(`SELECT ${recordColumns} FROM dhl_returns WHERE id=$1 FOR UPDATE`, [id]);
      if (!found.rows[0]) throw new DhlReturnsError(404, "RETURN_NOT_FOUND", "Retoure nicht gefunden.");
      const saved = await client.query("SELECT * FROM dhl_return_operations WHERE return_id=$1 ORDER BY created_at", [id]);
      const operations: ReturnOperation[] = saved.rows.map(r => ({ requestId: r.request_id, returnId: r.return_id, payloadHash: r.payload_hash, requestPayload: r.request_payload, receiverSnapshot: r.receiver_snapshot, state: r.state, result: r.result, actor: r.actor }));
      const session: ReturnSession = {
        record: record(found.rows[0]), operations,
        async saveRecord(r, outcome) {
          const values: unknown[] = [r.status, r.trackingNumber, r.retoureId, r.error, r.updatedAt, id];
          let documents = "";
          if (outcome) { values.push(outcome.pdf, outcome.qr, outcome.internationalShipmentNo); documents = ", pdf=COALESCE($7,pdf), qr=COALESCE($8,qr), international_shipment_no=COALESCE($9,international_shipment_no)"; }
          await client.query(`UPDATE dhl_returns SET status=$1, tracking_number=COALESCE($2,tracking_number), retoure_id=COALESCE($3,retoure_id), error=$4, updated_at=$5${documents} WHERE id=$6`, values);
          session.record = r;
        },
        async saveOperation(o) {
          // UUID is globally unique for label requests; an UUID from another return is a conflict.
          const result = await client.query(`INSERT INTO dhl_return_operations(request_id,return_id,payload_hash,request_payload,receiver_snapshot,state,result,actor,finished_at)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $6='pending' THEN NULL ELSE NOW() END)
            ON CONFLICT(request_id) DO UPDATE SET state=EXCLUDED.state,result=EXCLUDED.result,finished_at=EXCLUDED.finished_at
              WHERE dhl_return_operations.return_id=EXCLUDED.return_id AND dhl_return_operations.payload_hash=EXCLUDED.payload_hash
            RETURNING request_id`, [o.requestId, id, o.payloadHash, o.requestPayload, o.receiverSnapshot, o.state, o.result, o.actor]);
          if (!result.rowCount) throw new DhlReturnsError(409, "IDEMPOTENCY_CONFLICT", "Label-Request-UUID gehört zu einer anderen Retoure.");
          const index = operations.findIndex(v => v.requestId === o.requestId); if (index < 0) operations.push(o); else operations[index] = o;
        },
      };
      return work(session);
    });
  }
  async document(id: string, type: "pdf" | "qr"): Promise<Buffer> {
    try {
      const result = await (await this.pool()).query(`SELECT ${type === "pdf" ? "pdf" : "qr"} AS content FROM dhl_returns WHERE id=$1`, [id]);
      if (!result.rows[0]) throw new DhlReturnsError(404, "RETURN_NOT_FOUND", "Retoure nicht gefunden.");
      const content = result.rows[0].content;
      if (!Buffer.isBuffer(content) || !content.length) throw new DhlReturnsError(404, "DOCUMENT_NOT_FOUND", "Kein gespeichertes DHL-Dokument dieses Typs vorhanden.");
      return content;
    } catch (error) { this.invalidate(error); throw error; }
  }
}
