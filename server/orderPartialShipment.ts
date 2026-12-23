import type { PoolClient } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { orders } from "../drizzle/schema.js";
import {
  persistAddressValidation, validateGermanAddress,
} from "./addressValidationService.js";
import { addressFingerprint, DhlLabelError } from "./dhlRelabelService.js";
import { prepareDhlLabel, requestDhlLabel } from "./dhlLabelPreparation.js";
import { normalizeCountryToAlpha3 } from "./dhlService.js";
import { PackError, packShippingConfig } from "./packShipment.js";
import { getDb, getPool } from "./db.js";
import { openShipmentLines, type ShipmentLine } from "./orderPartialShipmentState.js";
import { runOrderStatusFinancialTask, transitionOrderStatusInTransaction } from "./orderStatusService.js";

type Order = typeof orders.$inferSelect;
type Part = {
  id: string;
  parcel_number: number;
  status: "creating" | "rejected" | "unknown" | "label_ready" | "dispatched";
  tracking_number: string | null;
  items: ShipmentLine[];
  dispatched_at: Date | null;
};
type FindPackArticle = (db: PoolClient, orderId: string, itemId: number) => Promise<number | null>;

const selectedLine = z.object({
  itemId: z.number().int().positive(),
  quantity: z.number().int().positive().max(10000),
  batchId: z.number().int().positive().optional(),
}).strict();
const photoData = z.string().max(14_000_000).regex(/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/);
const createInput = z.object({
  requestId: z.string().uuid(),
  lines: z.array(selectedLine).min(1).max(100),
  weightGrams: z.number().int().positive().max(31500),
  photoData,
}).strict();

async function transaction<T>(work: (client: PoolClient) => Promise<T>) {
  const pool = await getPool();
  if (!pool) throw new PackError(503, "Datenbank derzeit nicht verfügbar.");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { client.release(); }
}

function requirePartialEligible(order: Order) {
  if (
    order.status !== "bezahlt" || !order.paidAt || order.shippedAt || order.cancelledAt
    || order.trackingCarrier || order.trackingNumber || order.shippingLabelUrl
  ) throw new PackError(409, "Teillieferungen sind für bezahlte Aufträge ohne bestehendes Versandlabel verfügbar.");
  if (/abholung|pickup|selbstabholer/i.test([order.internalNote, order.paymentMethod, order.deliveryType].join(" "))) {
    throw new PackError(409, "Dieser Auftrag ist zur Abholung vorgesehen.");
  }
}

async function lock(db: PoolClient, id: string) {
  const [order] = await drizzle(db).select().from(orders).where(eq(orders.orderId, id)).for("update");
  if (!order) throw new PackError(404, "Bestellung nicht gefunden.");
  return order;
}

export async function readPartialShipments(db: PoolClient, id: string) {
  const items = (await db.query<{ itemId: number; name: string; quantity: number }>(
    'SELECT id AS "itemId",name,quantity FROM order_items WHERE order_id=$1 ORDER BY id', [id],
  )).rows;
  const parcels = (await db.query<Part>(
    `SELECT id,parcel_number,
      CASE WHEN status='creating' AND created_at<now()-interval '2 minutes' THEN 'unknown' ELSE status END AS status,
      tracking_number,items,dispatched_at FROM order_partial_shipments WHERE order_id=$1 ORDER BY parcel_number`, [id],
  )).rows;
  return { parcels, lines: openShipmentLines(items, parcels.filter(parcel => parcel.status === "dispatched").map(parcel => parcel.items)) };
}

async function validateAddress(order: Order, required: boolean, actor: string) {
  if (!required) return;
  const input = {
    street: order.street, houseNumber: order.houseNumber, zip: order.zip, city: order.city, country: order.country,
    deliveryType: order.deliveryType === "packstation" ? "packstation" as const : "home" as const,
  };
  const result = await validateGermanAddress(input);
  await persistAddressValidation({
    input, result, context: "shipping_automation", customerId: order.customerId, orderId: order.orderId, confirmedBy: actor,
  });
  if (!["valid", "not_applicable"].includes(result.status)) throw new PackError(409, "Lieferadresse muss intern geprüft werden.");
}

export async function createPartialShipmentLabel(id: string, rawInput: unknown, actor: string, findPackArticle: FindPackArticle) {
  const input = createInput.parse(rawInput);
  const pool = await getPool();
  if (!pool) throw new PackError(503, "Datenbank derzeit nicht verfügbar.");
  const [order] = await drizzle(pool).select().from(orders).where(eq(orders.orderId, id));
  if (!order) throw new PackError(404, "Bestellung nicht gefunden.");
  requirePartialEligible(order);
  const country = normalizeCountryToAlpha3(order.country);
  if (country === "CHE") throw new PackError(409, "Für die Schweiz müssen Zollunterlagen pro Paket separat erstellt werden.");
  const configClient = await pool.connect();
  const config = await packShippingConfig(configClient).finally(() => configClient.release());
  if (!config.enabled) throw new PackError(409, "Die DHL-Automatik ist deaktiviert.");
  const station = ["packstation","postfiliale"].includes(order.deliveryType)
    || /^(packstation|postfiliale)\b/i.test(order.street);
  // A partial parcel has its own weight and uses standard DHL for domestic shipments.
  const shippingProfile = station ? config.packstationProfile : country === "DEU" ? "DHL_DE_STANDARD" : config.internationalProfile;
  await validateAddress(order, config.requireDhlAddressValidation, actor);
  const fingerprint = addressFingerprint(order);
  let prepared: Awaited<ReturnType<typeof prepareDhlLabel>>;
  try {
    prepared = await prepareDhlLabel(order, { shippingProfile, weightGrams: input.weightGrams });
  } catch (error) {
    if (error instanceof DhlLabelError) throw new PackError(error.status, error.message);
    throw error;
  }

  const reservation = await transaction(async db => {
    const current = await lock(db, id);
    requirePartialEligible(current);
    if (addressFingerprint(current) !== fingerprint) throw new PackError(409, "Die Lieferadresse wurde geändert. Bitte neu öffnen.");
    const { parcels, lines } = await readPartialShipments(db, id);
    const previous = parcels.find(parcel => parcel.id === input.requestId);
    if (previous) return { parcel: previous, reserved: false };
    if (parcels.some(parcel => !["dispatched", "rejected"].includes(parcel.status))) {
      throw new PackError(409, "Für diesen Auftrag gibt es bereits ein Paket mit laufender oder bereitstehender Labelbuchung.");
    }
    const [existing] = (await db.query(`SELECT
      EXISTS(SELECT 1 FROM dhl_label_generations WHERE order_id=$1 AND state<>'create_rejected') OR
      (NOT EXISTS(SELECT 1 FROM order_partial_shipments WHERE order_id=$1 AND status='dispatched') AND
       EXISTS(SELECT 1 FROM order_item_batches WHERE order_id=$1)) AS incompatible`, [id])).rows;
    if (existing.incompatible) throw new PackError(409, "Für den Auftrag gibt es schon eine normale Label- oder Chargenbuchung.");
    const remaining = new Map(lines.map(line => [line.itemId, line]));
    const manifest: ShipmentLine[] = [];
    for (const item of input.lines) {
      const line = remaining.get(item.itemId);
      if (!line || item.quantity > line.remaining) throw new PackError(409, "Die Paketmenge überschreitet eine offene Position.");
      remaining.delete(item.itemId);
      const articleId = item.batchId ? await findPackArticle(db, id, item.itemId) : null;
      if (item.batchId && !articleId) throw new PackError(409, "Die ausgewählte Charge konnte nicht eindeutig der Position zugeordnet werden.");
      if (articleId) {
        const alreadySelected = manifest.filter(line => line.batchId === item.batchId)
          .reduce((sum, line) => sum + line.quantity, 0);
        const batch = await db.query("SELECT 1 FROM batches WHERE id=$1 AND article_id=$2 AND is_active=1 AND remaining_qty >= $3", [item.batchId, articleId, item.quantity + alreadySelected]);
        if (!batch.rowCount) throw new PackError(409, "Die ausgewählte Charge hat für dieses Paket zu wenig Bestand.");
      }
      manifest.push({ ...item, name: line.name, ...(articleId ? { articleId } : {}) });
    }
    if (!parcels.some(parcel => parcel.status === "dispatched") &&
        manifest.reduce((sum, item) => sum + item.quantity, 0) === lines.reduce((sum, line) => sum + line.remaining, 0)) {
      throw new PackError(400, "Für eine vollständige Lieferung bitte den normalen Packabschluss verwenden.");
    }
    const number = Math.max(0, ...parcels.map(parcel => parcel.parcel_number)) + 1;
    const { rows } = await db.query<Part>(`
      INSERT INTO order_partial_shipments
        (id,order_id,parcel_number,items,photo_data,weight_grams,shipping_profile,recipient_fingerprint,status,actor)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'creating',$9)
      RETURNING id,parcel_number,status,tracking_number,items,dispatched_at`,
      [input.requestId, id, number, JSON.stringify(manifest), input.photoData, input.weightGrams, shippingProfile, fingerprint, actor],
    );
    return { parcel: rows[0], reserved: true };
  });
  if (!reservation.reserved) return reservation.parcel;

  prepared.shipmentInput.orderId = `${id}-T${reservation.parcel.parcel_number}`;
  let status: Part["status"] = "unknown";
  let tracking: string | null = null;
  let pdf: string | null = null;
  try {
    const carrier = await requestDhlLabel(prepared);
    tracking = carrier.trackingNumber || null;
    if (!carrier.success && carrier.outcome === "rejected" && !tracking) status = "rejected";
    if (carrier.success && tracking) {
      pdf = carrier.labelBase64 || null;
      if (pdf && Buffer.from(pdf, "base64").subarray(0, 5).equals(Buffer.from("%PDF-"))) status = "label_ready";
    }
  } catch {
    // A missing response cannot prove that the carrier did not create a label.
  }
  const { rows } = await pool.query<Part>(`UPDATE order_partial_shipments SET status=$2,tracking_number=$3,label_pdf=$4
    WHERE id=$1 AND status='creating'
    RETURNING id,parcel_number,status,tracking_number,items,dispatched_at`, [input.requestId, status, tracking, pdf]);
  if (!rows[0]) throw new PackError(409, "Labelbuchung konnte nicht bestätigt werden. Bitte prüfen.");
  return rows[0];
}

export async function partialShipmentDocument(db: PoolClient, orderId: string, shipmentId: string) {
  const result = await db.query(`SELECT label_pdf,status,recipient_fingerprint FROM order_partial_shipments
    WHERE order_id=$1 AND id=$2 AND status IN ('label_ready','dispatched')`, [orderId, shipmentId]);
  const parcel = result.rows[0];
  if (!parcel?.label_pdf) throw new PackError(404, "Versandlabel nicht verfügbar.");
  if (parcel.status === "label_ready") {
    const [order] = await drizzle(db).select().from(orders).where(eq(orders.orderId, orderId));
    if (!order || parcel.recipient_fingerprint !== addressFingerprint(order)) {
      throw new PackError(409, "Die Lieferadresse passt nicht mehr zum DHL-Label.");
    }
  }
  return { pdf: parcel.label_pdf as string };
}

export async function dispatchPartialShipment(db: PoolClient, orderId: string, shipmentId: string, actor: string) {
  const order = await lock(db, orderId);
  const result = await db.query<Part & { recipient_fingerprint: string }>(
    "SELECT id,parcel_number,status,tracking_number,items,dispatched_at,recipient_fingerprint FROM order_partial_shipments WHERE order_id=$1 AND id=$2 FOR UPDATE",
    [orderId, shipmentId],
  );
  const parcel = result.rows[0];
  if (!parcel) throw new PackError(404, "Teillieferung nicht gefunden.");
  if (parcel.status === "dispatched") return { complete: order.status === "versendet" };
  requirePartialEligible(order);
  if (parcel.status !== "label_ready" || !parcel.tracking_number) throw new PackError(409, "Für dieses Paket fehlt ein bestätigtes DHL-Label.");
  if (parcel.recipient_fingerprint !== addressFingerprint(order)) throw new PackError(409, "Die Lieferadresse passt nicht mehr zum DHL-Label.");

  for (const line of [...parcel.items].sort((a,b) => (a.batchId ?? 0) - (b.batchId ?? 0))) {
    if (!line.batchId || !line.articleId) continue;
    const booked = await db.query(`UPDATE batches SET remaining_qty=remaining_qty-$3,updated_at=now()
      WHERE id=$1 AND article_id=$2 AND is_active=1 AND remaining_qty >= $3 RETURNING batch_number`, [line.batchId, line.articleId, line.quantity]);
    if (!booked.rows.length) throw new PackError(409, "Die bestätigte Charge hat keinen ausreichenden Restbestand.");
    await db.query(`INSERT INTO order_item_batches
       (order_id,order_item_id,article_id,article_name,batch_id,batch_number,quantity,assigned_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
       [orderId,line.itemId,line.articleId,line.name,line.batchId,booked.rows[0].batch_number,line.quantity,actor]);
  }
  await db.query("UPDATE order_partial_shipments SET status='dispatched',dispatched_at=now() WHERE id=$1", [shipmentId]);
  const { lines } = await readPartialShipments(db, orderId);
  const complete = lines.length > 0 && lines.every(line => line.remaining === 0);
  if (!complete) return { complete };
  const tx = drizzle(db);
  await transitionOrderStatusInTransaction(tx, {
    orderId, status: "versendet", trackingCarrier: "DHL", trackingNumber: parcel.tracking_number,
    actor, completePartialShipment: true,
  });
  return async () => {
    const appDb = await getDb();
    if (appDb) await runOrderStatusFinancialTask(appDb, orderId, "versendet").catch(() => {});
    return { complete };
  };
}
