/*
 * Checkout failure recovery endpoint
 *
 * Receives an immutable checkout-attempt snapshot only after the regular
 * order.create request has failed. The snapshot is written idempotently to
 * failed_orders and produces one operational alert per failure reference.
 * No order, stock position, customer record or payment status is changed here.
 */

import { Router, type Request, type Response } from "express";
import { ENV } from "./env.js";
import { getPool } from "./db.js";
import { buildCheckoutFailureAlert, checkoutFailureNotificationStatus } from "./checkoutFailurePresentation.js";

const RESEND_EMAILS_URL = "https://api.resend.com/emails";
const MAX_FAILURE_PAYLOAD_BYTES = 160 * 1024;
const MAX_FAILURE_ITEMS = 80;

export const checkoutErrorRouter = Router();

type CheckoutFailurePayload = {
  timestamp?: string;
  orderId?: string;
  customer?: Record<string, unknown>;
  items?: Array<Record<string, unknown>>;
  total?: number;
  subtotal?: number;
  discount?: number;
  discountCode?: string;
  shipping?: number;
  paymentMethod?: string;
  error?: string;
  errorCode?: string;
};

type StoredCheckoutFailure = {
  orderId: string;
  customer: Record<string, unknown>;
  items: Array<Record<string, unknown>>;
  total: number;
  inputJson: string;
  errorMessage: string;
};

function stringValue(value: unknown, maxLength: number): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function numericValue(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function normalizeCheckoutFailurePayload(payload: unknown): StoredCheckoutFailure {
  const data = (payload && typeof payload === "object" ? payload : {}) as CheckoutFailurePayload;
  const orderId = stringValue(data.orderId, 64);
  const customer = data.customer && typeof data.customer === "object" && !Array.isArray(data.customer)
    ? data.customer
    : {};
  const items = Array.isArray(data.items)
    ? data.items.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item)).slice(0, MAX_FAILURE_ITEMS)
    : [];
  const inputJson = JSON.stringify({
    timestamp: stringValue(data.timestamp, 64) || new Date().toISOString(),
    orderId,
    customer,
    items,
    total: numericValue(data.total),
    subtotal: numericValue(data.subtotal),
    discount: numericValue(data.discount),
    discountCode: stringValue(data.discountCode, 120),
    shipping: numericValue(data.shipping),
    paymentMethod: stringValue(data.paymentMethod, 40),
    error: stringValue(data.error, 4000),
    errorCode: stringValue(data.errorCode, 160),
  });

  if (!orderId) throw new Error("Eine Fehlerreferenz ist erforderlich.");
  if (!orderId.startsWith("FEHLER-")) throw new Error("Die Fehlerreferenz ist ungültig.");
  if (!customer.firstName && !customer.lastName && !customer.email) {
    throw new Error("Kundendaten für den Fehlerfall fehlen.");
  }
  if (Buffer.byteLength(inputJson, "utf8") > MAX_FAILURE_PAYLOAD_BYTES) {
    throw new Error("Der Fehlerbericht ist zu groß.");
  }

  return {
    orderId,
    customer,
    items,
    total: numericValue(data.total),
    inputJson,
    errorMessage: stringValue(data.error, 4000) || "Unbekannter Fehler bei order.create",
  };
}

export async function ensureCheckoutFailureSchema(): Promise<void> {
  const pool = await getPool();
  if (!pool) throw new Error("Produktionsdatenbank nicht verfügbar.");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS failed_orders (
      id SERIAL PRIMARY KEY,
      attempted_order_id VARCHAR(64),
      customer_name VARCHAR(200),
      customer_email VARCHAR(320),
      customer_phone VARCHAR(50),
      total DECIMAL(10,2),
      items_json TEXT,
      input_json TEXT,
      error_message TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS checkout_failure_alerts (
      id SERIAL PRIMARY KEY,
      attempted_order_id VARCHAR(64) NOT NULL UNIQUE,
      alert_status VARCHAR(24) NOT NULL DEFAULT 'pending',
      alert_attempts INTEGER NOT NULL DEFAULT 0,
      provider_message_id VARCHAR(128),
      last_error TEXT,
      last_seen_at TIMESTAMP NOT NULL DEFAULT NOW(),
      alert_sent_at TIMESTAMP,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
      CONSTRAINT checkout_failure_alert_status_check
        CHECK (alert_status IN ('pending', 'sending', 'sent', 'failed'))
    )
  `);
}

async function persistCheckoutFailure(payload: StoredCheckoutFailure): Promise<{ shouldAlert: boolean }> {
  const pool = await getPool();
  if (!pool) throw new Error("Produktionsdatenbank nicht verfügbar.");
  const customerName = `${stringValue(payload.customer.firstName, 100)} ${stringValue(payload.customer.lastName, 100)}`.trim();
  const customerEmail = stringValue(payload.customer.email, 320);
  const customerPhone = stringValue(payload.customer.phone, 50);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // The existing failed_orders table predates this workflow and can contain
    // historical duplicate references. A per-reference advisory lock avoids
    // both a risky unique migration and concurrent duplicate recovery rows.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [payload.orderId]);
    const existingFailure = await client.query<{ id: number }>(
      `SELECT id FROM failed_orders
       WHERE attempted_order_id = $1
       ORDER BY id DESC
       LIMIT 1
       FOR UPDATE`,
      [payload.orderId]
    );
    const failureValues = [
      payload.orderId,
      customerName,
      customerEmail,
      customerPhone,
      payload.total,
      JSON.stringify(payload.items),
      payload.inputJson,
      payload.errorMessage,
    ];
    if (existingFailure.rowCount === 1) {
      await client.query(
        `UPDATE failed_orders
         SET customer_name = $2, customer_email = $3, customer_phone = $4,
             total = $5, items_json = $6, input_json = $7, error_message = $8
         WHERE id = $9`,
        [...failureValues, existingFailure.rows[0].id]
      );
    } else {
      await client.query(
        `INSERT INTO failed_orders (
           attempted_order_id, customer_name, customer_email, customer_phone,
           total, items_json, input_json, error_message
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        failureValues
      );
    }
    await client.query(
      `INSERT INTO checkout_failure_alerts (attempted_order_id, last_seen_at)
       VALUES ($1, NOW())
       ON CONFLICT (attempted_order_id)
       DO UPDATE SET last_seen_at = NOW(), updated_at = NOW()`,
      [payload.orderId]
    );
    const alertClaim = await client.query<{ id: number }>(
      `UPDATE checkout_failure_alerts
       SET alert_status = 'sending',
           alert_attempts = alert_attempts + 1,
           last_error = NULL,
           updated_at = NOW()
       WHERE attempted_order_id = $1
         AND alert_status IN ('pending', 'failed')
       RETURNING id`,
      [payload.orderId]
    );
    await client.query("COMMIT");
    return { shouldAlert: alertClaim.rowCount === 1 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function sendCheckoutFailureAlert(payload: StoredCheckoutFailure): Promise<{ sent: true; messageId: string | null } | { sent: false; error: string }> {
  if (!ENV.resendApiKey) return { sent: false, error: "RESEND_API_KEY nicht konfiguriert" };
  const message = buildCheckoutFailureAlert(payload);
  try {
    const response = await fetch(RESEND_EMAILS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ENV.resendApiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": `checkout-failure-${payload.orderId}`,
      },
      body: JSON.stringify({
        from: "369 Research <noreply@coreversand.de>",
        reply_to: "support@369research.eu",
        to: [ENV.operatorAlertEmail],
        subject: message.subject,
        text: message.text,
        html: message.html,
        tags: [{ name: "kind", value: "checkout_failure_alert" }],
      }),
    });
    if (!response.ok) return { sent: false, error: `Resend HTTP ${response.status}` };
    const result = await response.json().catch(() => ({})) as { id?: string };
    return { sent: true, messageId: result.id || null };
  } catch (error: any) {
    return { sent: false, error: error?.message || "Netzwerkfehler beim Betreiberalarm" };
  }
}

async function updateCheckoutFailureAlert(
  orderId: string,
  result: Awaited<ReturnType<typeof sendCheckoutFailureAlert>>
): Promise<void> {
  const pool = await getPool();
  if (!pool) return;
  if (result.sent) {
    await pool.query(
      `UPDATE checkout_failure_alerts
       SET alert_status = 'sent', provider_message_id = $2, alert_sent_at = NOW(), updated_at = NOW()
       WHERE attempted_order_id = $1`,
      [orderId, result.messageId]
    );
    return;
  }
  await pool.query(
    `UPDATE checkout_failure_alerts
     SET alert_status = 'failed', last_error = $2, updated_at = NOW()
     WHERE attempted_order_id = $1`,
    [orderId, result.error]
  );
}

checkoutErrorRouter.post("/api/checkout-error", async (req: Request, res: Response) => {
  let payload: StoredCheckoutFailure;
  try {
    payload = normalizeCheckoutFailurePayload(req.body);
  } catch (error: any) {
    return res.status(400).json({ success: false, error: error?.message || "Ungültiger Fehlerbericht" });
  }

  try {
    await ensureCheckoutFailureSchema();
    const { shouldAlert } = await persistCheckoutFailure(payload);
    if (!shouldAlert) {
      return res.status(200).json({ success: true, stored: true, alert: "already_sent_or_in_progress", ...checkoutFailureNotificationStatus("already_sent_or_in_progress") });
    }

    const alertResult = await sendCheckoutFailureAlert(payload);
    await updateCheckoutFailureAlert(payload.orderId, alertResult);
    if (!alertResult.sent) {
      return res.status(503).json({ success: false, stored: true, error: alertResult.error, ...checkoutFailureNotificationStatus("failed") });
    }

    return res.status(201).json({ success: true, stored: true, alert: "sent", ...checkoutFailureNotificationStatus("accepted") });
  } catch (error: any) {
    console.error("[checkout-error] recovery failure:", error?.message || error);
    return res.status(503).json({ success: false, error: "Checkout-Fehlerbericht konnte nicht sicher gespeichert werden.", ...checkoutFailureNotificationStatus("unknown") });
  }
});
