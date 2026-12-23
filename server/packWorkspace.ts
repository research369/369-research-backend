import {
  PackError,
  bookPackLabel,
  packShippingConfig,
  currentPackLabel,
  markPackShipped,
} from "./packShipment.js";
import { FREE_BAC_WATER_PRODUCT_ID, FREE_BAC_WATER_THRESHOLD, isVialForm, isCampaignExcludedForm } from "./freeBacWaterService.js";
import { resolveProductQr, scannedProductToken } from "./productQrScan.js";
import { packSourceFingerprint } from "./packLineIdentity.js";
import { buildCartridgeLabel, buildCartridgeLabelFromBatch, cartridgeScanSummary, packCartridgeScans } from "./packCartridgeLabels.js";
import { createHash, randomBytes } from "node:crypto";
import { Router, type Request } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import { storeFirstPackingPhoto } from "./storeFirstPackingPhoto.js";
import { getUserFromRequest } from "./auth.js";
import { getPool } from "./db.js";
import { ensureOrderPartialShipmentSchema, isOrderPartialShipmentSchemaReady } from "./orderPartialShipmentSchema.js";
import {
  createPartialShipmentLabel, dispatchPartialShipment, partialShipmentDocument, readPartialShipments,
} from "./orderPartialShipment.js";

export async function ensurePackWorkspace() {
  const pool = await getPool();
  if (!pool) throw Error("Database unavailable");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pack_operators (
      id serial PRIMARY KEY, label text NOT NULL, digest text UNIQUE NOT NULL, active boolean NOT NULL DEFAULT true
    );
    CREATE TABLE IF NOT EXISTS pack_assignments (
      order_id varchar(32) PRIMARY KEY REFERENCES orders(order_id) ON DELETE CASCADE,
      operator_id integer NOT NULL REFERENCES pack_operators(id)
    );
    ALTER TABLE pack_assignments ADD COLUMN IF NOT EXISTS photo_manifest text, ADD COLUMN IF NOT EXISTS issued_generation uuid;
    CREATE INDEX IF NOT EXISTS pack_assignments_operator ON pack_assignments(operator_id);
    CREATE TABLE IF NOT EXISTS pack_dispatch_progress (
      order_id varchar(32) PRIMARY KEY REFERENCES orders(order_id) ON DELETE CASCADE,
      photo_manifest text NOT NULL, issued_generation uuid
    );
    INSERT INTO pack_dispatch_progress(order_id,photo_manifest,issued_generation)
      SELECT order_id,photo_manifest,issued_generation FROM pack_assignments WHERE photo_manifest IS NOT NULL
      ON CONFLICT(order_id) DO NOTHING;
    CREATE TABLE IF NOT EXISTS pack_line_articles (
      item_id integer NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
      article_id integer NOT NULL REFERENCES articles(id), units integer NOT NULL CHECK(units > 0),
      source_hash text NOT NULL, PRIMARY KEY(item_id, article_id)
    );
    CREATE TABLE IF NOT EXISTS pack_unit_scans (
      order_id varchar(32) NOT NULL REFERENCES orders(order_id) ON DELETE CASCADE, request_id uuid NOT NULL,
      line_key text NOT NULL, sku text NOT NULL, actor text NOT NULL, scanned_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(order_id,request_id)
    );
    ALTER TABLE pack_unit_scans ADD COLUMN IF NOT EXISTS qr_token varchar(80),
      ADD COLUMN IF NOT EXISTS batch_id integer;
    CREATE INDEX IF NOT EXISTS pack_unit_scans_qr_token_idx ON pack_unit_scans(qr_token) WHERE qr_token IS NOT NULL;
  `);
  await ensureOrderPartialShipmentSchema();
}

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const barcode = z.string().regex(/^\d{2}[A-Z]{2}\d+(?:\.\d+)?[A-Z]{2}$/);
type Actor = { kind: "external" | "admin" | "packing"; id: number };
async function authenticate(req: Request, db: PoolClient): Promise<Actor> {
  const header = req.headers.authorization || "";
  if (header.startsWith("Bearer pack_")) {
    const { rows } = await db.query(
      "SELECT id FROM pack_operators WHERE active AND digest=$1 FOR SHARE",
      [hash(header.slice(7))],
    );
    if (rows.length) return { kind: "external", id: rows[0].id };
  } else {
    const user = await getUserFromRequest(req);
    const role: string | undefined = user?.role;
    if (user && (role === "admin" || role === "packing"))
      return { kind: role, id: user.id };
  }
  throw new PackError(401, "Zugang nicht gültig.");
}
// Use current order state so previously paid orders and new payments enter the same queue.
function shippingQueue() {
  const normal = `status='bezahlt' AND shipped_at IS NULL AND delivered_at IS NULL AND cancelled_at IS NULL
    AND concat_ws(' ',internal_note,payment_method::text,shipping_country,country,delivery_type) !~* 'abholung|pickup|selbstabholer'`;
  return isOrderPartialShipmentSchemaReady() ? normal + ` AND NOT EXISTS (
    SELECT 1 FROM order_partial_shipments p WHERE p.order_id=orders.order_id AND p.status<>'rejected'
  )` : normal;
}
async function openOrder(db: PoolClient, actor: Actor, id: string) {
  const { rows } = await db.query(
    `SELECT order_id,first_name,last_name,company,street,house_number,zip,city,country,delivery_type,dhl_post_number
    FROM orders WHERE order_id=$1 AND ${actor.kind === "external" ? shippingQueue() : "status IN ('offen','bezahlt')"} FOR UPDATE`,
    [id],
  );
  if (!rows.length) throw new PackError(404, "Packauftrag nicht verfügbar.");
  return rows[0];
}
// Only used for scan routing. Keep existing JSON and photo proofs unchanged.
const checkoutWater = Symbol("checkoutWater");
const hasPackLabel = `(b.barcode_value=a.sku AND b.symbology='CODE128' OR
   b.article_id IS NULL AND a.is_active=1 AND EXISTS
     (SELECT 1 FROM product_qr_tokens t WHERE t.article_id=a.id AND t.is_active))`;

// Restrict the manifest to the exact physical article identity. A changed order line invalidates manual bindings and scans.

export async function packLines(db: PoolClient, id: string, articleId: number | null = null) {
  const { rows } = await db.query(
    `WITH items AS (
    SELECT 'i' AS origin,i.id::text AS source_id,coalesce(m.article_id,i.article_id,legacy.article_id,configured.article_id) AS article_id,
      coalesce(m.units,i.quantity) AS quantity,${packSourceFingerprint} AS version
    FROM order_items i LEFT JOIN pack_line_articles m ON m.item_id=i.id AND m.source_hash=${packSourceFingerprint}
    LEFT JOIN LATERAL (
      -- Original checkout gift, identified by its exact stored position and unique catalog link.
      SELECT min(a.id) AS article_id FROM articles a
      WHERE i.type='accessory' AND i.name='BAC Wasser 3ml (GRATIS)' AND i.variant='3ml' AND i.price=0
        AND a.shop_product_id=$2 AND a.is_active=1 HAVING count(*)=1
      UNION ALL
      -- Paid single bottles from older checkouts lost their shop ID. Keep
      -- the paid line separate even when its old variant says "Gratis im Bundle".
      -- Never infer multipack sizes or override explicit bindings.
      SELECT min(a.id) AS article_id FROM articles a
      WHERE i.type IN ('accessory','Zubehör') AND i.price>0 AND i.quantity>0
        AND NOT (i.is_plug_play OR i.is_nasal_diy_set OR i.is_nasal_spray)
        AND a.is_active=1 AND (
          (a.shop_product_id=$2 AND lower(replace(i.name,' ',''))='bacwasser3ml'
            AND coalesce(i.dosage,'') IN ('','3ml','3 ml')
            AND coalesce(i.variant,'') IN ('','3ml','3 ml','1x 3ml – 4€','Gratis im Bundle'))
          OR (a.shop_product_id='bac-wasser' AND lower(replace(i.name,' ',''))='bacwasser10ml'
            AND coalesce(i.dosage,'') IN ('','10ml','10 ml')
            AND coalesce(i.variant,'') IN ('','10ml','10 ml','1x 10ml – 7€'))
        ) HAVING count(*)=1
      UNION ALL
      -- Older single-vial checkouts lack an item ID. Accept only the sole matching, actually booked movement.
      SELECT h.article_id FROM stock_history h JOIN articles a ON a.id=h.article_id
      WHERE i.type='peptide' AND NOT (i.is_plug_play OR i.is_nasal_diy_set OR i.is_nasal_spray)
        AND h.order_id=i.order_id AND h.change_type='verkauf' AND h.quantity_change=-i.quantity
        AND a.name IN (i.name, concat(i.name,' (',i.dosage,')')) AND a.is_active=1
        AND NOT EXISTS (SELECT 1 FROM stock_history h2 WHERE h2.order_id=h.order_id AND h2.id<>h.id)
        AND NOT EXISTS (SELECT 1 FROM order_items i2 WHERE i2.order_id=i.order_id AND i2.type='peptide' AND i2.id<>i.id)
    ) legacy ON m.article_id IS NULL AND i.article_id IS NULL
    LEFT JOIN LATERAL (
      -- Some older orders saved the exact variant but no inventory ID or sale.
      -- Resolve only a stand-alone vial with an exact name and dosage and a
      -- unique catalog definition pointing to the same current ID and SKU.
      SELECT min(target.id) AS article_id
      FROM articles family
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(family.variants::jsonb)='array' THEN family.variants::jsonb ELSE '[]'::jsonb END
      ) v
      JOIN articles target ON target.id::text=v->>'inventoryArticleId' AND target.sku=v->>'sku'
        AND target.shop_product_id=family.shop_product_id AND target.is_active=1
      WHERE family.is_active=1 AND nullif(family.shop_product_id,'') IS NOT NULL
        AND i.type='peptide' AND i.price>0 AND NOT (i.is_plug_play OR i.is_nasal_diy_set OR i.is_nasal_spray)
        AND i.dosage ~* '^[0-9]+([.,][0-9]+)?[[:space:]]*(mg|mcg|iu)$'
        AND i.dosage=coalesce(v->>'dosage',v->>'label')
        AND i.name IN (family.name, concat(family.name,' (',i.dosage,')'))
        AND coalesce(i.variant,'') IN ('',i.dosage)
        AND coalesce(v->>'isActive','true') NOT IN ('false','0') AND coalesce(v->>'hidden','false')<>'true'
        AND NOT EXISTS (
          SELECT 1 FROM stock_history h JOIN articles booked ON booked.id=h.article_id
          WHERE h.order_id=i.order_id AND h.change_type='verkauf' AND h.quantity_change<0
            AND booked.shop_product_id=target.shop_product_id AND booked.id<>target.id
        )
      HAVING count(*)=1
    ) configured ON m.article_id IS NULL AND i.article_id IS NULL AND legacy.article_id IS NULL
    WHERE i.order_id=$1
    UNION ALL SELECT 'g',g.id::text,g.article_id,g.quantity,g.quantity::text FROM goodie_assignments g
      WHERE g.order_id=$1 AND g.reversed_at IS NULL
  ), lines AS (
    SELECT origin,source_id,quantity,concat_ws('/',origin,source_id,i.article_id,version,quantity) AS key,
      i.article_id, a.category, a.categories, a.is_active, a.shop_product_id,
      CASE WHEN ${hasPackLabel} THEN a.sku END AS sku
      FROM items i LEFT JOIN articles a ON a.id=i.article_id
      LEFT JOIN internal_article_barcodes b ON b.article_id=a.id
  ) SELECT l.*, oi.name, oi.variant, oi.quantity AS ordered, oi.price, oi.type,
       oi.is_plug_play, oi.is_nasal_diy_set, oi.is_nasal_spray,
       (oi.type='accessory' AND oi.name='BAC Wasser 3ml (GRATIS)' AND oi.variant='3ml'
         AND oi.price=0 AND l.shop_product_id=$2 AND l.is_active=1
         AND oi.quantity=l.quantity) AS bac_gift, (SELECT count(*)::int FROM pack_unit_scans s WHERE s.order_id=$1 AND s.line_key=l.key AND s.sku=l.sku) AS scanned
    FROM lines l LEFT JOIN order_items oi ON l.origin='i' AND oi.id=l.source_id::int
    ORDER BY l.origin,l.source_id,l.key`,
    [id, FREE_BAC_WATER_PRODUCT_ID],
  );
  const lines = rows.map((row) => ({
    key: String(row.key),
    origin: String(row.origin),
    sourceId: Number(row.source_id),
    articleId: row.article_id == null ? null : Number(row.article_id),
    sku: barcode.safeParse(row.sku).success ? String(row.sku) : null,
    quantity: Number(row.quantity),
    scanned: Number(row.scanned),
    autoIncluded: undefined as number | undefined,
    [checkoutWater]: row.bac_gift === true,
  }));

  // Use the entire order even for a QR lookup. Never create a scan or consume a
  // serial for water that comes with the vial. Manual scans overlap that count.
  const gifts = rows.flatMap((r, i) => r.bac_gift ? [i] : []);
  if (gifts.length === 1 && lines[gifts[0]].sku) {
    const gift = lines[gifts[0]];
    const standard: number[] = [], campaign: number[] = [];
    const countByItem = new Map<number, number>();
    for (const l of lines) if (l.origin === "i")
      countByItem.set(l.sourceId, (countByItem.get(l.sourceId) ?? 0) + 1);
    rows.forEach((r, i) => {
      const l = lines[i];
      if (l.origin !== "i" || !l.sku || r.is_active !== 1 || Number(r.price) <= 0 ||
          countByItem.get(l.sourceId) !== 1 || l.quantity !== Number(r.ordered)) return;
      const item = { type: r.type, name: r.name, variant: r.variant, price: Number(r.price),
        quantity: l.quantity, isPlugPlay: r.is_plug_play, isNasalDiySet: r.is_nasal_diy_set,
        isNasalSpray: r.is_nasal_spray };
      if (!isVialForm(item, r) || isCampaignExcludedForm(item, r)) return;
      campaign.push(i);
      if (item.price >= FREE_BAC_WATER_THRESHOLD || item.variant?.startsWith("Bundle:"))
        standard.push(i);
    });
    // The promotion may have ended since checkout. Require an exact match to
    // the stored gift quantity, never apply today's promotion to past orders.
    const match = [standard, campaign].find(indices =>
      indices.reduce((sum, i) => sum + lines[i].quantity, 0) === gift.quantity);
    if (match) {
      const included = match.reduce((sum, i) => sum + lines[i].scanned, 0);
      if (included > gift.scanned && included <= gift.quantity) {
        gift.autoIncluded = included - gift.scanned;
        gift.scanned = included;
      }
    }
  }
  return lines.filter((_, i) => articleId === null || rows[i].article_id === articleId);
}
export async function recordPackScan(
  db: PoolClient,
  id: string,
  actor: Actor,
  body: unknown,
) {
  const { sku: scan, requestId } = z
    .object({ sku: z.string().trim().min(1).max(500), requestId: z.string().uuid() })
    .parse(body);
  const token = await scannedProductToken(db, scan);
  if (!token && !barcode.safeParse(scan).success)
    throw new PackError(400, "Bitte den Produkt-QR oder Artikelbarcode scannen.");
  const existing = await db.query(
    "SELECT sku, qr_token FROM pack_unit_scans WHERE order_id=$1 AND request_id=$2",
    [id, requestId],
  );
  if (existing.rowCount) {
    const previous = existing.rows[0];
    if (previous.qr_token !== token || (!token && previous.sku !== scan))
      throw new PackError(409, "Scan-Anfrage widersprüchlich.");
    return;
  }
  const qr = token ? await resolveProductQr(db, token, true) : null;
  if (token && !qr) throw new PackError(409, "Produkt-QR für diesen Auftrag nicht verwendbar.");
  const sku = qr?.sku ?? scan;
  const lines = await packLines(db, id, qr?.articleId);
  if (!qr) {
    const registry = await db.query(
      "SELECT 1 FROM internal_article_barcodes b JOIN articles a ON a.id=b.article_id WHERE b.barcode_value=$1 AND a.sku=$1 AND b.symbology='CODE128'", [sku]);
    if (!registry.rowCount) throw new PackError(409, "Artikelbarcode nicht zugeordnet.");
  } else if (!qr.isLotLabel) {
    // The token row lock serializes two packers scanning the same physical label.
    const used = await db.query(
      `SELECT s.order_id,s.line_key,s.sku FROM pack_unit_scans s JOIN orders o ON o.order_id=s.order_id
        WHERE s.qr_token=$1 AND o.cancelled_at IS NULL AND o.status<>'storniert'`, [token]);
    if (used.rows.some(s => s.order_id !== id || lines.some(l => l.key === s.line_key && l.sku === s.sku)))
      throw new PackError(409, "Dieses Einzeletikett wurde bereits gepackt.");
  }
  // For a shared 3 ml SKU always allocate a physical scan to the separate
  // position first, even when the checkout gift appears earlier in the list.
  const available = lines.filter(row => row.sku === sku && row.scanned < row.quantity);
  const line = available.find(row => !row[checkoutWater]) ?? available[0];
  if (!line)
    throw new PackError(
      409,
      lines.some((row) => row.sku === sku)
        ? "Sollmenge bereits erreicht."
        : "SKU gehört nicht zu diesem Packauftrag.",
    );
  await db.query(
    "INSERT INTO pack_unit_scans(order_id,request_id,line_key,sku,actor,qr_token,batch_id) VALUES($1,$2,$3,$4,$5,$6,$7)",
    [id, requestId, line.key, sku, actor.kind + "/" + actor.id, token, qr?.batchId ?? null],
  );
}

export const packWorkspace = Router();
type Handler = (req: Request, db: PoolClient, actor: Actor) => Promise<unknown>;
async function transaction<T>(
  work: (db: PoolClient) => Promise<T>,
): Promise<T> {
  const pool = await getPool();
  if (!pool) throw Error("Database unavailable");
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await work(db);
    await db.query("COMMIT");
    return result;
  } catch (e) {
    await db.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    db.release();
  }
}
function route(
  path: string,
  method: "get" | "post",
  work: Handler,
  adminOnly = false,
) {
  packWorkspace[method](path, async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    try {
      const result = await transaction(async (db) => {
        const actor = await authenticate(req, db);
        if (adminOnly && actor.kind !== "admin")
          throw new PackError(403, "Keine Berechtigung.");
        return work(req, db, actor);
      });
      res.json(typeof result === "function" ? await result() : result);
    } catch (error) {
      if (error instanceof PackError)
        res.status(error.status).json({ error: error.message });
      else if (error instanceof z.ZodError)
        res.status(400).json({ error: "Eingabe ungültig." });
      else {
        console.error(
          "[Pack workspace]",
          (error as { code?: string }).code || "request_failed",
        );
        res.status(503).json({ error: "Packliste derzeit nicht verfügbar." });
      }
    }
  });
}
const partialShipmentId = z.string().uuid();
route("/orders/:id/partial-shipments", "get", (req, db) =>
  readPartialShipments(db, String(req.params.id)), true);
route("/orders/:id/partial-shipments", "post", async (req, _db, actor) => () =>
  createPartialShipmentLabel(String(req.params.id), req.body, "Versand/" + actor.id, async (db, id, itemId) => {
    const lines = (await packLines(db, id)).filter(line => line.origin === "i" && line.sourceId === itemId);
    return lines.length === 1 ? lines[0].articleId : null;
  }), true);
route("/orders/:id/partial-shipments/:shipmentId/label", "get", (req, db) =>
  partialShipmentDocument(db, String(req.params.id), partialShipmentId.parse(req.params.shipmentId)), true);
route("/orders/:id/partial-shipments/:shipmentId/dispatch", "post", (req, db, actor) =>
  dispatchPartialShipment(db, String(req.params.id), partialShipmentId.parse(req.params.shipmentId), "Versand/" + actor.id), true);

route(
  "/operators",
  "get",
  async (_req, db) =>
    (
      await db.query(
        "SELECT id,label FROM pack_operators WHERE active ORDER BY label,id",
      )
    ).rows,
  true,
);
route(
  "/operators",
  "post",
  async (req, db) => {
    const label = z.string().trim().min(1).max(80).parse(req.body.label);
    const secret = "pack_" + randomBytes(32).toString("base64url");
    const { rows } = await db.query(
      "INSERT INTO pack_operators(label,digest) VALUES($1,$2) RETURNING id,label",
      [label, hash(secret)],
    );
    return { ...rows[0], secret };
  },
  true,
);
route(
  "/operators/:operator/revoke",
  "post",
  async (req, db) => {
    const id = z.coerce.number().int().positive().parse(req.params.operator);
    await db.query("UPDATE pack_operators SET active=false WHERE id=$1", [id]);
    return { ok: true };
  },
  true,
);
route(
  "/orders",
  "get",
  async (_req, db) =>
    (
      await db.query(
        `SELECT order_id FROM orders WHERE ${shippingQueue()} ORDER BY order_date,order_id`,
      )
    ).rows,
);
route(
  "/orders/:id/bind",
  "post",
  async (req, db, actor) => {
    const id = String(req.params.id);
    const { itemId, sku } = z
      .object({ itemId: z.number().int().positive(), sku: barcode })
      .parse(req.body);
    await openOrder(db, actor, id);
    const bound = await db.query(
      `INSERT INTO pack_line_articles(item_id,article_id,units,source_hash)
    SELECT i.id,a.id,i.quantity,${packSourceFingerprint} FROM order_items i JOIN articles a ON a.sku=$3
    LEFT JOIN internal_article_barcodes b ON b.article_id=a.id
    WHERE ${hasPackLabel} AND i.id=$1 AND i.order_id=$2 AND i.article_id IS NULL AND i.quantity>0
      AND NOT EXISTS(SELECT 1 FROM pack_line_articles m WHERE m.item_id=i.id AND m.source_hash=${packSourceFingerprint})
    ON CONFLICT(item_id,article_id) DO UPDATE SET units=excluded.units,source_hash=excluded.source_hash`,
      [itemId, id, sku],
    );
    if (bound.rowCount !== 1)
      throw new PackError(
        409,
        "Position oder Barcode nicht eindeutig zuordenbar.",
      );
    return { ok: true };
  },
  true,
);
async function detail(
  req: Request,
  db: PoolClient,
  actor: Actor,
  scan: boolean,
) {
  const id = String(req.params.id);
  const recipient = await openOrder(db, actor, id);
  if (scan) await recordPackScan(db, id, actor, req.body);
  const lines = await packLines(db, id);
  if (actor.kind === "external") {
    if (!lines.length || lines.some((l) => !l.sku || l.quantity < 1))
      throw new PackError(409, "Packliste wird intern geprüft.");
    return {
      recipient,
      photoReady: await hasPackPhoto(db, id, lines),
      lines: lines.map(({ sku, quantity, scanned, autoIncluded }) => ({
        sku,
        quantity,
        scanned,
        autoIncluded,
      })),
    };
  }
  const recordedBatches = await db.query(
    `SELECT s.line_key,b.batch_number,count(*)::int AS quantity
       FROM pack_unit_scans s JOIN batches b ON b.id=s.batch_id
      WHERE s.order_id=$1 GROUP BY s.line_key,b.batch_number ORDER BY b.batch_number`,
    [id],
  );
  const byLine = new Map<string,{batchNumber:string;quantity:number}[]>();
  for (const row of recordedBatches.rows) {
    const entries = byLine.get(row.line_key) ?? [];
    entries.push({batchNumber:row.batch_number,quantity:row.quantity});
    byLine.set(row.line_key,entries);
  }
  return {
    recipient,
    lines:lines.map(line => ({...line,scannedBatches:byLine.get(line.key)})),
    photoReady:await hasPackPhoto(db,id,lines),
    ...(actor.kind === "admin" ? { cartridgeScans: (await packCartridgeScans(db, id, lines)).map(cartridgeScanSummary) } : {}),
  };
}
route("/orders/:id", "get", (req, db, actor) => detail(req, db, actor, false));
route("/orders/:id/scan", "post", (req, db, actor) =>
  detail(req, db, actor, true),
);
route("/orders/:id/cartridge-label", "post", async (req, db, actor) => {
  const id = String(req.params.id);
  const source = z.union([
    z.object({ requestId: z.string().uuid() }).strict(),
    z.object({ itemId: z.number().int().positive(), batchId: z.number().int().positive() }).strict(),
  ]).parse(req.body);
  await openOrder(db, actor, id);
  const lines = await packLines(db, id);
  return "requestId" in source
    ? buildCartridgeLabel(db, id, source.requestId, lines, `pack/${actor.id}`)
    : buildCartridgeLabelFromBatch(db, id, source.itemId, source.batchId, lines, `pack/${actor.id}`);
}, true);

type PackLines = Awaited<ReturnType<typeof packLines>>;
function completeManifest(lines: PackLines) {
  if (
    !lines.length ||
    !lines.every((l) => l.sku && l.quantity > 0 && l.quantity === l.scanned)
  )
    return null;
  return hash(JSON.stringify(lines));
}
async function hasPackPhoto(db: PoolClient, id: string, lines: PackLines) {
  const proof = completeManifest(lines);
  if (!proof) return false;
  const result = await db.query(
    "SELECT 1 FROM pack_dispatch_progress a JOIN orders o USING(order_id) WHERE a.order_id=$1 AND photo_manifest=$2 AND o.packing_photo_at IS NOT NULL",
    [id, proof],
  );
  return Boolean(result.rowCount);
}
async function requireReady(db: PoolClient, id: string) {
  const access = await db.query(
    `SELECT tracking_carrier,tracking_number,shipping_label_url FROM orders WHERE order_id=$1 AND ${shippingQueue()}`,
    [id],
  );
  if (!access.rowCount)
    throw new PackError(404, "Packauftrag nicht verfügbar.");
  if (!(await hasPackPhoto(db, id, await packLines(db, id))))
    throw new PackError(409, "Packliste und Packfoto zuerst abschließen.");
  return access.rows[0];
}
route("/orders/:id/complete", "post", async (req, db, actor) => {
  const id = String(req.params.id);
  await openOrder(db, actor, id);
  const eligible = await db.query(
    `SELECT 1 FROM orders WHERE order_id=$1 AND ${shippingQueue()}`,
    [id],
  );
  if (!eligible.rowCount)
    throw new PackError(404, "Packauftrag nicht verfügbar.");
  const lines = await packLines(db, id);
  if (
    !lines.length ||
    !lines.every(
      (line) => line.sku && line.quantity > 0 && line.scanned === line.quantity,
    )
  )
    throw new PackError(409, "Zuerst die Packliste vollständig scannen.");
  const photo = z.string().max(14_000_000).parse(req.body.photoData);
  const prefix = "data:image/jpeg;base64,";
  if (
    !photo.startsWith(prefix) ||
    !photo.slice(prefix.length).startsWith("/9j/")
  )
    throw new PackError(400, "Ein Packfoto als JPEG wird benötigt.");
  const proof = completeManifest(lines);
  if (!(await hasPackPhoto(db, id, lines))) {
    await storeFirstPackingPhoto(db, id, photo, new Date().toISOString());
    await db.query(
      "INSERT INTO pack_dispatch_progress(order_id,photo_manifest) VALUES($1,$2) ON CONFLICT(order_id) DO UPDATE SET photo_manifest=excluded.photo_manifest,issued_generation=NULL",
      [id, proof],
    );
  }
  return { ok: true };
});
route("/orders/:id/label", "post", async (req, db, actor) => {
  const id = String(req.params.id);
  const order = await requireReady(db, id);
  const create =
    !order.tracking_number &&
    !order.shipping_label_url &&
    !order.tracking_carrier;
  const settings = create ? await packShippingConfig(db) : null;
  const check = async (client: PoolClient) => {
    const current = await authenticate(req, client);
    if (current.kind !== actor.kind || current.id !== actor.id)
      throw new PackError(403, "Versandzugang erforderlich.");
    await requireReady(client, id);
  };
  return async () => {
    if (settings)
      await bookPackLabel(
        settings,
        id,
        actor.kind + "/" + actor.id,
        check,
        req.body?.economyConfirmed === true,
      );
    return transaction(async (client) => {
      await openOrder(client, actor, id);
      await check(client);
      const label = await currentPackLabel(client, id);
      await client.query(
        "UPDATE pack_dispatch_progress SET issued_generation=$2 WHERE order_id=$1",
        [id, label.generationId],
      );
      return label;
    });
  };
});
route("/orders/:id/ship", "post", async (req, db, actor) => {
  const id = String(req.params.id);
  const { generationId } = z
    .object({ generationId: z.string().uuid() })
    .parse(req.body);
  await openOrder(db, actor, id);
  await requireReady(db, id);
  const label = await currentPackLabel(db, id);
  const claim = await db.query(
    "UPDATE pack_dispatch_progress SET issued_generation=NULL WHERE order_id=$1 AND issued_generation=$2",
    [id, generationId],
  );
  if (!claim.rowCount || label.generationId !== generationId)
    throw new PackError(409, "Bitte das aktuelle Versandlabel erneut öffnen.");
  const finish = await markPackShipped(
    db,
    id,
    actor.kind + "/" + actor.id,
    label.trackingNumber,
  );
  return async () => {
    await finish().catch(() =>
      console.warn("[Packing] Versandnachbearbeitung intern prüfen."),
    );
    return { ok: true };
  };
});
