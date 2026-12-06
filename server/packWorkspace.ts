import {
  PackError,
  bookPackLabel,
  packShippingConfig,
  currentPackLabel,
  markPackShipped,
} from "./packShipment.js";
import { packSourceFingerprint } from "./packLineIdentity.js";
import { createHash, randomBytes } from "node:crypto";
import { Router, type Request } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import { storeFirstPackingPhoto } from "./storeFirstPackingPhoto.js";
import { getUserFromRequest } from "./auth.js";
import { getPool } from "./db.js";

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
  `);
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
async function openOrder(db: PoolClient, actor: Actor, id: string) {
  const { rows } = await db.query(
    `SELECT order_id,first_name,last_name,company,street,house_number,zip,city,country,delivery_type,dhl_post_number
    FROM orders WHERE order_id=$1 AND status IN ('offen','bezahlt') FOR UPDATE`,
    [id],
  );
  if (actor.kind === "external") {
    const assignment = await db.query(
      "SELECT 1 FROM pack_assignments WHERE order_id=$1 AND operator_id=$2 FOR SHARE",
      [id, actor.id],
    );
    if (!assignment.rowCount)
      throw new PackError(404, "Packauftrag nicht verfügbar.");
  }
  if (!rows.length) throw new PackError(404, "Packauftrag nicht verfügbar.");
  return rows[0];
}
// Restrict the manifest to the exact physical article identity. A changed order line invalidates manual bindings and scans.

export async function packLines(db: PoolClient, id: string) {
  const { rows } = await db.query(
    `WITH items AS (
    SELECT 'i' AS origin,i.id::text AS source_id,coalesce(m.article_id,i.article_id) AS article_id,
      coalesce(m.units,i.quantity) AS quantity,${packSourceFingerprint} AS version
    FROM order_items i LEFT JOIN pack_line_articles m ON m.item_id=i.id AND m.source_hash=${packSourceFingerprint}
    WHERE i.order_id=$1
    UNION ALL SELECT 'g',g.id::text,g.article_id,g.quantity,g.quantity::text FROM goodie_assignments g
      WHERE g.order_id=$1 AND g.reversed_at IS NULL
  ), lines AS (
    SELECT origin,source_id,quantity,concat_ws('/',origin,source_id,i.article_id,version,quantity) AS key,
      b.barcode_value AS sku FROM items i LEFT JOIN articles a ON a.id=i.article_id
      LEFT JOIN internal_article_barcodes b ON b.article_id=a.id AND b.barcode_value=a.sku AND b.symbology='CODE128'
  ) SELECT l.*, (SELECT count(*)::int FROM pack_unit_scans s WHERE s.order_id=$1 AND s.line_key=l.key AND s.sku=l.sku) AS scanned
    FROM lines l ORDER BY origin,source_id,key`,
    [id],
  );
  return rows.map((row) => ({
    key: String(row.key),
    origin: String(row.origin),
    sourceId: Number(row.source_id),
    sku: barcode.safeParse(row.sku).success ? String(row.sku) : null,
    quantity: Number(row.quantity),
    scanned: Number(row.scanned),
  }));
}
export async function recordPackScan(
  db: PoolClient,
  id: string,
  actor: Actor,
  body: unknown,
) {
  const { sku, requestId } = z
    .object({ sku: barcode, requestId: z.string().uuid() })
    .parse(body);
  const existing = await db.query(
    "SELECT sku FROM pack_unit_scans WHERE order_id=$1 AND request_id=$2",
    [id, requestId],
  );
  if (existing.rowCount) {
    if (existing.rows[0].sku !== sku)
      throw new PackError(409, "Scan-Anfrage widersprüchlich.");
    return;
  }
  const lines = await packLines(db, id);
  const line = lines.find(
    (row) => row.sku === sku && row.scanned < row.quantity,
  );
  if (!line)
    throw new PackError(
      409,
      lines.some((row) => row.sku === sku)
        ? "Sollmenge bereits erreicht."
        : "SKU gehört nicht zu diesem Packauftrag.",
    );
  await db.query(
    "INSERT INTO pack_unit_scans(order_id,request_id,line_key,sku,actor) VALUES($1,$2,$3,$4,$5)",
    [id, requestId, line.key, sku, actor.kind + "/" + actor.id],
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
route("/orders", "get", async (_req, db, actor) => {
  if (actor.kind !== "external")
    throw new PackError(403, "Versandzugang erforderlich.");
  return (
    await db.query(
      `SELECT a.order_id FROM pack_assignments a JOIN orders o USING(order_id)
    WHERE a.operator_id=$1 AND o.status IN ('offen','bezahlt') ORDER BY o.order_date,a.order_id`,
      [actor.id],
    )
  ).rows;
});
route(
  "/orders/:id/assignment",
  "get",
  async (req, db) =>
    (
      await db.query(
        "SELECT operator_id FROM pack_assignments WHERE order_id=$1",
        [req.params.id],
      )
    ).rows[0] ?? { operator_id: null },
  true,
);
route(
  "/orders/:id/assignment",
  "post",
  async (req, db, actor) => {
    const id = String(req.params.id);
    const operatorId = z
      .number()
      .int()
      .positive()
      .nullable()
      .parse(req.body.operatorId);
    await openOrder(db, actor, id);
    if (operatorId === null)
      await db.query("DELETE FROM pack_assignments WHERE order_id=$1", [id]);
    else {
      const operator = await db.query(
        "SELECT id FROM pack_operators WHERE id=$1 AND active FOR SHARE",
        [operatorId],
      );
      if (!operator.rowCount)
        throw new PackError(409, "Versandzugang nicht aktiv.");
      const lines = await packLines(db, id);
      if (!lines.length || lines.some((line) => !line.sku || line.quantity < 1))
        throw new PackError(
          409,
          "Zuerst alle Packpositionen einer Barcode-SKU zuordnen.",
        );
      await db.query(
        "INSERT INTO pack_assignments(order_id,operator_id) VALUES($1,$2) ON CONFLICT(order_id) DO UPDATE SET operator_id=excluded.operator_id, issued_generation=NULL",
        [id, operatorId],
      );
    }
    return { ok: true };
  },
  true,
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
    JOIN internal_article_barcodes b ON b.article_id=a.id AND b.barcode_value=a.sku AND b.symbology='CODE128'
    WHERE i.id=$1 AND i.order_id=$2 AND i.article_id IS NULL AND i.quantity>0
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
      photoReady: await hasPackPhoto(db, id, actor, lines),
      lines: lines.map(({ sku, quantity, scanned }) => ({
        sku,
        quantity,
        scanned,
      })),
    };
  }
  return { recipient, lines };
}
route("/orders/:id", "get", (req, db, actor) => detail(req, db, actor, false));
route("/orders/:id/scan", "post", (req, db, actor) =>
  detail(req, db, actor, true),
);

type PackLines = Awaited<ReturnType<typeof packLines>>;
function completeManifest(lines: PackLines) {
  if (
    !lines.length ||
    !lines.every((l) => l.sku && l.quantity > 0 && l.quantity === l.scanned)
  )
    return null;
  return hash(JSON.stringify(lines));
}
async function hasPackPhoto(
  db: PoolClient,
  id: string,
  actor: Actor,
  lines: PackLines,
) {
  const proof = completeManifest(lines);
  if (!proof) return false;
  const result = await db.query(
    "SELECT 1 FROM pack_assignments a JOIN orders o USING(order_id) WHERE a.order_id=$1 AND operator_id=$2 AND photo_manifest=$3 AND o.packing_photo_at IS NOT NULL",
    [id, actor.id, proof],
  );
  return Boolean(result.rowCount);
}
async function requireReady(db: PoolClient, id: string, actor: Actor) {
  if (actor.kind !== "external")
    throw new PackError(403, "Versandzugang erforderlich.");
  const access = await db.query(
    "SELECT o.tracking_carrier,o.tracking_number,o.shipping_label_url FROM orders o JOIN pack_assignments a USING(order_id) WHERE a.order_id=$1 AND a.operator_id=$2 AND o.status IN ('offen','bezahlt')",
    [id, actor.id],
  );
  if (!access.rowCount)
    throw new PackError(404, "Packauftrag nicht verfügbar.");
  if (!(await hasPackPhoto(db, id, actor, await packLines(db, id))))
    throw new PackError(409, "Packliste und Packfoto zuerst abschließen.");
  return access.rows[0];
}
route("/orders/:id/complete", "post", async (req, db, actor) => {
  if (actor.kind !== "external")
    throw new PackError(403, "Versandzugang erforderlich.");
  const id = String(req.params.id);
  await openOrder(db, actor, id);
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
  if (!(await hasPackPhoto(db, id, actor, lines))) {
    await storeFirstPackingPhoto(db, id, photo, new Date().toISOString());
    await db.query(
      "UPDATE pack_assignments SET photo_manifest=$3,issued_generation=NULL WHERE order_id=$1 AND operator_id=$2",
      [id, actor.id, proof],
    );
  }
  return { ok: true };
});
route("/orders/:id/label", "post", async (req, db, actor) => {
  const id = String(req.params.id);
  const order = await requireReady(db, id, actor);
  const create =
    !order.tracking_number &&
    !order.shipping_label_url &&
    !order.tracking_carrier;
  const settings = create ? await packShippingConfig(db) : null;
  const check = async (client: PoolClient) => {
    const current = await authenticate(req, client);
    if (current.kind !== "external" || current.id !== actor.id)
      throw new PackError(403, "Versandzugang erforderlich.");
    await requireReady(client, id, current);
  };
  return async () => {
    if (settings)
      await bookPackLabel(
        settings,
        id,
        actor.id,
        check,
        req.body?.economyConfirmed === true,
      );
    return transaction(async (client) => {
      await openOrder(client, actor, id);
      await check(client);
      const label = await currentPackLabel(client, id);
      await client.query(
        "UPDATE pack_assignments SET issued_generation=$3 WHERE order_id=$1 AND operator_id=$2",
        [id, actor.id, label.generationId],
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
  await requireReady(db, id, actor);
  const label = await currentPackLabel(db, id);
  const claim = await db.query(
    "DELETE FROM pack_assignments WHERE order_id=$1 AND operator_id=$2 AND issued_generation=$3",
    [id, actor.id, generationId],
  );
  if (!claim.rowCount || label.generationId !== generationId)
    throw new PackError(409, "Bitte das aktuelle Versandlabel erneut öffnen.");
  const finish = await markPackShipped(db, id, actor.id, label.trackingNumber);
  return async () => {
    await finish().catch(() =>
      console.warn("[Packing] Versandnachbearbeitung intern prüfen."),
    );
    return { ok: true };
  };
});
