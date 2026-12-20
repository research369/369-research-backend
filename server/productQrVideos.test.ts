import assert from "node:assert/strict";
import test from "node:test";
import { defaultProductQrVideos, isCosmeticQrArticle, PEPTIDE_MIXING_GUIDE, withDefaultProductQrVideos } from "./productQrVideos.js";

test("the confirmed common video is available for every non-cosmetic product form", () => {
  for (const article of [
    { name: "Testvial", category: "Vials" },
    { name: "Testprodukt · P&P", category: "Plug & Play" },
    { name: "Testtabletten", category: "Kapseln / Tabletten" },
    { name: "Testzubehör", category: "Zubehör" },
    { name: "Testvial", categories: ["Vials", "Cosmetic Peptides"] },
  ]) assert.deepEqual(defaultProductQrVideos(article), [PEPTIDE_MIXING_GUIDE]);
});

test("cosmetic categories, metadata and legacy cosmetic goodies get no common video", () => {
  for (const article of [
    { category: "369 BeautyLine" },
    { category: "Kosmetik" },
    { categories: ["Zubehör", "369 BeautyLine"] },
    { beautyData: { how: "Kosmetiktext" } },
    { name: "Retinal Matrixyl Shot", category: "Goodies" },
    { name: "Blue Wonder – GHK-Cu & SNAP 8 Serum" },
    { name: "Collagen Lifting Mask" },
  ]) {
    assert.equal(isCosmeticQrArticle(article), true);
    assert.deepEqual(defaultProductQrVideos(article), []);
  }
});

test("the common video is not duplicated across watch, shorts, short URL and embed forms", () => {
  for (const url of [
    "https://www.youtube.com/watch?v=O3nMb5LuSVQ",
    "https://www.youtube.com/shorts/O3nMb5LuSVQ",
    "https://youtu.be/O3nMb5LuSVQ",
    "https://www.youtube-nocookie.com/embed/O3nMb5LuSVQ",
  ]) assert.deepEqual(withDefaultProductQrVideos({}, [{ title: "Existing title", url }]), [PEPTIDE_MIXING_GUIDE]);
});

test("adding the default does not mutate or discard unrelated saved videos", () => {
  const saved = [{ title: "Vorhandenes Produktvideo", url: "https://www.youtube.com/watch?v=abcdefghijk" }];
  const snapshot = JSON.stringify(saved);
  assert.deepEqual(withDefaultProductQrVideos({}, saved), [PEPTIDE_MIXING_GUIDE, ...saved]);
  assert.deepEqual(withDefaultProductQrVideos({ category: "369 BeautyLine" }, saved), saved);
  assert.equal(JSON.stringify(saved), snapshot);
  assert.equal(isCosmeticQrArticle({ category: "Vials", beautyData: {} }), false);
});
