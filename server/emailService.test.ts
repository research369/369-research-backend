import assert from "node:assert/strict";
import test from "node:test";
import {
  buildEnglishOrderConfirmationHtml,
  buildOrderConfirmationHtml,
  getOrderConfirmationPresentation,
} from "./emailService.js";

const baseOrder = {
  orderId: "369-10607",
  customer: {
    firstName: "Ada",
    lastName: "Test",
    email: "ada@example.test",
    phone: "000000000",
    street: "Musterstraße",
    houseNumber: "12",
    zip: "10115",
    city: "Berlin",
    country: "DE",
  },
  items: [{ name: "BPC-157", variant: "5 mg", price: 28, quantity: 1 }],
  subtotal: 28,
  discount: 0,
  shipping: 8,
  total: 36,
  paymentMethod: "wise",
};

test("Peps4pets-Bestellmail nutzt P4P-Referenz mit vorläufigem Coreversand-Absenderprofil", async () => {
  const presentation = await getOrderConfirmationPresentation({
    ...baseOrder,
    storeKey: "peps4pets",
    externalOrderReference: "P4P-1101",
  });

  assert.ok(presentation);
  assert.equal(presentation.subject, "Bestellbestätigung P4P-1101 – Peps4pets");
  assert.equal(presentation.profile?.from, "369 Research <noreply@coreversand.de>");
  assert.equal(presentation.profile?.senderEmail, "noreply@coreversand.de");
  assert.equal(presentation.profile?.replyTo, "support@369research.eu");
  assert.match(presentation.html, /P4P-1101/);
  assert.match(presentation.html, /SEPA- oder Echtzeitüberweisung \(Wise\)/);
  assert.doesNotMatch(presentation.html, /369-10607/);
});

test("bestehende 369-Bestellmail bleibt auf kanonischer Referenz und ohne P4P-Profil", async () => {
  const presentation = await getOrderConfirmationPresentation(baseOrder);

  assert.ok(presentation);
  assert.equal(presentation.subject, "Bestellbestätigung 369-10607 – 369 Research");
  assert.equal(presentation.profile, undefined);
  assert.match(presentation.html, /369-10607/);
});

test("Bestellmail nennt bei vorhandenen Zahlungsdaten ausschließlich das Wise-Konto", () => {
  const bankDetailsHtml = "<tr><td>Wise</td><td>Bankdaten</td></tr>";
  const german = buildOrderConfirmationHtml(baseOrder, bankDetailsHtml);
  const english = buildEnglishOrderConfirmationHtml({ ...baseOrder, communicationLanguage: "en" }, bankDetailsHtml);

  assert.match(german, /auf <strong>unser Wise-Konto<\/strong> überweisen/);
  assert.match(german, /auf unser Wise-Konto mit dem Verwendungszweck/);
  assert.doesNotMatch(german, /eines der oben genannten Konten/);
  assert.doesNotMatch(german, /eine der folgenden Bankverbindungen/);
  assert.match(english, /to <strong>our Wise bank account<\/strong>/);
  assert.match(english, /to our Wise bank account using/);
  assert.doesNotMatch(english, /one of the bank accounts above/);
  assert.doesNotMatch(english, /one of the following bank accounts/);
});

test("Bestellmail erklärt Überweisung als zuverlässigen Fallback für die optionale Kartenzahlung", async () => {
  const presentation = await getOrderConfirmationPresentation({
    ...baseOrder,
    paymentMethod: "creditCard",
  });

  assert.ok(presentation);
  // Baseline 30f94fc already removed the obsolete card apology; current policy is Wise.
  assert.match(presentation.html, /SEPA- oder Echtzeitüberweisung \(Wise\)/);
  assert.match(presentation.html, /Bitte überweise den Betrag eigenständig/);
  assert.doesNotMatch(presentation.html, /Bunq|Es tut uns leid/);
});

test("englische Kommunikation erzeugt eine vollständige englische Bestellbestätigung", async () => {
  const presentation = await getOrderConfirmationPresentation({
    ...baseOrder,
    communicationLanguage: "en",
    paymentMethod: "creditCard",
  });

  assert.ok(presentation);
  assert.equal(presentation.subject, "Order confirmation 369-10607 – 369 Research");
  assert.match(presentation.html, /<html lang="en">/);
  assert.match(presentation.html, /Important payment notice/);
  assert.match(presentation.html, /Payment information/);
  assert.match(presentation.html, /SEPA or instant bank transfer \(Wise\)/);
  assert.match(presentation.html, /Please transfer the amount independently/);
  assert.doesNotMatch(presentation.html, /Bunq|card payments cannot always/);
  assert.doesNotMatch(presentation.html, /Bestellbestätigung/);
});

test("eine P4P-Bestellmail ohne externe Referenz wird nicht vorbereitet", async () => {
  assert.equal(await getOrderConfirmationPresentation({ ...baseOrder, storeKey: "peps4pets" }), null);
});

for (const quantity of [1, 5, 10]) {
  test(`Bestellbestätigung zeigt ${quantity} echte BAC-Wasser-Flaschen statt Staffelangebot`, async () => {
    const order = { ...baseOrder, items: [{ name: "Bac Wasser 3ml", dosage: "5x 3ml – 15€", variant: "10x 3ml – 25€", price: 4, quantity }], subtotal: 4 * quantity, total: 4 * quantity + 8 };
    const before = JSON.stringify(order);
    for (const options of [{}, { communicationLanguage: "en" }, { storeKey: "peps4pets", externalOrderReference: "P4P-1101" }] as const) {
      const presentation = await getOrderConfirmationPresentation({ ...order, ...options });
      assert.ok(presentation);
      assert.match(presentation.html, /Bac Wasser 3ml/);
      assert.doesNotMatch(presentation.html, /10x 3ml|5x 3ml|25€|15€/);
      assert.match(presentation.html, new RegExp(`>${quantity}(?:×)?</td>`));
      assert.ok(presentation.html.includes(`${(4 * quantity).toFixed(2)} €`));
      assert.ok(presentation.html.includes(`${order.total.toFixed(2)} €`));
      assert.match(presentation.plainText, /Bac Wasser 3ml/);
      assert.doesNotMatch(presentation.plainText, /10x 3ml|5x 3ml|25€|15€/);
    }
    assert.equal(JSON.stringify(order), before);
  });
}

test("Bestellmail behält Peptidstärken und echte 10ml/GRATIS-Positionen", () => {
  const order = { ...baseOrder, items: [...baseOrder.items, { name: "BAC Wasser 10ml (GRATIS)", variant: "10x 3ml – 25€", price: 0, quantity: 1 }] };
  for (const html of [buildOrderConfirmationHtml(order, ""), buildEnglishOrderConfirmationHtml(order, "")]) {
    assert.match(html, /5 mg/);
    assert.match(html, /BAC Wasser 10ml \(GRATIS\)/);
    assert.doesNotMatch(html, /10x 3ml|25€/);
  }
});

test('campaign shipment start is prominent in DE/EN order confirmations without changing legacy/P4P orders',async()=>{
 for(const communicationLanguage of ['de','en'] as const){const p=await getOrderConfirmationPresentation({...baseOrder,communicationLanguage,dispatchNotice:'Versand erst ab 07.01.2027.'});assert(p);assert.match(p.html,/Versand erst ab 07\.01\.2027\./);assert.match(p.plainText,/Versand erst ab 07\.01\.2027\./);}
 const legacy=await getOrderConfirmationPresentation(baseOrder);assert(legacy);assert.doesNotMatch(legacy.html,/Versand erst ab/);
 const other=await getOrderConfirmationPresentation({...baseOrder,storeKey:'peps4pets',externalOrderReference:'P4P-TEST',dispatchNotice:'Versand erst ab 07.01.2027.'});assert(other);assert.doesNotMatch(other.html,/Versand erst ab/);
});
