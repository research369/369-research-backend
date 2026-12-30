import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { isBacWaterOrderName, presentBacWaterOrderItem } from "./bacWaterOrderPresentation.js";
import { presentCheckoutFailureItem } from "./checkoutFailurePresentation.js";
import { sendAdminOrderNotification } from "./emailService.js";

for (const quantity of [1, 5, 10]) {
  for (const field of ["variant", "dosage"] as const) {
    test(`BAC-Wasser ${quantity}×: ${field}-Angebot ist keine Bestellmenge`, () => {
      const item = Object.freeze({ id: 42, articleId: 123, name: "Bac Wasser 3ml", [field]: "10x 3ml – 25€", quantity, price: "4.00" });
      const before = JSON.stringify(item);
      const display = presentBacWaterOrderItem(item);
      assert.equal(display.name, "Bac Wasser 3ml");
      assert.equal(display.variant, null);
      assert.equal(display.dosage, null);
      assert.equal(display.quantity, quantity);
      assert.equal(display.price, "4.00");
      assert.equal(display.articleId, 123);
      assert.equal(display.id, 42);
      assert.equal(JSON.stringify(item), before);
      assert.deepEqual(presentBacWaterOrderItem(display), display);
      const text = presentCheckoutFailureItem(item);
      assert.match(text, new RegExp(`^${quantity}× Bac Wasser 3ml`));
      assert.doesNotMatch(text, /10x|25€/);
      assert.match(text, /4,00 €/);
    });
  }
}

test("enge BAC-Erkennung erhält Wassergrößen ohne andere Produktnamen zu verändern", () => {
  for (const name of ["Bac Wasser 3ml", "BAC-Wasser 10 ml", "BAC Water (3 ml)", "BAC Wasser", "BAC Wasser 3ml (GRATIS)"]) {
    assert.equal(isBacWaterOrderName(name), true, name);
  }
  for (const name of ["BPC-157", "3G", "BAC Wasser DIY Set", "Nasal DIY Set mit BAC Wasser", "BAC Wasser Zubehörpaket"]) {
    const item = { name, dosage: "10 mg", variant: "5 mg", quantity: 5, price: 25 };
    assert.equal(isBacWaterOrderName(name), false, name);
    assert.equal(presentBacWaterOrderItem(item), item);
  }
});

test("reine ml-Variante ergänzt eine fehlende Flaschengröße einmal", () => {
  for (const volume of ["3 ml", "10ml"]) {
    const display = presentBacWaterOrderItem({ name: "BAC Wasser", variant: volume, quantity: 1, price: 4 });
    assert.equal(display.name, `BAC Wasser (${volume})`);
    assert.deepEqual(presentBacWaterOrderItem(display), display);
  }
  assert.equal(presentBacWaterOrderItem({ name: "BAC Wasser", variant: "10x 3ml – 25€" }).name, "BAC Wasser");
  assert.equal(presentBacWaterOrderItem({ name: "BAC Wasser 10ml", variant: "3 ml" }).name, "BAC Wasser 10ml");
});

test("echte Gratispositionen behalten GRATIS, niemals ein Mengenangebot", () => {
  for (const item of [
    { name: "BAC Wasser 3ml (GRATIS)", variant: "10x 3ml – 25€", price: 0 },
    { name: "BAC Wasser 3ml", variant: "GRATIS", price: 0 },
    { name: "BAC Wasser 3ml", variant: "5x 3ml – GRATIS", price: 0 },
    { name: "BAC Wasser 3ml", variant: "10x 3ml – 25€", price: 0, isFreeGift: true },
  ]) {
    const display = presentBacWaterOrderItem({ ...item, quantity: 1 });
    assert.equal(display.name, "BAC Wasser 3ml (GRATIS)");
    assert.equal(display.quantity, 1);
    assert.equal(display.price, 0);
    assert.equal(display.variant, null);
  }
});

test("Admin-Bestellmail nutzt tatsächliche BAC-Wasser-Menge; jeder Transport ist abgefangen", async t => {
  const previousKey = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = "LOCAL-MOCK-ONLY";
  const payloads: Array<{ html: string }> = [];
  const fetchMock = mock.method(globalThis, "fetch", async (_url: unknown, options: RequestInit) => {
    payloads.push(JSON.parse(String(options.body)));
    return new Response(JSON.stringify({ id: "MOCK-NOT-SENT" }), { status: 200 });
  });
  t.after(() => { fetchMock.mock.restore(); if (previousKey === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = previousKey; });
  for (const quantity of [1, 5, 10]) {
    const data = { orderId: "SYNTHETIC-BAC", customer: { firstName: "Ada", lastName: "Test", email: "ada@example.test", phone: "000", street: "Test", houseNumber: "1", zip: "10115", city: "Berlin", country: "DE" }, items: [{ name: "Bac Wasser 3ml", variant: "10x 3ml – 25€", price: 4, quantity }], subtotal: 4 * quantity, shipping: 8, discount: 0, total: 4 * quantity + 8, paymentMethod: "wise" };
    const before = JSON.stringify(data);
    assert.equal(await sendAdminOrderNotification(data), true);
    const html = payloads.at(-1)!.html;
    assert.match(html, /Bac Wasser 3ml/);
    assert.match(html, new RegExp(`>${quantity}x</td>`));
    assert.doesNotMatch(html, /10x 3ml|25€/);
    assert.ok(html.includes(`${data.total.toFixed(2)} €`));
    assert.equal(JSON.stringify(data), before);
  }
});

test("ml-Fallback steht vor vorhandenem GRATIS/FREE und bleibt als Wassername erkennbar", () => {
  for (const suffix of ["GRATIS", "FREE"]) for (const volume of ["3ml", "10 ml"]) {
    const item = { name: `BAC Wasser (${suffix})`, variant: volume, quantity: 1, price: 0 };
    const display = presentBacWaterOrderItem(item);
    assert.equal(display.name, `BAC Wasser (${volume}) (${suffix})`);
    assert.equal(isBacWaterOrderName(display.name), true);
    assert.deepEqual(presentBacWaterOrderItem(display), display);
    const text = presentCheckoutFailureItem(item);
    assert.match(text, /Gratisposition/);
    assert.doesNotMatch(text, /Reguläre Position/);
  }
});
