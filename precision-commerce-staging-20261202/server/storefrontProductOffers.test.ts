import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { offersFixture, syntheticExpectedOffers } from "../tests/storefrontOffers.fixture.js";
import { canonicalizeMainshopLines, assertMainshopStock } from "./mainshopCanonicalPricing.js";
import { getPublicShopVariants } from "./articleRouter.js";

const moduleExists = existsSync(new URL("./storefrontProductOffers.ts", import.meta.url));
const moduleUrl = new URL("./storefrontProductOffers.ts", import.meta.url).href;
const resolve: (family: string, rows: ReturnType<typeof offersFixture>) => any = moduleExists
  ? (await import(moduleUrl)).resolveStorefrontProductOffers
  : (_family, rows) => getPublicShopVariants(rows[0] as any, rows as any);
if (!moduleExists) console.log("RED BEFORE: new offers module absent; declarative assertions run against unchanged legacy public mapper, NOT an existing offers endpoint.");

const variants = (rows: ReturnType<typeof offersFixture>) => rows[0].variants as any[];
const checkNull = (change: (rows: ReturnType<typeof offersFixture>) => void) => {
  const rows = offersFixture(); change(rows); assert.equal(resolve("pt-141", rows), null);
};

test("exact allowlisted DTO: configured price, correct SKU sale, active hidden children and Stock0 retained", () => {
  const rows = offersFixture(), before = structuredClone(rows);
  assert.deepEqual(resolve("pt-141", rows), syntheticExpectedOffers);
  assert.deepEqual(rows, before);
});
test("JSON/family stock and parent sale are never variant authorities", () => {
  const rows = offersFixture(); rows[0].stock = 0; rows[0].salePrice = "0.01"; variants(rows)[0].stock = 0;
  const result = resolve("pt-141", rows); assert.equal(result.variants[0].stock, 4); assert.equal(result.variants[0].formats[0].price, 20);
});
test("configured price differences do not use inventory selling price or family sale", () => {
  const rows = offersFixture(); variants(rows)[0].price = 26.5;
  assert.deepEqual(resolve("pt-141", rows).variants[0].formats.map((f: any) => f.price), [26.5, 41.5, 33.5]);
});
test("sale is only for exact selected SKU", () => {
  const rows = offersFixture(); rows[1].salePrice = "17.25";
  assert.deepEqual(resolve("pt-141", rows).variants.map((v: any) => v.formats[0].price), [17.25, 32]);
});
for (const [label, change] of [
  ["two active visible masters", (r: any[]) => { r[2].shopVisible = 1; }],
  ["no active master", (r: any[]) => { r[0].isActive = 0; }],
  ["hidden master", (r: any[]) => { r[0].shopVisible = 0; }],
  ["missing inventoryArticleId", (r: any[]) => { delete r[0].variants[0].inventoryArticleId; }],
  ["missing SKU", (r: any[]) => { delete r[0].variants[0].sku; }],
  ["unresolved ID", (r: any[]) => { r[0].variants[0].inventoryArticleId = 99999; }],
  ["wrong family", (r: any[]) => { r[1].shopProductId = "semax"; }],
  ["wrong SKU for explicit ID", (r: any[]) => { r[0].variants[0].sku = r[2].sku; }],
  ["inactive inventory for public active variant", (r: any[]) => { r[1].isActive = 0; }],
  ["duplicate configured dosage before hidden filtering", (r: any[]) => { r[0].variants[2].dosage = "5mg"; r[0].variants[2].hidden = true; }],
  ["duplicate configured ID before hidden filtering", (r: any[]) => { r[0].variants[2].inventoryArticleId = r[1].id; }],
  ["duplicate configured SKU before inactive filtering", (r: any[]) => { r[0].variants[2].sku = r[1].sku; }],
  ["missing hidden variant reference", (r: any[]) => { r[0].variants[2].hidden = true; delete r[0].variants[2].inventoryArticleId; }],
  ["duplicate inventory ID", (r: any[]) => { r.push({ ...r[1], sku: "UNIQUE-5MG" }); }],
  ["duplicate inventory SKU including inactive", (r: any[]) => { r.push({ ...r[1], id: 5090, isActive: 0 }); }],
  ["dosage contradiction", (r: any[]) => { r[1].name = "Synthetic vial (6 mg)"; }],
  ["configured invalid price", (r: any[]) => { r[0].variants[0].price = "invalid"; }],
  ["malformed original variant entry", (r: any[]) => { r[0].variants.push(null); }],
  ["malformed variants object", (r: any[]) => { r[0].variants = {}; }],
  ["invalid stock", (r: any[]) => { r[1].stock = -1; }],
] as const) test(`fail closed null: ${label}`, () => checkNull(change));

test("hidden/inactive configured entries are verified then excluded, never sold", () => {
  for (const flags of [{ hidden: true }, { isActive: false }, { isActive: 0 }]) {
    const rows = offersFixture(); Object.assign(variants(rows)[1], flags);
    assert.deepEqual(resolve("pt-141", rows).variants.map((v: any) => v.articleId), [5001]);
  }
});
test("all hidden/inactive configured variants yield complete empty public list, no single fallback", () => {
  const rows = offersFixture(); for (const v of variants(rows)) v.hidden = true;
  assert.deepEqual(resolve("pt-141", rows).variants, []);
});
test("unsupported formats omitted by existing precisionFormat; no policy list expansion", () => {
  const rows = offersFixture(); for (const row of rows.filter(r => r.shopProductId === "pt-141")) row.shopProductId = "bpc-157";
  const result = resolve("bpc-157", rows);
  assert.deepEqual(result.variants.map((v: any) => v.formats.map((f: any) => f.format)), [["vial"], ["vial"]]);
});
test("prepared nasal cannot be reinterpreted as vial", () => checkNull(rows => { rows[1].name = "Synthetic prepared Nasenspray (5 mg)"; rows[1].category = "Nasensprays"; }));
for (const [label, change] of [
  ["missing", (r: any[]) => { r.splice(4, 1); }],
  ["BAC3 only", (r: any[]) => { r[4].name = "BAC (3 ml)"; r[4].sku = "BAC-3ML"; }],
  ["inactive", (r: any[]) => { r[4].isActive = 0; }],
  ["ambiguous including inactive duplicate", (r: any[]) => { r.push({ ...r[4], id: 5099, sku: "DUP-BAC-10ML", isActive: 0 }); }],
  ["wrong category", (r: any[]) => { r[4].category = "Peptide"; }],
] as const) test(`BAC10 reference ${label} is null, never substitutes BAC3`, () => checkNull(change));

test("BAC10 stock0 keeps DIY selection and price but directlyAvailable false", () => {
  const rows = offersFixture(); rows[4].stock = 0;
  const result = resolve("pt-141", rows), formats = result.variants[0].formats;
  assert.equal(formats[0].directlyAvailable, true); assert.equal(formats[1].directlyAvailable, true);
  assert.deepEqual(formats[2], { ...syntheticExpectedOffers.variants[0].formats[2], directlyAvailable: false });
});
test("exact one BAC10 canonical component; no substitute and inputs unchanged", () => {
  const rows = offersFixture(), before = structuredClone(rows);
  const canonical = canonicalizeMainshopLines([{ name: "Untrusted", shopProductId: "pt-141", dosage: "5 mg", quantity: 1, price: 0, type: "peptide", isNasalDiySet: true, isNasalSpray: true }], rows, [], [], undefined, true);
  assert.equal(canonical.items.length, 2); assert.equal(canonical.items[1].shopProductId, "SYNTHETIC-BAC-10ML");
  assert.equal(canonical.items[1].quantity, 1); assert.equal(canonical.items[1].price, 0);
  assert.equal(assertMainshopStock(canonical.items, rows, false, true).size, 0);
  assert.equal(resolve("pt-141", rows).variants[0].formats[2].price, canonical.items[0].price);
  assert.deepEqual(rows, before);
});
test("Stock0 cannot be called directly available despite sibling stock sufficient for Smart Sub", () => {
  const rows = offersFixture(); rows[1].stock = 100;
  const canonical = canonicalizeMainshopLines([{ name: "Synthetic", shopProductId: "pt-141", dosage: "10 mg", quantity: 1, price: 0, type: "peptide" }], rows, [], [], undefined, true);
  assert.equal(assertMainshopStock(canonical.items, rows, true, true).size, 1, "Control: unchanged Smart Sub really can fulfill this SKU");
  assert.throws(() => assertMainshopStock(canonical.items, rows, false, true), /STOCK_DEMAND_NOT_COVERED/);
  const result = resolve("pt-141", rows); assert.equal(result.variants[1].stock, 0);
  assert.ok(result.variants[1].formats.every((f: any) => f.directlyAvailable === false));
});
test("variant image takes precedence; no other dosage/family fallback and cartridge null", () => {
  const rows = offersFixture(); delete variants(rows)[0].imageUrl; delete rows[1].mockupImageUrl; delete rows[1].nasalSprayImageUrl;
  const formats = resolve("pt-141", rows).variants[0].formats;
  assert.deepEqual(formats.map((f: any) => f.image), [null, null, null]);
});
test("image supports explicit image, exact mockup/label only and rejects unsafe URLs", () => {
  const rows = offersFixture(); variants(rows)[0].imageUrl = "http://unsafe.example.test/x"; variants(rows)[0].image = "https://assets.example.test/explicit.webp";
  assert.equal(resolve("pt-141", rows).variants[0].formats[0].image, variants(rows)[0].image);
  delete variants(rows)[0].image; assert.equal(resolve("pt-141", rows).variants[0].formats[0].image, rows[1].mockupImageUrl);
});
test("genuine single visible inventory SKU works without invented relations", () => {
  const rows = offersFixture(); const single = { ...rows[1], shopVisible: 1, shopProductId: "bpc-157", variants: null };
  const result = resolve("bpc-157", [single]);
  assert.equal(result.masterArticleId, single.id); assert.equal(result.variants[0].articleId, single.id); assert.equal(result.variants[0].formats[0].price, 21);
  assert.equal(resolve("bpc-157", [single, { ...single, id: 5099, sku: "OTHER-10MG" }]), null);
});
test("unknown family returns null and no backfill", () => assert.equal(resolve("unknown", offersFixture()), null));
test("DTO allowlist prevents costs, notes or personal data disclosure", () => {
  const rows = offersFixture(); Object.assign(rows[1], { purchasePrice: "SECRET-COST", notes: "SECRET-NOTE", address: "SECRET-ADDRESS" });
  const output = resolve("pt-141", rows); assert.deepEqual(output, syntheticExpectedOffers);
  assert.ok(!JSON.stringify(output).includes("SECRET"));
});
