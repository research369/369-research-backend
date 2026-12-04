import assert from "node:assert/strict";
import test from "node:test";
import { renderInternalBarcodeLabelSvg } from "./internalBarcodeLabel.js";

test("renders an opaque Code 128 label at the agreed NIIMBOT 40 x 20 mm size", () => {
  const svg = renderInternalBarcodeLabelSvg("23AB10CD");
  assert.match(svg, /width="40mm" height="20mm" viewBox="0 0 40 20"/);
  assert.match(svg, /<svg x="1.5" y="1" width="37" height="15"/);
  assert.match(svg, /font-family="monospace"[^>]*>23AB10CD<\/text>/);
  assert.doesNotMatch(svg, /Peptid|Dosierung|SKU|q\.369research\.eu/i);
  assert.match(renderInternalBarcodeLabelSvg("10AB10CD"), />10AB10CD<\/text>/);
  assert.match(renderInternalBarcodeLabelSvg("55AB12.5CD"), />55AB12\.5CD<\/text>/);
});

test("rejects values that are not generated opaque barcode payloads", () => {
  assert.throws(() => renderInternalBarcodeLabelSvg("3690123456789ABCDEF"), /Ungültiger interner Barcodewert/);
  assert.throws(() => renderInternalBarcodeLabelSvg("23AB10MGCD"), /Ungültiger interner Barcodewert/);
});
