import { isBacWaterOrderName, presentBacWaterOrderItem } from "./bacWaterOrderPresentation.js";

/** Presentation only: never changes the archived snapshot, checkout or stock. */
export type CheckoutFailureAlertPayload = {
  orderId: string;
  customer: Record<string, unknown>;
  items: Array<Record<string, unknown>>;
  total: number;
  errorMessage: string;
};

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>'"]/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;",
  }[character] || character));
}

function textValue(value: unknown, maxLength = 160): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

/** Only unwrap known tRPC envelopes; never interpret a stack or arbitrary JSON as prose. */
function extractBusinessMessage(rawError: string): string | null {
  let value: unknown = rawError.trim();
  for (let depth = 0; depth < 6; depth++) {
    if (typeof value === "string") {
      const candidate = value.replace(/^API[\s_-]*Error\s*\d{3}\s*:\s*/i, "");
      if (/^[\[{"]/.test(candidate)) {
        try { value = JSON.parse(candidate); continue; } catch { return null; }
      }
      if (candidate !== value || /^API[\s_-]*Error\b/i.test(candidate)) return null;
      return candidate;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.message === "string") return record.message.trim();
    value = record.error ?? record.json;
  }
  return null;
}

export function presentCheckoutFailureCause(rawError: string): { summary: string; detail: string | null } {
  const message = extractBusinessMessage(rawError);
  if (message?.startsWith("Folgende Artikel sind nicht mehr verfügbar:")) {
    return {
      summary: "Bestandsprüfung abgelehnt: Die angefragte Menge ist nicht verfügbar."
        + (message.includes("keine Substitution möglich") ? " Eine Substitution war nicht möglich." : ""),
      detail: message,
    };
  }
  const codeMessages: Record<string, string> = {
    CUSTOMER_ORDER_BLOCKED: "Die Bestellung wurde durch eine Kundensperre abgelehnt.",
    CUSTOMER_DATA_CHANGE_RECONFIRMATION_REQUIRED: "Geänderte Kundendaten müssen erneut bestätigt werden.",
    ADRESSPRUEFUNG_BESTAETIGUNG_ERFORDERLICH: "Die Adresse muss erneut bestätigt werden.",
    MULTIBUY_CODES_NICHT_KOMBINIERBAR: "Die 3-für-2-Aktion ist nicht mit weiteren Rabattcodes kombinierbar.",
  };
  if (message && codeMessages[message]) return { summary: codeMessages[message], detail: null };
  if (message && message.length <= 800 && !/[{}<>\r\n]/.test(message)
      && !/\b(?:API[\s_-]*Error|HTTP\s*\d{3}|TypeError|SyntaxError|NetworkError|TRPCError|Error:|INTERNAL_SERVER_ERROR)\b|failed to fetch|network error|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/i.test(message)) {
    return { summary: message, detail: null };
  }
  return {
    summary: "Die Fehlerursache konnte nicht eindeutig ermittelt werden. Gespeicherten Vorgang und IT-Details prüfen.",
    detail: null,
  };
}

export function presentCheckoutFailureItem(item: Record<string, unknown>): string {
  const quantity = Number(item.quantity);
  const quantityText = Number.isFinite(quantity) && quantity > 0 ? String(quantity) : "Menge nicht hinterlegt";
  const name = textValue(item.name) || "Artikel nicht hinterlegt";
  const dosage = textValue(item.dosage, 64);
  const variant = textValue(item.variant, 120);
  // Historical snapshots may only carry a zero price plus an explicit Gratis label.
  const isFreeGift = item.isFreeGift === true || (item.isFreeGift === undefined
    && item.price !== undefined && item.price !== null && item.price !== ""
    && Number(item.price) === 0 && (/\bgratis\b/i.test(variant)
      || (isBacWaterOrderName(name) && /\b(?:gratis|free)\b/i.test(name))));
  const kind = isFreeGift ? "Gratisposition" : "Reguläre Position (kostenpflichtig laut Checkout)";
  const price = Number(item.price);
  const priceText = item.price !== undefined && item.price !== null && item.price !== "" && Number.isFinite(price)
    ? ` · Stückpreis laut Checkout: ${money(price)}` : "";
  const display = presentBacWaterOrderItem({ name, dosage, variant, isFreeGift, price });
  return `${quantityText}× ${[display.name, display.dosage].filter(Boolean).join(" ")} · ${kind}${display.variant ? ` · ${display.variant}` : ""}${priceText}`;
}

function money(value: number): string {
  return `${(Number.isFinite(value) ? value : 0).toFixed(2).replace(".", ",")} €`;
}

const CUSTOMER_EMAIL_NOTICE = "Keine Kunden-E-Mail über diesen Fehlerpfad versandt. Dieser Pfad sendet ausschließlich einen Betreiberalarm an die konfigurierte Betreiberadresse.";
const DELIVERY_NOTICE = "Provider-Annahme ist kein Nachweis einer E-Mail-Zustellung. Dieser Bericht bestätigt weder einen erfolgreichen Bestellabschluss noch einen Zahlungseingang.";
const REVIEW_NOTICE = "Ob bereits eine Bestellung oder Bestandsbuchung existiert, muss anhand der Fehlerreferenz geprüft werden. Nicht ungeprüft erneut anlegen.";

export function buildCheckoutFailureAlert(payload: CheckoutFailureAlertPayload): { subject: string; text: string; html: string } {
  const customerName = `${textValue(payload.customer.firstName, 100)} ${textValue(payload.customer.lastName, 100)}`.trim() || "Unbekannt";
  const customerEmail = textValue(payload.customer.email, 320) || "nicht hinterlegt";
  const customerPhone = textValue(payload.customer.phone, 50) || "nicht hinterlegt";
  const street = [textValue(payload.customer.street), textValue(payload.customer.houseNumber, 32)].filter(Boolean).join(" ");
  const city = [textValue(payload.customer.zip, 20), textValue(payload.customer.city, 120)].filter(Boolean).join(" ");
  const address = [street, city].filter(Boolean).join(", ") || "nicht vollständig";
  const cause = presentCheckoutFailureCause(payload.errorMessage);
  const items = payload.items.map(presentCheckoutFailureItem);
  if (!items.length) items.push("Keine Artikelpositionen übermittelt");
  const subject = `Checkout-Abschluss fehlgeschlagen · ${payload.orderId}`;
  const text = [
    "Ein Checkout konnte nicht erfolgreich abgeschlossen werden.",
    `Ursache: ${cause.summary}`,
    ...(cause.detail ? [`Ursachendetail: ${cause.detail}`] : []),
    `Fehlerreferenz: ${payload.orderId}`,
    `Kunde: ${customerName}`,
    `E-Mail: ${customerEmail}`,
    `Telefon: ${customerPhone}`,
    `Adresse: ${address}`,
    `Checkout-Betrag (kein Zahlungsnachweis): ${money(payload.total)}`,
    "Artikelpositionen:", ...items.map((item) => `- ${item}`),
    CUSTOMER_EMAIL_NOTICE, DELIVERY_NOTICE,
    "Der Fehlerbericht ist unter failed_orders gespeichert.", REVIEW_NOTICE,
    "", "IT-Details (Originalfehlermeldung; nur zur Diagnose):", payload.errorMessage,
  ].join("\n");
  const row = (label: string, value: string) => `<tr><td style="padding:9px 0;color:#64748b;vertical-align:top;width:34%;">${escapeHtml(label)}</td><td style="padding:9px 0;line-height:1.45;">${escapeHtml(value)}</td></tr>`;
  const html = `<!doctype html><html lang="de"><body style="margin:0;padding:24px;background:#f6f7f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;color:#17212b;">
<section style="max-width:660px;margin:0 auto;background:#fff;border:1px solid #dce1e5;border-radius:14px;overflow:hidden;">
<header style="padding:22px 26px;background:#7f1d1d;color:#fff;"><p style="margin:0 0 6px;font-size:12px;letter-spacing:.08em;">BETRIEBSHINWEIS</p><h1 style="margin:0;font-size:22px;">Checkout-Abschluss fehlgeschlagen</h1></header>
<main style="padding:24px 26px;"><h2 style="font-size:18px;color:#991b1b;">Ursache: ${escapeHtml(cause.summary)}</h2>${cause.detail ? `<p style="line-height:1.5;">${escapeHtml(cause.detail)}</p>` : ""}
<table style="border-collapse:collapse;width:100%;font-size:14px;"><tbody>${row("Fehlerreferenz", payload.orderId)}${row("Kunde", customerName)}${row("E-Mail", customerEmail)}${row("Telefon", customerPhone)}${row("Adresse", address)}${row("Checkout-Betrag (kein Zahlungsnachweis)", money(payload.total))}</tbody></table>
<h2 style="font-size:16px;">Artikelpositionen</h2><ul style="padding-left:20px;line-height:1.6;">${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>
<p style="padding:14px;background:#fef2f2;border-radius:9px;color:#7f1d1d;font-size:13px;line-height:1.5;">${escapeHtml(CUSTOMER_EMAIL_NOTICE)}<br>${escapeHtml(DELIVERY_NOTICE)}</p>
<p style="font-size:13px;line-height:1.5;">Der Fehlerbericht ist unter failed_orders gespeichert. ${escapeHtml(REVIEW_NOTICE)}</p>
<hr style="border:0;border-top:1px solid #dce1e5;"><h2 style="font-size:14px;color:#64748b;">IT-Details (Originalfehlermeldung; nur zur Diagnose)</h2><pre style="white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;line-height:1.45;">${escapeHtml(payload.errorMessage)}</pre>
</main></section></body></html>`;
  return { subject, text, html };
}

/** Existing `alert: sent` means provider acceptance, not delivery or customer mail. */
export function checkoutFailureNotificationStatus(state: "accepted" | "failed" | "already_sent_or_in_progress" | "unknown") {
  return {
    customerEmailStatus: "not_sent" as const,
    operatorAlertStatus: state === "accepted" ? "accepted_by_provider" as const
      : state === "failed" ? "failed_or_unconfirmed" as const : state,
    operatorAlertDeliveryConfirmed: false as const,
  };
}
