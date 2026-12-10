import { randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { batches } from "../drizzle/schema.js";

type Transaction = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];
type LotInput = {
  articleId: number;
  articleName: string;
  supplier: string;
  reference?: string;
  registrationId?: string;
  purchaseOrderId?: number;
  purchaseOrderItemId?: number;
};

// Supplier references stay in admin records. Only batchNumber goes on the customer card.
export async function registerLot(tx: Transaction, input: LotInput) {
  const { articleId, articleName } = input;
  const supplier = input.supplier.trim();
  const reference = input.reference?.trim() || "";
  if (!supplier) throw new Error("Bitte einen Händler angeben.");
  await tx.execute(sql`SELECT pg_advisory_xact_lock(36912, ${articleId}::int)`);
  const ownCode = /^C-[0-9A-F]{16}$/i.test(reference);
  const identity = ownCode ? reference.toUpperCase() : reference;
  if (reference || input.registrationId) {
    const matches = await tx
      .select()
      .from(batches)
      .where(
        and(
          eq(batches.articleId, articleId),
          eq(batches.isActive, 1),
          sql`lower(btrim(coalesce(${batches.supplierName}, ''))) = lower(${supplier})`,
          sql`( (${identity} <> '' AND (${batches.batchNumber} = ${identity} OR EXISTS
        (SELECT 1 FROM product_lot_origins o WHERE o.batch_id=${batches.id} AND o.supplier_lot=${reference})))
        OR EXISTS (SELECT 1 FROM product_lot_origins o WHERE o.batch_id=${batches.id} AND o.registration_id=${input.registrationId ?? null}::uuid))`,
        ),
      )
      .limit(2);
    if (matches.length > 1)
      throw new Error("Mehrere Chargen gefunden. Bitte den eigenen Chargencode angeben.");
    if (matches.length) return { batch: matches[0], created: false };
    if (ownCode) throw new Error("Dieser Chargencode gehört nicht zu dieser Variante und diesem Händler.");
  }
  const code = "C-" + randomBytes(8).toString("hex").toUpperCase();
  const [batch] = await tx
    .insert(batches)
    .values({
      articleId,
      articleName,
      supplierName: supplier,
      batchNumber: code,
      purchaseOrderId: input.purchaseOrderId,
      purchaseOrderItemId: input.purchaseOrderItemId,
    })
    .returning();
  await tx.execute(sql`INSERT INTO product_lot_origins(batch_id,supplier_lot,internal_code,registration_id)
    VALUES(${batch.id},${reference || null},${code},${input.registrationId ?? null}::uuid)`);
  return { batch, created: true };
}
