import { and, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { batches } from "../drizzle/schema.js";

type Transaction = Parameters<Parameters<NodePgDatabase["transaction"]>[0]>[0];

// Both goods receipt and QR registration use this lock before finding or creating a lot.
export async function findLot(tx: Transaction, articleId: number, lot: string, supplier: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(36912, ${articleId}::int)`);
  const matches = await tx.select().from(batches).where(and(
    eq(batches.articleId, articleId), eq(batches.isActive, 1),
    sql`btrim(${batches.batchNumber}) = ${lot.trim()}`,
    sql`lower(btrim(coalesce(${batches.supplierName}, ''))) = lower(${supplier.trim()})`,
  )).limit(2);
  if (matches.length > 1) throw new Error("Mehrere Chargen für diese LOT und diesen Lieferanten vorhanden. Bitte die Zuordnung prüfen.");
  return matches[0];
}
