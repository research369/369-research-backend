import { appendOrderDiscountHtml, appendOrderDiscountText, buildOrderDiscountMessagePresentation } from "./orderDiscountMessagePresentation.js";
import type { OrderDiscountMessageSnapshot } from "./orderDiscountMessageContract.js";
import { isBacWaterOrderName, presentBacWaterOrderItem } from "./bacWaterOrderPresentation.js";
/**
 * E-Mail Service – Sends order confirmation emails to customers via Resend
 * Uses Resend API (https://resend.com)
 */

import { generateSKUFromName } from "./articleCodes.js";
import { sendAndArchiveAutomaticOrderEmail } from "./crmCommunicationService.js";
import { getReleasedBankTransferInstructions } from "./paymentInstructionsConfig.js";

const RESEND_API_URL = "https://api.resend.com/emails";

/**
 * BCC-Adresse für alle Kunden-E-Mails (Bestellbestätigung, Versandbestätigung, Packing).
 * Pakko erhält so eine Kopie jeder an den Kunden gesendeten Nachricht.
 * Nur hier pflegen – gilt für alle sendXxxEmail-Funktionen.
 */
const CUSTOMER_EMAIL_BCC = "369rebackup@gmail.com";

export interface OrderEmailData {
  dispatchNotice?: string;
  orderId: string;
  /** Explicit DE/EN preference saved with the concrete order. */
  communicationLanguage?: "de" | "en";
  storeKey?: "369research" | "peps4pets";
  externalOrderReference?: string | null;
  customer: {
    firstName: string;
    lastName: string;
    email?: string | null;
    phone: string;
    street: string;
    houseNumber: string;
    zip: string;
    city: string;
    country: string;
    company?: string | null;
  };
  items: {
    name: string;
    dosage?: string | null;
    variant?: string | null;
    price: number;
    quantity: number;
    isNasalSpray?: boolean;
    isNasalDiySet?: boolean;
    isPlugPlay?: boolean;
  }[];
  subtotal: number;
  discount: number;
  discountCode?: string | null;
  discountBreakdown?: unknown;
  creditUsed?: unknown;
  kwkCreditUsed?: unknown;
  orderDiscountSnapshot?: OrderDiscountMessageSnapshot;
  shipping: number;
  total: number;
  paymentMethod: string;
}

function getPaymentMethodLabel(method: string): string {
  switch (method) {
    case "bunq": return "SEPA- oder Echtzeitüberweisung (Wise)";
    case "SEPA": return "SEPA-Überweisung";
    case "creditCard": return "SEPA- oder Echtzeitüberweisung (Wise)";
    case "Kreditkarte": return "Kreditkarte";
    case "wise": return "SEPA- oder Echtzeitüberweisung (Wise)";
    case "Bar": return "Barzahlung";
    case "PayPal": return "PayPal";
    case "Crypto": return "Kryptowährung";
    case "Guthaben": return "Partner-Guthaben";
    case "Sonstige": return "Sonstige Zahlungsart";
    default: return method;
  }
}

function getPaymentMethodLabelEn(method: string): string {
  switch (method) {
    case "bunq": return "SEPA or instant bank transfer (Wise)";
    case "SEPA": return "SEPA bank transfer";
    case "creditCard": return "SEPA or instant bank transfer (Wise)";
    case "Kreditkarte": return "Card payment";
    case "wise": return "SEPA or instant bank transfer (Wise)";
    case "Bar": return "Cash payment";
    case "PayPal": return "PayPal";
    case "Crypto": return "Cryptocurrency";
    case "Guthaben": return "Partner credit";
    case "Sonstige": return "Other payment method";
    default: return method;
  }
}

function buildShippingResearchResourcesHtml(language: "de" | "en" = "de"): string {
  if (language === "en") {
    return `
      <div style="margin:24px 0 0;padding:18px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;">
        <p style="margin:0 0 12px;font-size:15px;font-weight:700;color:#1e3a8a;">Resources for your research setup</p>
        <p style="margin:0 0 10px;font-size:14px;color:#374151;line-height:1.6;"><strong>Dosing, mixing &amp; pen settings:</strong><br><a href="https://www.369research.eu/penrechner" style="color:#0040C1;font-weight:600;">www.369research.eu/penrechner</a></p>
        <p style="margin:0 0 10px;font-size:14px;color:#374151;line-height:1.6;"><strong>Pen system &amp; Plug&amp;Play:</strong><br>How to use your pen system with the Plug&amp;Play cartridge: <a href="https://www.369research.eu/plug-and-play" style="color:#0040C1;font-weight:600;">Open guide</a></p>
        <p style="margin:0;font-size:14px;color:#374151;line-height:1.6;"><strong>Stay up to date:</strong><br>Offers, research protocols &amp; insights directly on your phone: <a href="https://whatsapp.com/channel/0029VbCjCg73rZZbFb5d8A11" style="color:#0040C1;font-weight:600;">369 Research WhatsApp channel</a></p>
      </div>`;
  }
  return `
    <div style="margin:24px 0 0;padding:18px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:10px;">
      <p style="margin:0 0 12px;font-size:15px;font-weight:700;color:#1e3a8a;">Informationen für dein Research-Setup</p>
      <p style="margin:0 0 10px;font-size:14px;color:#374151;line-height:1.6;"><strong>Dosierungen, Mischen &amp; Pen-Einstellungen:</strong><br><a href="https://www.369research.eu/penrechner" style="color:#0040C1;font-weight:600;">www.369research.eu/penrechner</a></p>
      <p style="margin:0 0 10px;font-size:14px;color:#374151;line-height:1.6;"><strong>Pen-System &amp; Plug&amp;Play:</strong><br>So verwendest du dein Pen-System mit einer Plug&amp;Play-Patrone: <a href="https://www.369research.eu/plug-and-play" style="color:#0040C1;font-weight:600;">Anleitung öffnen</a></p>
      <p style="margin:0;font-size:14px;color:#374151;line-height:1.6;"><strong>Bleib auf dem Laufenden:</strong><br>Angebote, Research-Protokolle &amp; Insights direkt auf deinem Handy: <a href="https://whatsapp.com/channel/0029VbCjCg73rZZbFb5d8A11" style="color:#0040C1;font-weight:600;">Zum 369 Research WhatsApp-Kanal</a></p>
    </div>`;
}

function buildBankDetailsHtml(instructions: Awaited<ReturnType<typeof getReleasedBankTransferInstructions>>, language: "de" | "en" = "de"): string {
  if (!instructions?.accounts.length) return "";
  const labels = language === "en"
    ? { account: "Bank account", holder: "Account holder", iban: "IBAN", bic: "BIC / SWIFT", address: "Bank address" }
    : { account: "Bankverbindung", holder: "Empfänger", iban: "IBAN", bic: "BIC / SWIFT", address: "Bankadresse" };
  return instructions.accounts.map((account) => `
    <tr><td style="padding:8px 12px;color:#6b7280;font-size:14px;">${labels.account}</td><td style="padding:8px 12px;font-size:14px;font-weight:600;">${escapeHtml(language === "en" ? account.labelEn : account.labelDe)}</td></tr>
    <tr><td style="padding:8px 12px;color:#6b7280;font-size:14px;">${labels.holder}</td><td style="padding:8px 12px;font-size:14px;font-weight:600;">${escapeHtml(account.accountHolder)}</td></tr>
    <tr><td style="padding:8px 12px;color:#6b7280;font-size:14px;">${labels.iban}</td><td style="padding:8px 12px;font-size:14px;font-weight:600;">${escapeHtml(account.iban)}</td></tr>
    <tr><td style="padding:8px 12px;color:#6b7280;font-size:14px;">${labels.bic}</td><td style="padding:8px 12px;font-size:14px;font-weight:600;">${escapeHtml(account.bic)}</td></tr>
    ${account.bankAddress ? `<tr><td style="padding:8px 12px;color:#6b7280;font-size:14px;">${labels.address}</td><td style="padding:8px 12px;font-size:14px;">${escapeHtml(account.bankAddress)}</td></tr>` : ""}
  `).join("<tr><td colspan=\"2\" style=\"border-top:1px solid #dbeafe;\"></td></tr>");
}

export function buildBankTransferIntroHtml(bankDetailsHtml: string, language: "de" | "en" = "de"): string {
  if (!bankDetailsHtml) return "";
  if (language === "en") {
    return `<p style="margin:0 0 14px;font-size:13px;color:#374151;line-height:1.55;">You can transfer the amount by <strong>SEPA or instant bank transfer</strong> to <strong>our Wise bank account</strong>. Bank transfer is the reliable payment method.</p>`;
  }
  return `<p style="margin:0 0 14px;font-size:13px;color:#374151;line-height:1.55;">Du kannst den Betrag per <strong>SEPA- oder Echtzeitüberweisung</strong> auf <strong>unser Wise-Konto</strong> überweisen. Überweisung ist der zuverlässige Zahlungsweg.</p>`;
}


/** Explicit native plain text: keep real link targets and table boundaries. */
export function nativeMessagePlainText(html: string): string {
  return html.replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)')
    .replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<\/(?:tr|h[1-6]|p|div|section|li|table)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ': ').replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#0?39;/g, "'").replace(/&quot;/g, '"')
    .replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
function confirmationDiscount(data: OrderEmailData, language: 'de' | 'en') {
  return buildOrderDiscountMessagePresentation(data.orderDiscountSnapshot ?? data, language);
}

export function buildOrderConfirmationHtml(data: OrderEmailData, bankDetailsHtml: string): string {
  const nextPaymentStep = bankDetailsHtml
    ? `Überweise <strong>${data.total.toFixed(2)} €</strong> auf unser Wise-Konto mit dem Verwendungszweck <strong>${escapeHtml(data.orderId)}</strong>`
    : `Nutze die gewählte Zahlungsart und gib als Verwendungszweck <strong>${escapeHtml(data.orderId)}</strong> an`;
  const itemRows = data.items.map(presentBacWaterOrderItem).map(item => {
    const sku = isBacWaterOrderName(item.name) ? item.name : generateSKUFromName(item.name, item.dosage || item.variant);
    return `
    <tr>
      <td style="padding:10px 12px;border-bottom:1px solid #f3f4f6;font-size:14px;font-family:monospace;font-weight:600;">
        ${escapeHtml(sku)}${item.variant ? ` – ${escapeHtml(item.variant)}` : ""}
      </td>
      <td style="padding:10px 12px;border-bottom:1px solid #f3f4f6;font-size:14px;text-align:center;">${item.quantity}</td>
      <td style="padding:10px 12px;border-bottom:1px solid #f3f4f6;font-size:14px;text-align:right;">${(item.price * item.quantity).toFixed(2)} €</td>
    </tr>
  `;
  }).join("");

  return `
<!DOCTYPE html>
<html lang="de">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background-color:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:600px;margin:0 auto;padding:20px;">
    
    <!-- Header -->
    <div style="background:linear-gradient(135deg,#0f172a,#1e293b);border-radius:12px 12px 0 0;padding:32px;text-align:center;">
      <h1 style="color:#ffffff;margin:0;font-size:24px;font-weight:700;">369 Research</h1>
      <p style="color:#94a3b8;margin:8px 0 0;font-size:14px;">Bestellbestätigung</p>
    </div>

    <!-- Warning Banner -->
    <div style="background:#fef3c7;border-left:4px solid #f59e0b;padding:16px 20px;margin:0;">
      <p style="margin:0;font-size:14px;font-weight:600;color:#92400e;">⚠ Wichtiger Hinweis zur Zahlung</p>
      <p style="margin:6px 0 0;font-size:13px;color:#78350f;">Bitte überweise den Betrag eigenständig. Der Versand erfolgt erst nach Zahlungseingang auf unserem Konto.</p>
    </div>

    <!-- Content -->
    <div style="background:#ffffff;padding:24px;border:1px solid #e5e7eb;">
      
      <!-- Order Info -->
      <div style="margin-bottom:24px;">
        <h2 style="font-size:18px;color:#111827;margin:0 0 4px;">Bestellung ${escapeHtml(data.orderId)}</h2>
        <p style="font-size:13px;color:#6b7280;margin:0;">Vielen Dank für deine Bestellung, ${escapeHtml(data.customer.firstName)}!</p>
      </div>

      <!-- Items Table -->
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        <thead>
          <tr style="background:#f9fafb;">
            <th style="padding:10px 12px;text-align:left;font-size:12px;color:#6b7280;text-transform:uppercase;letter-spacing:0.5px;">Artikel</th>
            <th style="padding:10px 12px;text-align:center;font-size:12px;color:#6b7280;text-transform:uppercase;letter-spacing:0.5px;">Menge</th>
            <th style="padding:10px 12px;text-align:right;font-size:12px;color:#6b7280;text-transform:uppercase;letter-spacing:0.5px;">Preis</th>
          </tr>
        </thead>
        <tbody>
          ${itemRows}
        </tbody>
      </table>

      ${appendOrderDiscountHtml("", confirmationDiscount(data, "de"))}
      <!-- Totals -->
      <div style="border-top:2px solid #e5e7eb;padding-top:12px;">
        <table style="width:100%;border-collapse:collapse;">
          <tr><td style="padding:4px 0;font-size:14px;color:#6b7280;">Zwischensumme</td><td style="padding:4px 0;font-size:14px;text-align:right;">${data.subtotal.toFixed(2)} €</td></tr>
          ${data.discount > 0 ? `<tr><td style="padding:4px 0;font-size:14px;color:#059669;">Abzüge gesamt (Rabatte/Guthaben)</td><td style="padding:4px 0;font-size:14px;text-align:right;color:#059669;">-${data.discount.toFixed(2)} €</td></tr>` : ""}
          <tr><td style="padding:4px 0;font-size:14px;color:#6b7280;">Versand${data.items.some(i => (i as any).isPlugPlay || ((i as any).isNasalSpray && !(i as any).isNasalDiySet)) ? ' \u2744\ufe0f' : ''}</td><td style="padding:4px 0;font-size:14px;text-align:right;">${data.shipping > 0 ? data.shipping.toFixed(2) + " €" : "Kostenlos"}</td></tr>
          ${data.items.some(i => (i as any).isPlugPlay || ((i as any).isNasalSpray && !(i as any).isNasalDiySet)) ? '<tr><td colspan="2" style="padding:2px 0 6px;font-size:12px;color:#0284c7;">\u2744\ufe0f Gek\u00fchlter Versand; der gespeicherte Versandbetrag steht oben</td></tr>' : ''}
          ${data.items.some(i => (i as any).isPlugPlay || ((i as any).isNasalSpray && !(i as any).isNasalDiySet)) ? `<tr><td colspan="2" style="padding:6px 0 4px;"><div style="background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:12px 14px;font-size:13px;color:#9a3412;"><strong>\u26a0\ufe0f Wichtiger Versandhinweis (K\u00fchlprodukte)</strong><br>Bestellungen mit Patronen (Plug &amp; Play) oder Nasensprays werden aus Gr\u00fcnden der K\u00fchlkettensicherheit ausschlie\u00dflich <strong>Montag bis Donnerstag</strong> versendet. Bestellungen die nach Donnerstag eingehen, werden am darauffolgenden <strong>Montag</strong> verschickt.</div></td></tr>` : ''}
          <tr><td style="padding:8px 0 0;font-size:18px;font-weight:700;color:#111827;border-top:1px solid #e5e7eb;">Gesamt</td><td style="padding:8px 0 0;font-size:18px;font-weight:700;text-align:right;color:#111827;border-top:1px solid #e5e7eb;">${data.total.toFixed(2)} €</td></tr>
        </table>
      </div>
    </div>

    <!-- Payment Details -->
    <div style="background:#eff6ff;border:1px solid #bfdbfe;border-top:none;padding:24px;">
      <h3 style="font-size:16px;color:#1e40af;margin:0 0 12px;">Zahlungsinformationen</h3>
      ${buildBankTransferIntroHtml(bankDetailsHtml)}
      <table style="width:100%;border-collapse:collapse;">
        <tr><td style="padding:8px 12px;color:#6b7280;font-size:14px;">Zahlungsart</td><td style="padding:8px 12px;font-size:14px;font-weight:600;">${getPaymentMethodLabel(data.paymentMethod)}</td></tr>
        ${bankDetailsHtml}
        <tr style="background:#dbeafe;">
          <td style="padding:12px;color:#1e40af;font-size:14px;font-weight:600;">Verwendungszweck</td>
          <td style="padding:12px;font-size:16px;font-weight:700;color:#1e40af;letter-spacing:1px;">${escapeHtml(data.orderId)}</td>
        </tr>
        <tr><td style="padding:8px 12px;color:#6b7280;font-size:14px;">Betrag</td><td style="padding:8px 12px;font-size:14px;font-weight:600;">${data.total.toFixed(2)} €</td></tr>
      </table>
    </div>

    <!-- Shipping Address -->
    <div style="background:#ffffff;border:1px solid #e5e7eb;border-top:none;padding:24px;">
      <h3 style="font-size:16px;color:#111827;margin:0 0 8px;">Lieferadresse</h3>
      <p style="font-size:14px;color:#374151;margin:0;line-height:1.6;">
        ${escapeHtml(data.customer.firstName)} ${escapeHtml(data.customer.lastName)}${data.customer.company ? `<br>${escapeHtml(data.customer.company)}` : ""}<br>
        ${escapeHtml(data.customer.street)} ${escapeHtml(data.customer.houseNumber)}<br>
        ${escapeHtml(data.customer.zip)} ${escapeHtml(data.customer.city)}<br>
        ${escapeHtml(data.customer.country)}
      </p>
    </div>

    <!-- Next Steps -->
    <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-top:none;border-radius:0 0 12px 12px;padding:24px;">
      <h3 style="font-size:16px;color:#166534;margin:0 0 12px;">Nächste Schritte</h3>
      <ol style="margin:0;padding:0 0 0 20px;font-size:14px;color:#15803d;line-height:1.8;">
        <li>${nextPaymentStep}</li>
        <li>Nach Zahlungseingang wird deine Bestellung verpackt</li>
        <li>Du erhältst eine Versandbenachrichtigung mit Tracking-Nummer</li>
      </ol>
    </div>

    <!-- Footer -->
    <div style="text-align:center;padding:24px;font-size:12px;color:#9ca3af;">
      <p style="margin:0;">369 Research · Forschungsmaterialien</p>
      <p style="margin:4px 0 0;">Bei Fragen: WhatsApp +4915510063537</p>
    </div>
  </div>
</body>
</html>`;
}

export function buildEnglishOrderConfirmationHtml(data: OrderEmailData, bankDetailsHtml: string): string {
  const itemRows = data.items.map(presentBacWaterOrderItem).map((item) => {
    const sku = isBacWaterOrderName(item.name) ? item.name : generateSKUFromName(item.name, item.dosage || item.variant);
    return `<tr><td style="padding:10px 12px;border-bottom:1px solid #f3f4f6;font:600 14px monospace;">${escapeHtml(sku)}${item.variant ? ` – ${escapeHtml(item.variant)}` : ""}</td><td style="padding:10px 12px;border-bottom:1px solid #f3f4f6;text-align:center;">${item.quantity}</td><td style="padding:10px 12px;border-bottom:1px solid #f3f4f6;text-align:right;">${(item.price * item.quantity).toFixed(2)} €</td></tr>`;
  }).join("");
  const coldChain = data.items.some((item) => item.isPlugPlay || (item.isNasalSpray && !item.isNasalDiySet));
  const paymentStep = bankDetailsHtml
    ? `Transfer <strong>${data.total.toFixed(2)} €</strong> to our Wise bank account using <strong>${data.orderId}</strong> as the payment reference.`
    : `Use the selected payment method and enter <strong>${data.orderId}</strong> as the payment reference.`;

  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head><body style="margin:0;padding:0;background:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;"><div style="max-width:600px;margin:0 auto;padding:20px;"><header style="background:linear-gradient(135deg,#0f172a,#1e293b);border-radius:12px 12px 0 0;padding:32px;text-align:center;"><h1 style="color:#fff;margin:0;font-size:24px;">369 Research</h1><p style="color:#94a3b8;margin:8px 0 0;font-size:14px;">Order confirmation</p></header><section style="background:#fef3c7;border-left:4px solid #f59e0b;padding:16px 20px;"><strong style="font-size:14px;color:#92400e;">⚠ Important payment notice</strong><p style="margin:6px 0 0;font-size:13px;color:#78350f;">Please transfer the amount independently. Shipping starts only after the payment has reached our account.</p></section><main style="background:#fff;padding:24px;border:1px solid #e5e7eb;"><h2 style="font-size:18px;color:#111827;margin:0 0 4px;">Order ${escapeHtml(data.orderId)}</h2><p style="font-size:14px;color:#6b7280;margin:0 0 24px;">Thank you for your order, ${escapeHtml(data.customer.firstName)}!</p><table style="width:100%;border-collapse:collapse;"><thead><tr style="background:#f9fafb;"><th style="padding:10px 12px;text-align:left;font-size:12px;color:#6b7280;">ITEM</th><th style="padding:10px 12px;text-align:center;font-size:12px;color:#6b7280;">QTY</th><th style="padding:10px 12px;text-align:right;font-size:12px;color:#6b7280;">PRICE</th></tr></thead><tbody>${itemRows}</tbody></table>${appendOrderDiscountHtml("", confirmationDiscount(data, "en"))}<table style="width:100%;border-collapse:collapse;margin-top:12px;border-top:2px solid #e5e7eb;"><tr><td style="padding:8px 0;color:#6b7280;">Subtotal</td><td style="padding:8px 0;text-align:right;">${data.subtotal.toFixed(2)} €</td></tr>${data.discount > 0 ? `<tr><td style="padding:4px 0;color:#059669;">Total deductions (discounts/credits)</td><td style="padding:4px 0;text-align:right;color:#059669;">-${data.discount.toFixed(2)} €</td></tr>` : ""}<tr><td style="padding:4px 0;color:#6b7280;">Shipping${coldChain ? " ❄️" : ""}</td><td style="padding:4px 0;text-align:right;">${data.shipping > 0 ? `${data.shipping.toFixed(2)} €` : "Free"}</td></tr>${coldChain ? '<tr><td colspan="2" style="padding:4px 0 8px;font-size:12px;color:#0284c7;">❄️ Refrigerated packaging; the recorded shipping amount is shown above.</td></tr>' : ""}<tr><td style="padding:10px 0 0;border-top:1px solid #e5e7eb;font-weight:700;font-size:18px;">Total</td><td style="padding:10px 0 0;border-top:1px solid #e5e7eb;text-align:right;font-weight:700;font-size:18px;">${data.total.toFixed(2)} €</td></tr></table></main><section style="background:#eff6ff;border:1px solid #bfdbfe;border-top:none;padding:24px;"><h3 style="font-size:16px;color:#1e40af;margin:0 0 12px;">Payment information</h3>${buildBankTransferIntroHtml(bankDetailsHtml, "en")}<table style="width:100%;border-collapse:collapse;"><tr><td style="padding:8px 12px;color:#6b7280;">Payment method</td><td style="padding:8px 12px;font-weight:600;">${escapeHtml(getPaymentMethodLabelEn(data.paymentMethod))}</td></tr>${bankDetailsHtml}<tr style="background:#dbeafe;"><td style="padding:12px;color:#1e40af;font-weight:600;">Payment reference</td><td style="padding:12px;color:#1e40af;font-weight:700;letter-spacing:1px;">${escapeHtml(data.orderId)}</td></tr><tr><td style="padding:8px 12px;color:#6b7280;">Amount</td><td style="padding:8px 12px;font-weight:600;">${data.total.toFixed(2)} €</td></tr></table></section><section style="background:#fff;border:1px solid #e5e7eb;border-top:none;padding:24px;"><h3 style="font-size:16px;color:#111827;margin:0 0 8px;">Shipping address</h3><p style="margin:0;font-size:14px;color:#374151;line-height:1.6;">${escapeHtml(data.customer.firstName)} ${escapeHtml(data.customer.lastName)}${data.customer.company ? `<br>${escapeHtml(data.customer.company)}` : ""}<br>${escapeHtml(data.customer.street)} ${escapeHtml(data.customer.houseNumber)}<br>${escapeHtml(data.customer.zip)} ${escapeHtml(data.customer.city)}<br>${escapeHtml(data.customer.country)}</p></section><section style="background:#f0fdf4;border:1px solid #bbf7d0;border-top:none;border-radius:0 0 12px 12px;padding:24px;"><h3 style="font-size:16px;color:#166534;margin:0 0 12px;">Next steps</h3><ol style="margin:0;padding:0 0 0 20px;font-size:14px;color:#15803d;line-height:1.8;"><li>${paymentStep}</li><li>We will pack your order after payment is received.</li><li>You will receive a shipping notification with your tracking number.</li></ol></section><footer style="text-align:center;padding:24px;font-size:12px;color:#9ca3af;"><p style="margin:0;">369 Research · Research materials</p><p style="margin:4px 0 0;">Questions? WhatsApp +4915510063537</p></footer></div></body></html>`;
}

const PEPS4PETS_EMAIL_PROFILE = {
  // Übergangsprofil: P4P-Layout und -Betreff bleiben getrennt, der etablierte
  // Coreversand-Absender übernimmt bis zur aktivierten P4P-Mailbox Zustellung
  // und Antworten.
  from: "369 Research <noreply@coreversand.de>",
  senderEmail: "noreply@coreversand.de",
  senderName: "369 Research",
  replyTo: "support@369research.eu",
} as const;

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[character] || character));
}

function buildPeps4petsOrderConfirmationHtml(data: OrderEmailData, customerReference: string, bankDetailsHtml: string): string {
  const itemRows = data.items.map(presentBacWaterOrderItem).map((item) => `
    <tr><td style="padding:12px 0;border-bottom:1px solid #dce9df;color:#143d32;font-size:14px;">${escapeHtml(item.name)}${item.variant ? ` · ${escapeHtml(item.variant)}` : ""}</td><td style="padding:12px 8px;border-bottom:1px solid #dce9df;text-align:center;color:#486259;font-size:14px;">${item.quantity}×</td><td style="padding:12px 0;border-bottom:1px solid #dce9df;text-align:right;color:#143d32;font-weight:700;font-size:14px;">${(item.price * item.quantity).toFixed(2)} €</td></tr>`).join("");

  return `<!doctype html><html lang="de"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head><body style="margin:0;background:#f4f7f3;color:#143d32;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;"><main style="max-width:640px;margin:0 auto;padding:32px 18px;"><section style="background:#fff;border:1px solid #d9e4dc;border-radius:24px;overflow:hidden;"><header style="padding:28px 32px;background:#143d32;color:#fff;"><p style="margin:0 0 10px;font-size:11px;letter-spacing:1.5px;color:#cfe0d1;">PEPS4PETS · VETERINÄRWISSENSCHAFTLICHE FORSCHUNG</p><h1 style="margin:0;font-size:28px;line-height:1.2;">Deine Bestellung ist eingegangen.</h1></header><div style="padding:30px 32px;"><p style="margin:0 0 22px;color:#486259;line-height:1.6;">Vielen Dank für deine Bestellung, ${escapeHtml(data.customer.firstName)}.</p><div style="padding:18px 20px;border-radius:16px;background:#f1f6f1;margin-bottom:24px;"><p style="margin:0 0 8px;font-size:11px;letter-spacing:1px;color:#486259;">BESTELLREFERENZ</p><p style="margin:0;font-size:22px;font-weight:800;letter-spacing:.5px;color:#143d32;">${escapeHtml(customerReference)}</p></div><table style="width:100%;border-collapse:collapse;margin-bottom:20px;"><thead><tr><th style="padding:0 0 8px;text-align:left;font-size:11px;letter-spacing:1px;color:#789087;">ARTIKEL</th><th style="padding:0 8px 8px;text-align:center;font-size:11px;letter-spacing:1px;color:#789087;">MENGE</th><th style="padding:0 0 8px;text-align:right;font-size:11px;letter-spacing:1px;color:#789087;">PREIS</th></tr></thead><tbody>${itemRows}</tbody></table>${appendOrderDiscountHtml("", confirmationDiscount(data, "de"))}<div style="padding-top:14px;border-top:1px solid #dce9df;text-align:right;"><span style="color:#486259;font-size:14px;">Gesamtbetrag&nbsp;&nbsp;</span><strong style="font-size:22px;color:#143d32;">${data.total.toFixed(2)} €</strong></div></div><div style="padding:26px 32px;background:#edf5ee;border-top:1px solid #d9e4dc;"><h2 style="margin:0 0 10px;font-size:18px;color:#143d32;">Zahlungsdetails</h2><p style="margin:0 0 14px;color:#486259;line-height:1.55;">Zahlungsart: <strong>${escapeHtml(getPaymentMethodLabel(data.paymentMethod))}</strong></p><table style="width:100%;border-collapse:collapse;background:#fff;border:1px solid #d9e4dc;border-radius:12px;overflow:hidden;"><tbody>${bankDetailsHtml}<tr><td style="padding:10px 12px;color:#789087;font-size:13px;border-top:1px solid #d9e4dc;">Empfänger</td><td style="padding:10px 12px;color:#143d32;font-weight:700;font-size:13px;border-top:1px solid #d9e4dc;">369 Research</td></tr><tr><td style="padding:12px;color:#143d32;font-size:13px;font-weight:700;background:#dcecdf;">Verwendungszweck</td><td style="padding:12px;color:#143d32;font-size:16px;font-weight:800;background:#dcecdf;">${escapeHtml(customerReference)}</td></tr></tbody></table><p style="margin:14px 0 0;color:#486259;font-size:13px;line-height:1.55;">Bitte übernimm Gesamtbetrag und Verwendungszweck exakt. Nach erfolgreicher Zuordnung bereiten wir deine Bestellung weiter vor.</p></div><footer style="padding:20px 32px;text-align:center;color:#789087;font-size:12px;line-height:1.5;">Fragen zu deiner Bestellung? <a href="mailto:support@peps4pets.de" style="color:#143d32;font-weight:700;">support@peps4pets.de</a><br>Peps4pets · Ausschließlich für veterinärwissenschaftliche Forschungszwecke.</footer></section></main></body></html>`;
}

export async function getOrderConfirmationPresentation(data: OrderEmailData): Promise<{
  subject: string;
  html: string;
  plainText: string;
  profile?: typeof PEPS4PETS_EMAIL_PROFILE;
} | null> {
  const isPeps4petsOrder = data.storeKey === "peps4pets";
  const language = data.communicationLanguage === "en" ? "en" : "de";
  let bankDetailsHtml = "";
  try {
    // Every confirmation releases the bank-transfer fallback. This is essential
    // when an optional card / payment-link transaction cannot be processed.
    bankDetailsHtml = buildBankDetailsHtml(await getReleasedBankTransferInstructions(), language);
  } catch (error) {
    console.warn("[Email] Zahlungsinstruktionen konnten nicht geladen werden:", error);
  }
  const customerReference = isPeps4petsOrder ? data.externalOrderReference : data.orderId;
  if (isPeps4petsOrder && !customerReference) return null;

  const presentation = isPeps4petsOrder
    ? {
        subject: `Bestellbestätigung ${customerReference} – Peps4pets`,
        html: buildPeps4petsOrderConfirmationHtml(data, customerReference!, bankDetailsHtml),
        plainText: nativeMessagePlainText(buildPeps4petsOrderConfirmationHtml(data, customerReference!, bankDetailsHtml)),
        profile: PEPS4PETS_EMAIL_PROFILE,
      }
    : {
        subject: language === "en"
          ? `Order confirmation ${data.orderId} – 369 Research`
          : `Bestellbestätigung ${data.orderId} – 369 Research`,
        html: language === "en"
          ? buildEnglishOrderConfirmationHtml(data, bankDetailsHtml)
          : buildOrderConfirmationHtml(data, bankDetailsHtml),
        plainText: nativeMessagePlainText(language === "en" ? buildEnglishOrderConfirmationHtml(data, bankDetailsHtml) : buildOrderConfirmationHtml(data, bankDetailsHtml)),
      };
  if(!isPeps4petsOrder&&data.dispatchNotice){
    const notice=escapeHtml(data.dispatchNotice.slice(0,200));
    presentation.html=presentation.html.replace(/(<body\b[^>]*>)/i,'$1<div style="padding:16px;text-align:center;background:#fff3cd;color:#493700;font-size:18px;font-weight:bold">'+notice+'</div>');
    presentation.plainText=nativeMessagePlainText(presentation.html);
  }
  return presentation;
}

export async function sendOrderConfirmationEmail(data: OrderEmailData): Promise<boolean> {
  const recipientEmail = data.customer.email?.trim() || "";
  if (!isValidEmail(recipientEmail)) {
    console.warn(`[Email] Bestellbestätigung übersprungen: keine gültige E-Mail für ${data.orderId}`);
    return false;
  }

  const presentation = await getOrderConfirmationPresentation(data);
  if (!presentation) {
    console.warn(`[Email] Peps4pets confirmation skipped: missing external reference for ${data.orderId}`);
    return false;
  }
  try {
    const result = await sendAndArchiveAutomaticOrderEmail({
      orderId: data.orderId,
      recipientEmail,
      subject: presentation.subject,
      htmlBody: presentation.html,
      plainText: presentation.plainText,
      bcc: [CUSTOMER_EMAIL_BCC],
      // Checkout-Wiederholungen dürfen keine zweite Bestellbestätigung erzeugen.
      idempotencyKey: `order-confirmation-${data.orderId}`,
      ...(presentation.profile || {}),
    });
    if (!result.sent) {
      console.warn(`[Email] Order confirmation failed for ${data.orderId}:`, result.error);
    }
    return result.sent;
  } catch (error) {
    console.warn("[Email] Error sending order confirmation:", error);
    return false;
  }
}

export async function sendAdminOrderNotification(data: OrderEmailData): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn("[Email] RESEND_API_KEY not configured, skipping admin notification");
    return false;
  }

  const itemRows = data.items.map(presentBacWaterOrderItem).map(item => {
    const sku = isBacWaterOrderName(item.name) ? item.name : generateSKUFromName(item.name, item.dosage || item.variant);
    return `<tr>
      <td style="padding:6px 10px;border-bottom:1px solid #f3f4f6;font-size:13px;font-family:monospace;">${sku}${item.variant ? ` – ${item.variant}` : ""}</td>
      <td style="padding:6px 10px;border-bottom:1px solid #f3f4f6;font-size:13px;text-align:center;">${item.quantity}x</td>
      <td style="padding:6px 10px;border-bottom:1px solid #f3f4f6;font-size:13px;text-align:right;">${(item.price * item.quantity).toFixed(2)} €</td>
    </tr>`;
  }).join("");

  const html = `
<!DOCTYPE html>
<html lang="de">
<head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:600px;margin:0 auto;padding:20px;">
    <div style="background:linear-gradient(135deg,#0f172a,#1e293b);border-radius:12px 12px 0 0;padding:24px 32px;">
      <h1 style="color:#fff;margin:0;font-size:20px;">🛒 Neue Bestellung eingegangen</h1>
      <p style="color:#94a3b8;margin:6px 0 0;font-size:14px;">${data.orderId} · ${data.total.toFixed(2)} € · ${getPaymentMethodLabel(data.paymentMethod)}</p>
    </div>
    <div style="background:#fff;padding:24px;border:1px solid #e5e7eb;">
      <h3 style="font-size:15px;color:#111827;margin:0 0 8px;">Kunde</h3>
      <p style="font-size:14px;color:#374151;margin:0 0 4px;"><strong>${data.customer.firstName} ${data.customer.lastName}</strong>${data.customer.company ? ` · ${data.customer.company}` : ""}</p>
      <p style="font-size:14px;color:#374151;margin:0 0 4px;">${data.customer.email} · ${data.customer.phone}</p>
      <p style="font-size:14px;color:#374151;margin:0 0 16px;">${data.customer.street} ${data.customer.houseNumber}, ${data.customer.zip} ${data.customer.city}, ${data.customer.country}</p>
      <h3 style="font-size:15px;color:#111827;margin:0 0 8px;">Positionen</h3>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        <tbody>${itemRows}</tbody>
      </table>
      <table style="width:100%;border-collapse:collapse;">
        <tr><td style="padding:3px 0;font-size:13px;color:#6b7280;">Zwischensumme</td><td style="padding:3px 0;font-size:13px;text-align:right;">${data.subtotal.toFixed(2)} €</td></tr>
        ${data.discount > 0 ? `<tr><td style="padding:3px 0;font-size:13px;color:#059669;">Abzüge gesamt (Rabatte/Guthaben)</td><td style="padding:3px 0;font-size:13px;text-align:right;color:#059669;">-${data.discount.toFixed(2)} €</td></tr>` : ""}
        <tr><td style="padding:3px 0;font-size:13px;color:#6b7280;">Versand${data.items.some(i => (i as any).isPlugPlay || ((i as any).isNasalSpray && !(i as any).isNasalDiySet)) ? ' \u2744\ufe0f' : ''}</td><td style="padding:3px 0;font-size:13px;text-align:right;">${data.shipping > 0 ? data.shipping.toFixed(2) + " €" : "Kostenlos"}</td></tr>
        ${data.items.some(i => (i as any).isPlugPlay || ((i as any).isNasalSpray && !(i as any).isNasalDiySet)) ? '<tr><td colspan="2" style="padding:1px 0 4px;font-size:11px;color:#0284c7;">\u2744\ufe0f Inkl. Aufpreis f\u00fcr gek\u00fchlten Versand </td></tr>' : ''}
        <tr><td style="padding:8px 0 0;font-size:16px;font-weight:700;color:#111827;border-top:2px solid #e5e7eb;">Gesamt</td><td style="padding:8px 0 0;font-size:16px;font-weight:700;text-align:right;color:#111827;border-top:2px solid #e5e7eb;">${data.total.toFixed(2)} €</td></tr>
      </table>
    </div>
    <div style="background:#eff6ff;border:1px solid #bfdbfe;border-top:none;border-radius:0 0 12px 12px;padding:16px 24px;">
      <p style="margin:0;font-size:13px;color:#1e40af;"><strong>Verwendungszweck:</strong> ${data.orderId} · <strong>Zahlungsart:</strong> ${getPaymentMethodLabel(data.paymentMethod)}</p>
    </div>
  </div>
</body>
</html>`;

  try {
    const response = await fetch(RESEND_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "369 Research Shop <noreply@coreversand.de>",
    reply_to: "support@369research.eu",
        to: ["369peptides@gmail.com"],
        subject: `🛒 Neue Bestellung ${data.orderId} – ${data.total.toFixed(2)} € (${data.customer.firstName} ${data.customer.lastName})`,
        html,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.warn(`[Email] Failed to send admin notification (${response.status}):`, errorText);
      return false;
    }

    console.log(`[Email] Admin notification sent for order ${data.orderId}`);
    return true;
  } catch (error) {
    console.warn("[Email] Error sending admin notification:", error);
    return false;
  }
}

// Validates that an email address is real and not a placeholder
function isValidEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  const trimmed = email.trim().toLowerCase();
  // Reject known placeholder addresses
  const placeholders = ["keine@angabe.de", "noreply@", "placeholder", "test@test", "example@", "otc@369research.eu"];
  if (placeholders.some(p => trimmed.includes(p))) return false;
  // Basic RFC 5322 check
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
}

// Sends a single Resend API request, returns { ok, status, body }
async function resendSend(apiKey: string, payload: object): Promise<{ ok: boolean; status: number; body: string }> {
  try {
    const response = await fetch(RESEND_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    const body = await response.text();
    return { ok: response.ok, status: response.status, body };
  } catch (err: any) {
    return { ok: false, status: 0, body: err?.message || "Network error" };
  }
}

// Sends with up to `retries` attempts, waiting `delayMs` between attempts
async function resendWithRetry(
  apiKey: string,
  payload: object,
  retries = 2,
  delayMs = 3000
): Promise<{ ok: boolean; error?: string }> {
  for (let attempt = 1; attempt <= retries; attempt++) {
    const result = await resendSend(apiKey, payload);
    if (result.ok) return { ok: true };
    console.warn(`[Email] Attempt ${attempt}/${retries} failed (HTTP ${result.status}): ${result.body}`);
    if (attempt < retries) await new Promise(r => setTimeout(r, delayMs));
  }
  return { ok: false, error: `Failed after ${retries} attempts` };
}

export async function sendPackingNotificationEmail(data: {
  orderId: string;
  communicationLanguage?: "de" | "en";
  customerEmail: string;
  customerName: string;
  orderDiscountSnapshot?: OrderDiscountMessageSnapshot;
}): Promise<{ sent: boolean; error?: string }> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    const msg = "RESEND_API_KEY nicht konfiguriert";
    console.warn(`[Email] ${msg}`);
    return { sent: false, error: msg };
  }

  if (!isValidEmail(data.customerEmail)) {
    const msg = `Keine gültige E-Mail-Adresse hinterlegt ("${data.customerEmail}") – bitte im Kundendatensatz nachtragen`;
    console.warn(`[Email] Packing notification skipped for order ${data.orderId}: ${msg}`);
    return { sent: false, error: msg };
  }

  const language = data.communicationLanguage === "en" ? "en" : "de";
  const copy = language === "en"
    ? {
        title: "Packing update",
        headline: "✅ Your parcel has just been packed!",
        greeting: `Hello ${escapeHtml(data.customerName)},<br><br>your parcel for order <strong>${escapeHtml(data.orderId)}</strong> has been carefully packed and electronically registered. 📦🔬`,
        details: "✅ <strong>Parcel packed & electronically registered</strong><br>🚚 <strong>Shipping is being prepared</strong> – your parcel will be on its way soon<br>📬 <strong>Shipping confirmation follows</strong> – you will receive another message with your tracking number and tracking link once your parcel has been collected",
        support: "If you have any questions, you can reach us anytime via WhatsApp: +4915510063537",
        subject: `✅ Your parcel (${data.orderId}) has been packed & is being prepared for shipping 📦 – 369 Research`,
      }
    : {
        title: "Versandvorbereitung",
        headline: "✅ Dein Paket wurde soeben verpackt!",
        greeting: `Hallo ${escapeHtml(data.customerName)},<br><br>dein Paket für Bestellung <strong>${escapeHtml(data.orderId)}</strong> wurde soeben sorgfältig verpackt und elektronisch erfasst. 📦🔬`,
        details: "✅ <strong>Paket verpackt & elektronisch erfasst</strong><br>🚚 <strong>Versand wird vorbereitet</strong> – dein Paket ist bald auf dem Weg<br>📬 <strong>Versandbestätigung folgt</strong> – du erhältst eine weitere Nachricht mit deiner Sendungsnummer und dem Tracking-Link, sobald dein Paket abgeholt wurde",
        support: "Bei Fragen stehen wir dir jederzeit zur Verfügung: WhatsApp +4915510063537",
        subject: `✅ Dein Paket (${data.orderId}) wurde verpackt & wird versandfertig gemacht 📦 – 369 Research`,
      };
  const html = `
<!DOCTYPE html>
<html lang="${language}">
<head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background-color:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:600px;margin:0 auto;padding:20px;">
    <div style="background:linear-gradient(135deg,#0f172a,#1e293b);border-radius:12px 12px 0 0;padding:32px;text-align:center;">
      <h1 style="color:#ffffff;margin:0;font-size:24px;">369 Research</h1>
      <p style="color:#94a3b8;margin:8px 0 0;font-size:14px;">${copy.title}</p>
    </div>
    <div style="background:#ffffff;padding:32px;border:1px solid #e5e7eb;border-radius:0 0 12px 12px;">
      <div style="text-align:center;margin-bottom:24px;">
        <div style="font-size:48px;margin-bottom:12px;">📦</div>
        <h2 style="font-size:22px;color:#111827;margin:0 0 8px;">${copy.headline}</h2>
        <p style="font-size:15px;color:#374151;line-height:1.6;margin:0;">${copy.greeting}</p>
      </div>
      <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:20px;margin:24px 0;">
        <p style="margin:0;font-size:14px;color:#166534;line-height:1.8;">
          ${copy.details}
        </p>
      </div>
      <p style="font-size:13px;color:#6b7280;margin-top:20px;text-align:center;">${copy.support}</p>
    </div>
    <div style="text-align:center;padding:16px;font-size:12px;color:#9ca3af;">369 Research · ${language === "en" ? "Research materials" : "Forschungsmaterialien"}</div>
  </div>
</body>
</html>`;

  try {
    const result = await sendAndArchiveAutomaticOrderEmail({
      orderId: data.orderId,
      recipientEmail: data.customerEmail,
      subject: copy.subject,
      htmlBody: data.orderDiscountSnapshot ? appendOrderDiscountHtml(html, buildOrderDiscountMessagePresentation(data.orderDiscountSnapshot, language)) : html,
      plainText: data.orderDiscountSnapshot ? appendOrderDiscountText(nativeMessagePlainText(html), buildOrderDiscountMessagePresentation(data.orderDiscountSnapshot, language)) : nativeMessagePlainText(html),
      bcc: [CUSTOMER_EMAIL_BCC],
      idempotencyKey: `packing-notification-${data.orderId}`,
    });
    if (result.sent) {
      console.log(`[Email] Packing notification sent to ${data.customerEmail} for order ${data.orderId}`);
      return { sent: true };
    }
    return { sent: false, error: result.error || "Unbekannter Fehler beim E-Mail-Versand" };
  } catch (error: any) {
    const msg = error?.message || "Unbekannter Fehler beim E-Mail-Versand";
    console.warn(`[Email] Packing notification failed for order ${data.orderId}: ${msg}`);
    return { sent: false, error: msg };
  }
}

export async function sendShippingNotificationEmail(data: {
  orderId: string;
  communicationLanguage?: "de" | "en";
  customerEmail: string;
  customerName: string;
  orderDiscountSnapshot?: OrderDiscountMessageSnapshot;
  trackingNumber?: string;
  trackingCarrier?: string;
}): Promise<{ sent: boolean; error?: string }> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    const msg = "RESEND_API_KEY nicht konfiguriert";
    console.warn(`[Email] ${msg}`);
    return { sent: false, error: msg };
  }

  // Validate email before attempting send
  if (!isValidEmail(data.customerEmail)) {
    const msg = `Keine gültige E-Mail-Adresse hinterlegt ("${data.customerEmail}") – bitte im Kundendatensatz nachtragen`;
    console.warn(`[Email] Shipping notification skipped for order ${data.orderId}: ${msg}`);
    return { sent: false, error: msg };
  }

  const language = data.communicationLanguage === "en" ? "en" : "de";
  const copy = language === "en"
    ? {
        title: "Shipping notification",
        greeting: "Hello",
        body: `your parcel (${escapeHtml(data.orderId)}) has been carefully packed and registered with DHL for shipping. It will be handed over to DHL during the course of today.`,
        tracking: "Your tracking information:",
        trackingNumber: "Tracking number:",
        trackingButton: "Track shipment →",
        support: "If you have any questions, you can reach us anytime via WhatsApp.",
        subject: `Your parcel is on its way – ${data.orderId}`,
      }
    : {
        title: "Versandbenachrichtigung",
        greeting: "Hallo",
        body: `dein Paket (${escapeHtml(data.orderId)}) wurde sorgfältig gepackt und bei DHL für den Versand registriert. Es wird heute im Laufe des Tages bei DHL eingeliefert.`,
        tracking: "Deine Sendungsverfolgung:",
        trackingNumber: "Sendungsnummer:",
        trackingButton: "Sendung verfolgen →",
        support: "Bei Fragen erreichst du uns jederzeit per WhatsApp.",
        subject: `Dein Paket ist unterwegs – ${data.orderId}`,
      };
  const trackingInfo = data.trackingNumber
    ? `<p style="font-size:15px;margin:16px 0 8px;"><strong>${copy.tracking}</strong></p>
       <p style="font-size:14px;margin:4px 0;">${copy.trackingNumber} <strong>${escapeHtml(data.trackingNumber)}</strong></p>
       ${data.trackingCarrier === "DHL" ? `<p style="margin:12px 0;"><a href="https://www.dhl.de/de/privatkunden/pakete-empfangen/verfolgen.html?piececode=${encodeURIComponent(data.trackingNumber)}" style="background:#0040C1;color:#ffffff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block;">${copy.trackingButton}</a></p>` : ""}`
    : "";

  const firstName = data.customerName.split(' ')[0];

  const html = `
<!DOCTYPE html>
<html lang="${language}">
<head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background-color:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:600px;margin:0 auto;padding:20px;">
    <div style="background:linear-gradient(135deg,#0f172a,#1e293b);border-radius:12px 12px 0 0;padding:32px;text-align:center;">
      <h1 style="color:#ffffff;margin:0;font-size:24px;">369 Research</h1>
      <p style="color:#94a3b8;margin:8px 0 0;font-size:14px;">${copy.title}</p>
    </div>
    <div style="background:#ffffff;padding:24px;border:1px solid #e5e7eb;border-radius:0 0 12px 12px;">
      <p style="font-size:15px;color:#374151;line-height:1.8;">${copy.greeting} ${escapeHtml(firstName)},</p>
      <p style="font-size:15px;color:#374151;line-height:1.8;">${copy.body}</p>
      ${trackingInfo}
      ${buildShippingResearchResourcesHtml(language)}
      <p style="font-size:13px;color:#6b7280;margin-top:20px;">${copy.support}</p>
    </div>
    <div style="text-align:center;padding:16px;font-size:12px;color:#9ca3af;">369 Research · ${language === "en" ? "Research materials" : "Forschungsmaterialien"}</div>
  </div>
</body>
</html>`;

  try {
    const result = await sendAndArchiveAutomaticOrderEmail({
      orderId: data.orderId,
      recipientEmail: data.customerEmail,
      subject: copy.subject,
      htmlBody: data.orderDiscountSnapshot ? appendOrderDiscountHtml(html, buildOrderDiscountMessagePresentation(data.orderDiscountSnapshot, language)) : html,
      plainText: data.orderDiscountSnapshot ? appendOrderDiscountText(nativeMessagePlainText(html), buildOrderDiscountMessagePresentation(data.orderDiscountSnapshot, language)) : nativeMessagePlainText(html),
      bcc: [CUSTOMER_EMAIL_BCC],
      idempotencyKey: `shipping-notification-${data.orderId}-${data.trackingNumber || "no-tracking"}`,
    });
    if (result.sent) {
      console.log(`[Email] Shipping notification sent to ${data.customerEmail} for order ${data.orderId}`);
      return { sent: true };
    }
    return { sent: false, error: result.error || "Unbekannter Fehler beim E-Mail-Versand" };
  } catch (error: any) {
    const msg = error?.message || "Unbekannter Fehler beim E-Mail-Versand";
    console.warn(`[Email] Shipping notification failed for order ${data.orderId}: ${msg}`);
    return { sent: false, error: msg };
  }
}

/** Immutable payment evidence; never render a later edited orders.total. */
export interface PaymentReceiptSnapshot {
  orderId: string;
  customerFirstName: string;
  customerEmail: string;
  communicationLanguage: 'de' | 'en' | 'it';
  storeKey: '369research' | 'peps4pets';
  externalOrderReference?: string | null;
  amountCents: number;
}
export function buildPaymentReceiptPresentation(data: PaymentReceiptSnapshot) {
  if (!Number.isSafeInteger(data.amountCents) || data.amountCents <= 0) throw Error('PAYMENT_RECEIPT_INVALID_AMOUNT');
  const reference = data.storeKey === 'peps4pets' ? data.externalOrderReference : data.orderId;
  if (!reference || /[\r\n]/.test(reference)) throw Error('PAYMENT_RECEIPT_INVALID_REFERENCE');
  const brand = data.storeKey === 'peps4pets' ? 'Peps4pets' : '369 Research';
  const language = data.communicationLanguage;
  const amount = (data.amountCents / 100).toFixed(2).replace('.', language === 'en' ? '.' : ',');
  const copy = language === 'en' ? {
    subject: `Payment received – Order ${reference}`,
    paragraphs: [`Hello ${data.customerFirstName},`, 'we have received your payment. Thank you!', 'Payment confirmed', `Order: ${reference}\nAmount received: ${amount} €\nStatus: Paid`, 'We have allocated your payment to the order. You do not need to do anything else.', 'Once your order has shipped, you will receive a shipping confirmation with your tracking information.', `Best regards\nYour ${brand} Team`],
  } : language === 'it' ? {
    subject: `Pagamento ricevuto – Ordine ${reference}`,
    paragraphs: [`Ciao ${data.customerFirstName},`, 'abbiamo ricevuto il tuo pagamento. Grazie!', 'Pagamento confermato', `Ordine: ${reference}\nImporto ricevuto: ${amount} €\nStato: Pagato`, "Abbiamo associato il tuo pagamento all’ordine. Non devi fare altro.", 'Non appena il tuo ordine sarà spedito, riceverai la conferma di spedizione con il tracciamento.', `Cordiali saluti\nIl team ${brand}`],
  } : {
    subject: `Zahlung erhalten – Bestellung ${reference}`,
    paragraphs: [`Hallo ${data.customerFirstName},`, 'deine Zahlung ist bei uns eingegangen. Vielen Dank!', 'Zahlung bestätigt', `Bestellung: ${reference}\nErhaltener Betrag: ${amount} €\nStatus: Bezahlt`, 'Wir haben deine Zahlung der Bestellung zugeordnet. Du musst nichts weiter unternehmen.', 'Sobald deine Bestellung versendet wurde, erhältst du die Versandbestätigung mit deiner Sendungsverfolgung.', `Viele Grüße\nDein ${brand} Team`],
  };
  return {
    subject: copy.subject,
    plainText: copy.paragraphs.join('\n\n'),
    html: `<!DOCTYPE html><html lang="${language}"><head><meta charset="UTF-8"></head><body style="font-family:Arial,sans-serif;color:#111827"><main style="max-width:600px;margin:0 auto;padding:24px">${copy.paragraphs.map(text => `<p>${escapeHtml(text).replace(/\n/g, '<br>')}</p>`).join('')}</main></body></html>`,
    profile: data.storeKey === 'peps4pets' ? PEPS4PETS_EMAIL_PROFILE : undefined,
  };
}
export async function sendPaymentReceiptEmail(data: PaymentReceiptSnapshot) {
  const presentation = buildPaymentReceiptPresentation(data);
  const result = await sendAndArchiveAutomaticOrderEmail({
    orderId: data.orderId, recipientEmail: data.customerEmail,
    subject: presentation.subject, htmlBody: presentation.html, plainText: presentation.plainText,
    idempotencyKey: `payment-receipt-${data.orderId}`, bcc: [CUSTOMER_EMAIL_BCC], requestTimeoutMs: 10_000,
    ...(presentation.profile ?? { from: '369 Research <noreply@coreversand.de>', senderName: '369 Research', senderEmail: 'noreply@coreversand.de', replyTo: 'support@369research.eu' }),
  });
  // A provider rejection, archived draft, malformed success or uncertain outcome
  // must remain unknown in priority_order_tasks: never a second automatic send.
  if (!result.sent || !result.resendEmailId) throw Error('PAYMENT_RECEIPT_DELIVERY_UNKNOWN');
  return result;
}
