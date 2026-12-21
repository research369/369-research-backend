import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCheckoutFailureAlert,
  checkoutFailureNotificationStatus,
  presentCheckoutFailureCause,
  presentCheckoutFailureItem,
} from "./checkoutFailurePresentation.js";
import { normalizeCheckoutFailurePayload, sendCheckoutFailureAlert } from "./checkoutErrorRouter.js";
import { ENV } from "./env.js";

// Reproduces the transport shape and amounts, with synthetic contact details only.
const businessMessage = "Folgende Artikel sind nicht mehr verfügbar: Tirzepatide (10 mg) (Bestand: 1, keine Substitution möglich), Tirzepatide (10 mg) (Bestand: 1, keine Substitution möglich). Bitte entferne sie aus dem Warenkorb.";
const rawError = `API Error 500: ${JSON.stringify({ error: { json: { message: businessMessage, code: -32603, data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, path: "order.create" } } } })}`;
function fixture() {
  return normalizeCheckoutFailurePayload({
    orderId: "FEHLER-369-SYNTHETIC",
    customer: { firstName: "Synthetic", lastName: "Fixture", email: "customer@example.invalid" },
    items: [
      { name: "Tirzepatide", dosage: "10 mg", quantity: 4, price: 49, type: "peptide" },
      { name: "Tirzepatide", dosage: "10 mg", quantity: 2, price: 0, variant: "2f3 Gratis", isFreeGift: true, type: "peptide" },
    ],
    total: 196, subtotal: 196, shipping: 0, paymentMethod: "SEPA", error: rawError,
  });
}

test("tRPC API 500 is presented as a stock rejection, without technical JSON as primary cause", () => {
  const cause = presentCheckoutFailureCause(rawError);
  assert.match(cause.summary, /Bestandsprüfung abgelehnt/);
  assert.match(cause.summary, /angefragte Menge/);
  assert.match(cause.summary, /Substitution war nicht möglich/);
  assert.doesNotMatch(cause.summary, /API Error|INTERNAL_SERVER_ERROR|order\.create|[{}]/);
  assert.equal(cause.detail, businessMessage);
});

test("known nested tRPC and plain business messages are unwrapped safely", () => {
  for (const error of [businessMessage, JSON.stringify({ error: { message: businessMessage } }),
    JSON.stringify({ json: { message: businessMessage } }), JSON.stringify({ message: businessMessage }),
    JSON.stringify(businessMessage)]) {
    assert.match(presentCheckoutFailureCause(error).summary, /Bestandsprüfung abgelehnt/);
  }
  assert.equal(presentCheckoutFailureCause("Bitte wähle für folgende Variantenprodukte eine Stärke: Synthetic").summary,
    "Bitte wähle für folgende Variantenprodukte eine Stärke: Synthetic");
  assert.match(presentCheckoutFailureCause("CUSTOMER_DATA_CHANGE_RECONFIRMATION_REQUIRED").summary, /Kundendaten.*bestätigt/);
});

test("unknown or malformed transport errors use a non-committal cause and never claim a stock failure", () => {
  for (const error of ["", "API Error 500: {broken", "API Error 500: Internal Server Error", "HTTP 503", "TypeError: failed to fetch",
    JSON.stringify({ error: { json: { message: "INTERNAL_SERVER_ERROR" } } }), "<script>bad</script>",
    JSON.stringify([{ error: { message: businessMessage } }]), JSON.stringify({ data: { message: businessMessage } })]) {
    const cause = presentCheckoutFailureCause(error);
    assert.match(cause.summary, /nicht eindeutig ermittelt/);
    assert.equal(cause.detail, null);
    assert.doesNotMatch(cause.summary, /Bestandsprüfung abgelehnt/);
  }
});

test("paid and gift rows remain distinct; 196 EUR is a checkout amount, never proof of payment", () => {
  const result = buildCheckoutFailureAlert(fixture());
  assert.match(result.text, /4× Tirzepatide 10 mg · Reguläre Position \(kostenpflichtig laut Checkout\).*49,00 €/);
  assert.match(result.text, /2× Tirzepatide 10 mg · Gratisposition · 2f3 Gratis.*0,00 €/);
  assert.match(result.html, /<li>4× Tirzepatide 10 mg/);
  assert.match(result.html, /<li>2× Tirzepatide 10 mg · Gratisposition/);
  assert.match(result.text, /Checkout-Betrag \(kein Zahlungsnachweis\): 196,00 €/);
  assert.doesNotMatch(result.text, /bezahlt|Zahlung erhalten|revisionssicher/);
});

test("historical explicit Gratis label plus zero price is recognized, but zero price alone is not", () => {
  assert.match(presentCheckoutFailureItem({ name: "Synthetic", quantity: 2, price: 0, variant: "2f3 Gratis" }), /Gratisposition/);
  for (const item of [{ price: 0 }, { variant: "Gratis" }, { price: null, variant: "Gratis" },
    { price: "", variant: "Gratis" }, { price: 0, variant: "Gratis", isFreeGift: false }]) {
    assert.doesNotMatch(presentCheckoutFailureItem({ name: "Synthetic", quantity: 1, ...item }), /Gratisposition/);
  }
  assert.match(presentCheckoutFailureItem({ name: "Synthetic", quantity: 1, isFreeGift: true }), /Gratisposition/);
});

test("invalid quantities and missing positions are not silently invented", () => {
  assert.match(presentCheckoutFailureItem({}), /Menge nicht hinterlegt/);
  assert.match(presentCheckoutFailureItem({ quantity: 0 }), /Menge nicht hinterlegt/);
  assert.match(buildCheckoutFailureAlert({ ...fixture(), items: [] }).text, /Keine Artikelpositionen übermittelt/);
});

test("original error is isolated under IT details while archived snapshot remains byte-for-byte unchanged", () => {
  const payload = fixture();
  const before = JSON.stringify(payload);
  const result = buildCheckoutFailureAlert(payload);
  const main = result.text.split("IT-Details")[0];
  assert.doesNotMatch(main, /API Error 500|INTERNAL_SERVER_ERROR|order\.create/);
  assert.ok(result.text.endsWith(rawError));
  assert.equal(JSON.stringify(payload), before);
  assert.equal(JSON.parse(payload.inputJson).error, rawError);
  assert.equal(payload.errorMessage, rawError);
});

test("both mail formats explicitly exclude customer mail and any delivery, order or payment promise", () => {
  const result = buildCheckoutFailureAlert(fixture());
  for (const body of [result.text, result.html]) {
    assert.match(body, /Keine Kunden-E-Mail über diesen Fehlerpfad versandt/);
    assert.match(body, /ausschließlich einen Betreiberalarm/);
    assert.match(body, /Provider-Annahme ist kein Nachweis einer E-Mail-Zustellung/);
    assert.match(body, /weder einen erfolgreichen Bestellabschluss noch einen Zahlungseingang/);
    assert.match(body, /Nicht ungeprüft erneut anlegen/);
  }
});

test("all untrusted fields including raw diagnostic error are HTML escaped", () => {
  const result = buildCheckoutFailureAlert({ ...fixture(), orderId: 'FEHLER-<img src=x>',
    customer: { firstName: '<script>bad</script>', email: '" onmouseover="bad', street: '<svg onload=bad>' },
    items: [{ name: '<img src=x onerror=bad>', dosage: '<b>10</b>', quantity: 1, variant: '<iframe>' }],
    errorMessage: '<script>diagnostic</script>' });
  assert.doesNotMatch(result.html, /<(script|img|svg|iframe|b)>|<img |<svg /);
  assert.match(result.html, /&lt;script&gt;diagnostic&lt;\/script&gt;/);
  assert.match(result.html, /&quot; onmouseover=&quot;bad/);
});

test("notification status distinguishes provider acceptance, failure and unknown/in-progress, never delivery", () => {
  assert.deepEqual(checkoutFailureNotificationStatus("accepted"), {
    customerEmailStatus: "not_sent", operatorAlertStatus: "accepted_by_provider", operatorAlertDeliveryConfirmed: false,
  });
  assert.equal(checkoutFailureNotificationStatus("failed").operatorAlertStatus, "failed_or_unconfirmed");
  for (const state of ["already_sent_or_in_progress", "unknown"] as const) {
    assert.equal(checkoutFailureNotificationStatus(state).operatorAlertStatus, state);
    assert.equal(checkoutFailureNotificationStatus(state).customerEmailStatus, "not_sent");
    assert.equal(checkoutFailureNotificationStatus(state).operatorAlertDeliveryConfirmed, false);
  }
});

test("sender uses only operator recipient; HTTP rejection/network errors stay false, all calls mocked", async (t) => {
  const originalFetch = globalThis.fetch;
  const originalKey = ENV.resendApiKey;
  const originalOperator = ENV.operatorAlertEmail;
  t.after(() => { globalThis.fetch = originalFetch; ENV.resendApiKey = originalKey; ENV.operatorAlertEmail = originalOperator; });
  ENV.resendApiKey = "synthetic-test-key-not-a-credential";
  ENV.operatorAlertEmail = "operator@example.invalid";
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++;
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.to, ["operator@example.invalid"]);
    assert.ok(!body.to.includes(fixture().customer.email));
    assert.match(body.text, /Keine Kunden-E-Mail/);
    return new Response(JSON.stringify({ id: "synthetic-provider-id" }), { status: 200 });
  };
  assert.deepEqual(await sendCheckoutFailureAlert(fixture()), { sent: true, messageId: "synthetic-provider-id" });
  assert.equal(calls, 1);
  globalThis.fetch = async () => new Response("rejected", { status: 500 });
  assert.deepEqual(await sendCheckoutFailureAlert(fixture()), { sent: false, error: "Resend HTTP 500" });
  globalThis.fetch = async () => { throw new Error("synthetic network failure"); };
  assert.deepEqual(await sendCheckoutFailureAlert(fixture()), { sent: false, error: "synthetic network failure" });
  ENV.resendApiKey = "";
  globalThis.fetch = async () => { assert.fail("unconfigured provider must not be contacted"); };
  assert.deepEqual(await sendCheckoutFailureAlert(fixture()), { sent: false, error: "RESEND_API_KEY nicht konfiguriert" });
});
