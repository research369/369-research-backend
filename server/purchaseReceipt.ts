import { createHash } from "node:crypto";
import { z } from "zod";
import { eq, sql } from "drizzle-orm";
import { articles, batches, purchaseOrderItems, purchaseOrders } from "../drizzle/schema.js";
import { getDb } from "./db.js";
import { registerLot } from "./articleLot.js";
import { applyStockMovement } from "./stockMovementService.js";
import { adminProcedure } from "./trpc.js";

const id = z.number().int().positive();
const qty = z.number().int().nonnegative().max(2147483647);
const reference = z.string().trim().max(100).default("");
const line = z.object({ itemId: id, articleId: id, expected: qty, total: qty, reference });
const inputSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("order"),
    requestId: z.string().uuid(),
    orderId: id,
    lines: z.array(line).min(1).max(500),
  }),
  z.object({
    mode: z.literal("direct"),
    requestId: z.string().uuid(),
    articleId: id,
    supplier: z.string().trim().min(1).max(200),
    quantity: qty.min(1),
    reference,
  }),
]);
type Booking = {
  orderId: number;
  lines: {
    itemId: number;
    articleId: number;
    batchId: number;
    code: string;
    quantity: number;
    movementId: number;
  }[];
};

export const bookReceipt = adminProcedure.input(inputSchema).mutation(async ({ input, ctx }) => {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  return db.transaction(async (tx) => {
    const claim = await tx.execute(sql`INSERT INTO purchase_receipt_bookings(request_id,fingerprint)
      VALUES(${input.requestId},${fingerprint}) ON CONFLICT DO NOTHING RETURNING request_id`);
    if (!claim.rowCount) {
      const row = (
        await tx.execute(
          sql`SELECT fingerprint,result FROM purchase_receipt_bookings WHERE request_id=${input.requestId}`,
        )
      ).rows[0];
      if (row?.fingerprint !== fingerprint || !row.result)
        throw new Error("Diese Buchungsnummer wurde bereits verwendet.");
      return row.result as Booking;
    }

    let orderId: number;
    let lines: z.infer<typeof line>[];
    if (input.mode === "direct") {
      const [article] = await tx.select().from(articles).where(eq(articles.id, input.articleId));
      if (!article) throw new Error("Variante nicht gefunden.");
      const [order] = await tx
        .insert(purchaseOrders)
        .values({ poNumber: "WE-" + input.requestId, supplierName: input.supplier, orderDate: new Date() })
        .returning();
      const [item] = await tx
        .insert(purchaseOrderItems)
        .values({
          purchaseOrderId: order.id,
          articleId: article.id,
          sku: article.sku,
          name: article.name,
          orderedQty: input.quantity,
        })
        .returning();
      orderId = order.id;
      lines = [
        {
          itemId: item.id,
          articleId: article.id,
          expected: 0,
          total: input.quantity,
          reference: input.reference,
        },
      ];
    } else {
      orderId = input.orderId;
      lines = input.lines;
    }

    const [order] = await tx
      .select()
      .from(purchaseOrders)
      .where(eq(purchaseOrders.id, orderId))
      .for("update");
    if (!order || order.status === "abgeschlossen")
      throw new Error("Die Bestellung fehlt oder ist abgeschlossen.");
    const items = await tx
      .select()
      .from(purchaseOrderItems)
      .where(eq(purchaseOrderItems.purchaseOrderId, orderId))
      .for("update");
    const result: Booking = { orderId, lines: [] };
    if (new Set(lines.map((l) => l.itemId)).size !== lines.length)
      throw new Error("Position doppelt angegeben.");
    for (const entry of [...lines].sort((a, b) => a.articleId - b.articleId || a.itemId - b.itemId)) {
      const item = items.find((row) => row.id === entry.itemId);
      if (
        !item ||
        item.receivedQty !== entry.expected ||
        (item.articleId !== null && item.articleId !== entry.articleId)
      )
        throw new Error("Position inzwischen geändert. Bitte Wareneingang neu laden.");
      const increase = entry.total - entry.expected;
      if (increase <= 0)
        throw new Error("Die erhaltene Gesamtmenge muss größer als der gebuchte Stand sein.");
      const [article] = await tx
        .select()
        .from(articles)
        .where(eq(articles.id, entry.articleId))
        .for("update");
      if (!article?.isActive) throw new Error("Bitte eine aktive Artikelvariante auswählen.");
      const { batch } = await registerLot(tx, {
        articleId: article.id,
        articleName: article.name,
        supplier: order.supplierName,
        reference: entry.reference,
        purchaseOrderId: orderId,
        purchaseOrderItemId: item.id,
      });
      const movement = await applyStockMovement(tx, {
        articleId: article.id,
        sku: article.sku,
        expectedStock: article.stock,
        change: increase,
        type: "wareneingang",
        reason: `Wareneingang ${order.poNumber} · ${batch.batchNumber}`,
        actor: ctx.user.username,
      });
      await tx
        .update(batches)
        .set({
          quantity: sql`${batches.quantity}+${increase}`,
          remainingQty: sql`${batches.remainingQty}+${increase}`,
          receivedDate: sql`coalesce(${batches.receivedDate},now())`,
          updatedAt: new Date(),
        })
        .where(eq(batches.id, batch.id));
      await tx
        .update(purchaseOrderItems)
        .set({
          receivedQty: entry.total,
          articleId: article.id,
          batchNumber: batch.batchNumber,
          receivedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(purchaseOrderItems.id, item.id));
      item.receivedQty = entry.total;
      result.lines.push({
        itemId: item.id,
        articleId: article.id,
        batchId: batch.id,
        code: batch.batchNumber,
        quantity: increase,
        movementId: movement.movementId,
      });
    }
    await tx
      .update(purchaseOrders)
      .set({
        status: items.every((item) => item.receivedQty >= item.orderedQty)
          ? "vollständig"
          : "teilweise_eingetroffen",
        receivedDate: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(purchaseOrders.id, orderId));
    await tx.execute(
      sql`UPDATE purchase_receipt_bookings SET result=${JSON.stringify(result)}::jsonb WHERE request_id=${input.requestId}`,
    );
    return result;
  });
});
