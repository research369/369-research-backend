import assert from "node:assert/strict";
import test from "node:test";
import { cardLabels, fieldsSchema, labCard, selectCard } from "./productQrCard.js";

test("the shared card and editor label is Protokoll without changing the stored key", () => {
  assert.equal(cardLabels.concentration, "Protokoll");
  assert.ok(Object.hasOwn(cardLabels, "concentration"));
  assert.equal(Object.hasOwn(cardLabels, "protocol"), false);
  assert.deepEqual(fieldsSchema.parse({ concentration: "Vorhandener Kartentext" }), {
    concentration: "Vorhandener Kartentext",
  });
});

test("public cards and editor previews use the new label with the unchanged text", () => {
  const fields = { concentration: "Vorhandener Kartentext & Zusatz" };
  for (const preview of [false, true]) {
    const html = labCard("Synthetischer Testartikel", "", "", fields, "/i/assets", preview);
    assert.match(html, /data-field="concentration"><b>Protokoll<\/b>/);
    assert.match(html, /Vorhandener Kartentext &amp; Zusatz/);
    assert.doesNotMatch(html, /<b>Konzentration<\/b>/);
  }
});

test("changing the label preserves all structured fields and does not add empty sections", () => {
  const stored = { vial: "Testvolumen", concentration: "Testwert", units: "Testskala", application: "Testnotiz", purpose: "Testzweck" };
  const before = JSON.stringify(stored);
  const selected = selectCard("Synthetischer Testartikel", "Vials", stored, "", "");
  assert.equal(JSON.stringify(stored), before);
  assert.deepEqual(selected.fields, stored);
  assert.ok(selected.available.includes("concentration"));
  const html = labCard("Leerer Testartikel", "", "", {}, "/i/assets");
  assert.doesNotMatch(html, /data-field="concentration"/);
});
