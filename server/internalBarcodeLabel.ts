import bwipjs from "bwip-js/node";

const BARCODE_VALUE_PATTERN = /^(?:23|36)[A-Z]{2}\d+(?:\.\d+)?[A-Z]{2}$/;

/** Vector artwork sized for one 40 x 20 mm NIIMBOT M2 label. */
export function renderInternalBarcodeLabelSvg(barcodeValue: string): string {
  if (!BARCODE_VALUE_PATTERN.test(barcodeValue)) {
    throw new Error("Ungültiger interner Barcodewert");
  }

  const barcode = bwipjs.toSVG({
    bcid: "code128",
    text: barcodeValue,
    scale: 3,
    height: 14,
    includetext: false,
  });
  const rootTag = barcode.match(/^<svg\b[^>]*>/);
  const viewBox = barcode.match(/\bviewBox="([^"]+)"/);
  if (!rootTag || !viewBox) throw new Error("Code-128-Grafik konnte nicht erstellt werden");

  const embeddedBarcode = barcode.replace(
    rootTag[0],
    `<svg x="1.5mm" y="1mm" width="37mm" height="15mm" viewBox="${viewBox[1]}" preserveAspectRatio="xMidYMid meet" xmlns="http://www.w3.org/2000/svg">`,
  );
  const barcodeContent = embeddedBarcode.replace(/^<svg\b[^>]*>/, "").replace(/<\/svg>\s*$/, "");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="40mm" height="20mm" viewBox="0 0 40 20">
  <rect x="0" y="0" width="40" height="20" fill="#fff"/>
  <svg x="1.5" y="1" width="37" height="15" viewBox="${viewBox[1]}" preserveAspectRatio="xMidYMid meet">${barcodeContent}</svg>
  <text x="20" y="19" text-anchor="middle" font-family="monospace" font-size="2.2" fill="#000">${barcodeValue}</text>
</svg>`;
}
