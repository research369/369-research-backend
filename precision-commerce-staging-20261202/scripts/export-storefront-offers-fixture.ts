import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { offersFixture, syntheticExpectedOffers } from "../tests/storefrontOffers.fixture.js";
import { resolveStorefrontProductOffers } from "../server/storefrontProductOffers.js";
import { canonicalizeMainshopLines, assertMainshopStock, type MainshopLine } from "../server/mainshopCanonicalPricing.js";

const output = "/home/ubuntu/369-product-selection-20261202/evidence/backend-offers-fixture.json";
const rawArticles = offersFixture();
const offers = resolveStorefrontProductOffers("pt-141", rawArticles);
assert.deepEqual(offers, syntheticExpectedOffers);
const roundtrips = ["vial", "cartridge", "nasal-diy"].map(format => {
  const cartLine: MainshopLine = { name: "Synthetic PT141", shopProductId: "pt-141", dosage: "5 mg", quantity: 1, price: 0.01, type: "peptide", isPlugPlay: format === "cartridge", isNasalSpray: format === "nasal-diy", isNasalDiySet: format === "nasal-diy" };
  const canonical = canonicalizeMainshopLines([cartLine], rawArticles, [], [], undefined, true);
  const substitutionCount = assertMainshopStock(canonical.items, rawArticles, false, true).size;
  const offerFormat = offers!.variants[0].formats.find(f => f.format === format)!;
  assert.equal(canonical.items[0].price, offerFormat.price); assert.equal(substitutionCount, 0);
  return { fixedUrl: `/product/pt-141?articleId=5001&format=${format}`, expectedArticleId: 5001, cartLine, canonicalItems: canonical.items, directlyAvailable: offerFormat.directlyAvailable, substitutionCount };
});
const zeroBac = structuredClone(rawArticles); zeroBac[4].stock = 0;
const missingBac = structuredClone(rawArticles); missingBac.splice(4, 1);
const badHidden = structuredClone(rawArticles); (badHidden[0].variants as any[])[2].dosage = "5mg";
const hidden = structuredClone(rawArticles); (hidden[0].variants as any[])[1].hidden = true;
const noLink = structuredClone(rawArticles); delete (noLink[0].variants as any[])[0].inventoryArticleId;
const fixture = {
  fixtureKind: "synthetic-only-369-offers-roundtrip", version: 1,
  warning: "No production snapshot, credentials, real prices, addresses or customer data. example.test image URLs are non-resolving synthetic assets. Backend candidates only; not deployed; no feed/offers publication approval.",
  procedure: "article.shopProductOffers", input: { shopProductId: "pt-141" },
  rawArticles, expectedOffers: offers, roundtrips,
  cases: [
    { name: "Stock0 fixed identity remains locked, no substitution", input: { shopProductId: "pt-141" }, fixedUrl: "/product/pt-141?articleId=5002&format=nasal-diy", expectedSelection: offers!.variants[1], expectedCanBuy: false },
    { name: "BAC10 stock0 disables DIY only", rawArticles: zeroBac, expectedOffers: resolveStorefrontProductOffers("pt-141", zeroBac) },
    { name: "Missing BAC10 is unresolved contract", rawArticles: missingBac, expectedOffers: resolveStorefrontProductOffers("pt-141", missingBac) },
    { name: "Duplicate dosage in inactive original config fails before filtering", rawArticles: badHidden, expectedOffers: resolveStorefrontProductOffers("pt-141", badHidden) },
    { name: "Configured hidden 10mg absent from public list", rawArticles: hidden, expectedOffers: resolveStorefrontProductOffers("pt-141", hidden) },
    { name: "Missing legacy inventory ID is not backfilled", rawArticles: noLink, expectedOffers: resolveStorefrontProductOffers("pt-141", noLink) },
  ],
};
writeFileSync(output, JSON.stringify(fixture, null, 2) + "\n", { flag: "wx" });
console.log(`Wrote synthetic fixture ${output}: ${rawArticles.length} raw rows, ${offers!.variants.length} public variants, ${roundtrips.length} canonical roundtrips, ${fixture.cases.length} edge cases.`);
