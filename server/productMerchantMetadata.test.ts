import assert from "node:assert/strict";
import test from "node:test";
import { validateProductData } from "./productValidation.js";

// Pure synthetic fixtures; no DB, env, router, or network dependencies.
const article = {
  id: 296, shopProductId: "synthetic-cosmetic", name: "Synthetic cosmetic", sku: "SYNTHETIC-296",
  sellingPrice: "150.00", salePrice: null, stock: 0, shopVisible: 0,
  mockupImageUrl: "https://example.invalid/product.png", category: "369 BeautyLine", categories: [],
  description: "Cosmetic research material", shortDescription: "Synthetic description", variants: [],
};
const seo = { slug: "synthetic-cosmetic", seoTitle: "Synthetic cosmetic", seoDescription: "Synthetic metadata" };
const merchant = {
  merchantTitle: "Stored merchant title", merchantDescription: "Stored merchant description",
  availability: "out_of_stock", productType: "Cosmetics", googleProductCategory: "491",
};
const titleWarning = "Merchant Title fehlt (DE)", descriptionWarning = "Merchant Description fehlt (DE)";

for (const translation of [undefined, null, {}, { lang: "de" }, { merchantTitle: "", merchantDescription: "" }]) {
  test(`validateProductData: stored merchant metadata is used for missing DE values ${JSON.stringify(translation)}`, () => {
    const before = structuredClone({ article, seo, merchant, translation });
    const result = validateProductData(article, seo, merchant, translation);
    assert.equal(result.merchantTitle, merchant.merchantTitle);
    assert.equal(result.merchantDescription, merchant.merchantDescription);
    assert.deepEqual(result.issues, []); assert.deepEqual(result.warnings, []); assert.equal(result.score, 100);
    assert.deepEqual(result, validateProductData(article, seo, merchant, { ...merchant }));
    assert.deepEqual({ article, seo, merchant, translation }, before);
  });
}
test("validateProductData: nonempty DE translation takes precedence over stored merchant values", () => {
  const translation = { merchantTitle: "Translated title", merchantDescription: "Translated description" };
  const result = validateProductData(article, seo, merchant, translation);
  assert.equal(result.merchantTitle, translation.merchantTitle);
  assert.equal(result.merchantDescription, translation.merchantDescription);
  assert.deepEqual(result.warnings, []);
});
for (const field of ["merchantTitle", "merchantDescription"] as const) {
  test(`validateProductData: ${field} is resolved independently when the other translation field is present`, () => {
    const other = field === "merchantTitle" ? "merchantDescription" : "merchantTitle";
    for (const missing of [undefined, null, ""]) {
      const translation = { [field]: missing, [other]: "Translated value" };
      const result = validateProductData(article, seo, merchant, translation);
      assert.equal(result[field], merchant[field]); assert.equal(result[other], "Translated value");
      assert.deepEqual(result.warnings, []);
    }
  });
}
for (const absent of [undefined, null, ""]) {
  test(`validateProductData: both missing sources retain the same DE warnings (${String(absent)})`, () => {
    const result = validateProductData(article, seo, { ...merchant, merchantTitle: absent, merchantDescription: absent },
      { merchantTitle: absent, merchantDescription: absent });
    assert.equal(result.merchantTitle, null); assert.equal(result.merchantDescription, null);
    assert.deepEqual(result.warnings, [titleWarning, descriptionWarning]);
    assert.deepEqual(result.issues, []); assert.equal(result.score, 94);
  });
}
test("validateProductData: missing merchant row still warns even if the translation has text", () => {
  const result = validateProductData(article, seo, undefined, merchant);
  assert.equal(result.merchantTitle, merchant.merchantTitle); assert.equal(result.merchantDescription, merchant.merchantDescription);
  assert.deepEqual(result.warnings, ["Merchant-Eintrag fehlt", "Verfügbarkeit nicht gesetzt (Standard: in_stock)",
    "Product Type fehlt (Google Shopping)", "Google Product Category fehlt"]);
  const noSources = validateProductData(article, seo, undefined, undefined);
  assert.deepEqual(noSources.warnings, ["Merchant-Eintrag fehlt", titleWarning, descriptionWarning,
    "Verfügbarkeit nicht gesetzt (Standard: in_stock)", "Product Type fehlt (Google Shopping)", "Google Product Category fehlt"]);
});
test("validateProductData: only the individually missing merchant field warns", () => {
  const noTitle = validateProductData(article, seo, { ...merchant, merchantTitle: null }, undefined);
  assert.equal(noTitle.merchantTitle, null); assert.equal(noTitle.merchantDescription, merchant.merchantDescription);
  assert.deepEqual(noTitle.warnings, [titleWarning]);
  const noDescription = validateProductData(article, seo, { ...merchant, merchantDescription: null }, undefined);
  assert.equal(noDescription.merchantTitle, merchant.merchantTitle); assert.equal(noDescription.merchantDescription, null);
  assert.deepEqual(noDescription.warnings, [descriptionWarning]);
});
test("validateProductData: mandatory article/SEO checks and invalid sale price remain unchanged", () => {
  const incomplete = { ...article, name: "", sku: "", shopProductId: "", sellingPrice: "0", stock: -1, mockupImageUrl: "" };
  const result = validateProductData(incomplete, undefined, merchant, undefined);
  assert.equal(result.isValid, false);
  assert.deepEqual(result.issues, ["Produktname fehlt", "SKU fehlt", "shopProductId fehlt", "Verkaufspreis fehlt oder 0",
    "Bestand darf nicht negativ sein", "Hauptbild fehlt (mockupImageUrl)", "SEO-Eintrag fehlt (kein Slug vorhanden)",
    "SEO Title fehlt (max. 60 Zeichen)", "Meta Description fehlt (max. 155 Zeichen)"]);
  assert.deepEqual(result.warnings, []);
  const missingSeo = validateProductData(article, { slug: "" }, merchant, undefined);
  assert.deepEqual(missingSeo.issues, ["Slug fehlt", "SEO Title fehlt (max. 60 Zeichen)", "Meta Description fehlt (max. 155 Zeichen)"]);
  for (const stock of [null, undefined, -1]) assert.ok(validateProductData({ ...article, stock }, seo, merchant, undefined)
    .issues.includes("Bestand darf nicht negativ sein"));
  for (const salePrice of ["150.00", "151.00"]) assert.ok(validateProductData({ ...article, salePrice }, seo, merchant, undefined)
    .issues.includes(`Sale Price (${Number(salePrice)} €) muss kleiner als Verkaufspreis (150 €) sein`));
});
test("validateProductData: SEO, taxonomy, compliance, research and optional guards retain exact warnings", () => {
  const guarded = { ...article, category: "", shortDescription: "", description: "Dosierung Einnahme nehmen sie täglich einnehmen heilt behandelt Therapie Heilmittel" };
  const longSeo = { ...seo, seoTitle: "x".repeat(61), seoDescription: "x".repeat(156), canonical: "https://example.invalid" };
  const missingFeed = { ...merchant, availability: null, productType: null, googleProductCategory: null };
  const result = validateProductData(guarded, longSeo, missingFeed, undefined);
  assert.deepEqual(result, validateProductData(guarded, longSeo, missingFeed, merchant));
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.warnings, [
    "SEO Title zu lang: 61 Zeichen (max. 60)", "Meta Description zu lang: 156 Zeichen (max. 155)",
    "Canonical URL sollte mit https://www.369research.eu beginnen",
    "Verfügbarkeit nicht gesetzt (Standard: in_stock)", "Product Type fehlt (Google Shopping)", "Google Product Category fehlt",
    "Keine Kategorie gesetzt",
    ...["dosierung", "einnahme", "nehmen sie", "täglich einnehmen", "heilt", "behandelt", "therapie", "heilmittel"]
      .map(phrase => `Möglicher Human-Use Hinweis: "${phrase}" – bitte prüfen`),
    "Research Use Only Hinweis fehlt im Produkttext", "CAS-Nummer fehlt (empfohlen für Peptide)",
    "Kurzbeschreibung fehlt", "Reinheitsangabe fehlt",
  ]);
});
