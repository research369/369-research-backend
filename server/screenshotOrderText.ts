import {
  screenshotExtractionInputSchema, screenshotExtractionResultSchema, ScreenshotExtractionError,
  type ScreenshotExtractionInput, type ScreenshotExtractionResult,
} from './screenshotOrderExtraction.js';

type Customer = ScreenshotExtractionResult['customer'];
type Item = ScreenshotExtractionResult['items'][number];
type Discount = ScreenshotExtractionResult['discount'];
const REVIEW = 'Textvorschläge: Kontakt, Adresse, Artikel, Stärke, Menge und Rabatt vor Übernahme manuell prüfen.';
const UNKNOWN_DISCOUNT: Discount = { mode: 'unknown', code: null, value: null };
const clean = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim();
const itemEvidence = (text: string) => /\d\s*(?:[x×]|mg\b|mcg\b|ml\b|iu\b|µg\b|μg\b)|\b(?:vials?|fläschchen|nasenspray|plug[ -]?play)\b/i.test(text);
const quantityOnly = /^(?:menge\s*:\s*)?(\d{1,10})\s*(?:[x×]|vials?|fläschchen|stück|st\.?|stk\.?|pcs?)\s*$/i;
const price = /(?:\b(?:einzelpreis|gesamtpreis|gesamt|summe|preis|total|price)\s*[:=]?\s*)?(?:€\s*\d{1,10}(?:[.,]\d{1,2})?|\d{1,10}(?:[.,]\d{1,2})?\s*(?:€|eur\b|euro\b))/gi;
const metadata = /^(?:versand(?:kosten)?|shipping|lieferung|zahlung|zahlungsart|bezahlt|rechnung|iban|bic|paypal|bank|konto|kundennummer|kunden[ -]?id|customer[ -]?id|bestellnummer|order[ -]?id|sku|artikel[ -]?id|preis|einzelpreis|gesamtpreis|gesamt|summe|total|price|notiz(?:en)?|hinweis(?:e)?|kommentar|rabatt|discount|gutschein|rabattcode|gutscheincode|code)\b/i;
const contactLabel = /^(?:name|vorname|nachname|kunde|kontakt|empfänger|empfaenger|telefon|tel\.?|mobil|handy|whatsapp|phone|e-mail|email|firma|unternehmen|land|country|hausnummer|plz|postleitzahl|stadt|ort|postnummer|dhl postnummer|straße|strasse|street|lieferadresse|lieferanschrift|anschrift|adresse)\b/i;
const discountLabel = /^(?:rabatt(?:code)?|discount|gutschein(?:code)?|code|kein(?:en)?\s+rabatt|ohne\s+rabatt)\b/i;
const withoutPrices = (text: string) => text.replace(price, ' ').replace(/(?:\s+[-–—@]\s*|(?:^|\s)(?:für|zu|je|à)\s*)$/i, '').trim();

/** Split list commas, but not decimal commas. Quantity-only fragments belong only
 * to the immediately preceding product, never to earlier/later products. */
function splitProducts(line: string): string[] {
  const commaParts: string[] = [];
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== ',') continue;
    if (/\d/.test(line[i - 1] ?? '') && /\d/.test(line[i + 1] ?? '')) continue;
    commaParts.push(line.slice(start, i)); start = i + 1;
  }
  commaParts.push(line.slice(start));
  return commaParts.flatMap(part => {
    // A conjunction inside an arbitrary product name is not a separator unless
    // BOTH sides have explicit item evidence. Do not break Plug & Play names.
    const pieces = part.split(/\s+(?:und|\+)\s+|\s*\+(?=\s*\d+\s*[x×])/i);
    return pieces.length > 1 && pieces.every(itemEvidence) ? pieces : [part];
  });
}

function product(raw: string, warn: (message: string) => void): Item | null {
  let text = raw.replace(/^\s*[-•*]\s*/, '').replace(/^(?:artikel|produkt|bestellung)\s*:\s*/i, '').trim();
  if (!text || metadata.test(text) || contactLabel.test(text) || /[:=@]|https?:\/\//i.test(text)) return null;
  // Strip price expressions rather than copying them into names or notes.
  text = withoutPrices(text);
  if (!text || !/\p{L}/u.test(text)) return null;
  const quantities: number[] = [];
  const addQuantity = (_all: string, number: string) => { quantities.push(Number(number)); return ' '; };
  text = text.replace(/^(\d{1,10})\s*[x×]\s*/i, addQuantity)
    .replace(/\s+(\d{1,10})\s*[x×]\s*$/i, addQuantity)
    .replace(/\s+[x×]\s*(\d{1,10})\s*$/i, addQuantity)
    .replace(/\b(\d{1,10})\s*(?:vials?|fläschchen|stück|stk\.?|st\.?|pcs?)\b\.?/gi, addQuantity);
  let quantity: number | null = null;
  if (quantities.length && quantities.every(n => n === quantities[0]) && quantities[0] >= 1 && quantities[0] <= 1_000) quantity = quantities[0];
  else if (quantities.length) warn('Eine Mengenangabe ist widersprüchlich oder außerhalb 1–1000; Menge offen gelassen.');

  const forms: Item['form'][] = [];
  if (/(?:^|[^a-zäöü])(?:vials?|fläschchen)\b/i.test(raw)) forms.push('vial');
  if (/\bplug\s*(?:[&+\-]|and|und)?\s*play\b/i.test(text)) forms.push('plug_play');
  if (/\b(?:nasal|nasenspray)\b/i.test(text)) forms.push('nasal');
  if (/\b(?:kapseln?|tabletten?|creme|serum|patronen?|cartridges?)\b/i.test(text)) forms.push('other');
  const form: Item['form'] = forms.length === 1 ? forms[0] : 'unknown';
  if (forms.length > 1) warn('Mehrere Darreichungsformen genannt; Form offen gelassen.');
  // Keep the original aliases; the existing catalog ranker owns canonical alias
  // resolution. Protect intrinsic product digits, using its known identities,
  // before separating an explicitly unit-labelled, attached dosage.
  text = text.replace(/\b(bpc[\s-]*157|tb[\s-]*500|cjc[\s-]*1295|slu[\s-]*pp[\s-]*332|5[\s-]*amino[\s-]*1[\s-]*mq|ss[\s-]*31|ll[\s-]*37|b7[\s-]*33|cbl[\s-]*514|nexus[\s-]*4)(?=\d)/gi, '$1 ');
  const doses: string[] = [];
  const withoutDose = text.replace(/(\d{1,10}(?:[.,]\d{1,6})?)\s*(mcg|mg|µg|μg|ug|iu|ml)\b/gi,
    (_match, number: string, unit: string) => { doses.push(`${Number(number.replace(',', '.'))} ${unit.toLowerCase().replace(/µg|μg|ug/, 'mcg')}`); return ' '; });
  let dosage: string | null = null;
  if (doses.length === 1) { dosage = doses[0]; text = withoutDose; }
  else if (doses.length > 1) warn('Mehrere Stärken in einer Position; Stärke offen gelassen.');
  text = text.replace(/\b(?:vials?|fläschchen|nasal|nasenspray)\b|\bplug\s*(?:[&+\-]|and|und)?\s*play\b/gi, ' ')
    .replace(/[()[\]]/g, ' ').replace(/\s+/g, ' ').replace(/^[,\s-]+|[,\s-]+$/g, '');
  if (!text || !/\p{L}/u.test(text) || /^(?:bitte|danke|hallo|hi|bestellung|artikel|produkte|lieferadresse|kontakt|name|telefon|email|rabatt|versand)$/i.test(text)) return null;
  if (text.length > 200) { warn('Eine zu lange Artikelbezeichnung wurde nicht übernommen.'); return null; }
  return { name: text, dosage, form, quantity };
}

/** Local suggestions only. No catalog/database, external provider, logs, cache or
 * persistence. actorId is supplied by the existing authenticated admin router. */
export function extractScreenshotOrderText(input: ScreenshotExtractionInput, actorId: number): ScreenshotExtractionResult {
  if (!Number.isSafeInteger(actorId) || actorId <= 0) throw new ScreenshotExtractionError('INVALID_ACTOR');
  const parsed = screenshotExtractionInputSchema.safeParse(input);
  if (!parsed.success || parsed.data.images?.length || !parsed.data.text?.trim()) throw new ScreenshotExtractionError('INVALID_INPUT');
  const customer: Customer = { firstName: null, lastName: null, email: null, phone: null, street: null,
    houseNumber: null, zip: null, city: null, country: null, company: null, deliveryType: null, dhlPostNumber: null };
  const warnings = new Set<string>();
  const warn = (message: string) => { if (warnings.size < 18) warnings.add(message); };
  const conflicted = new Set<keyof Customer>();
  function set(field: keyof Customer, raw: string) {
    const value = clean(raw);
    const max = ({ email: 320, phone: 40, houseNumber: 40, zip: 20, country: 80, deliveryType: 40, dhlPostNumber: 40 } as Partial<Record<keyof Customer, number>>)[field] ?? 200;
    if (!value || value.length > max ||
      (field === 'email' && !/^[^\s@]{1,64}@[^\s@]{1,253}\.[a-z]{2,63}$/i.test(value)) ||
      (field === 'phone' && (!/^[+\d][\d ()/\-]{5,39}$/.test(value) || value.replace(/\D/g, '').length < 7))) {
      warn('Eine Kontakt- oder Adressangabe ist ungültig oder zu lang.'); return;
    }
    if (conflicted.has(field)) return;
    if (customer[field] !== null && customer[field] !== value) {
      customer[field] = null; conflicted.add(field); warn('Widersprüchliche Kontakt- oder Adressangaben; betroffene Felder offen gelassen.');
    } else customer[field] = value;
  }
  function name(value: string) {
    const parts = value.trim().split(/\s+/);
    if (!parts.length || !parts.every(p => /^[\p{L}][\p{L}'’.\-]*$/u.test(p))) { warn('Name nicht eindeutig erkannt.'); return; }
    set('firstName', parts[0]); if (parts.length > 1) set('lastName', parts.slice(1).join(' '));
  }
  function street(value: string) {
    const match = /^([\p{L}][\p{L}\d .’'\-]{1,180}?)\s+(\d{1,6}\s?[a-z]?(?:[-/]\d{1,6})?)$/iu.exec(value.trim());
    if (match) { set('street', match[1]); set('houseNumber', match[2]); }
    else warn('Straße und Hausnummer nicht eindeutig erkannt; bitte getrennt angeben.');
  }
  function location(value: string): boolean {
    const match = /^(\d{4,6})\s+([\p{L}][\p{L} .’'\-]{0,199})$/u.exec(value.trim());
    if (!match) return false;
    set('zip', match[1]); set('city', match[2]); return true;
  }
  const discounts: Discount[] = [];
  function discount(value: string) {
    if (/^(?:kein(?:en)?\s+rabatt|ohne\s+rabatt|rabatt\s*:\s*(?:kein(?:er)?|nein|none|0))\s*$/i.test(value)) {
      discounts.push({ mode: 'none', code: null, value: null }); return;
    }
    const code = /^(?:rabattcode|gutscheincode|code|(?:rabatt|gutschein)\s+code)(?:\s*[:=]\s*|\s+)([a-z0-9][a-z0-9_-]{0,99})\s*$/i.exec(value);
    if (code && !/^(?:kein|nein|none|0)$/i.test(code[1])) { discounts.push({ mode: 'code', code: code[1], value: null }); return; }
    const numeric = value.replace(/^(?:rabatt|discount|gutschein)\b\s*[:=]?\s*/i, '').trim();
    const m = /^(\d{1,10}(?:[.,]\d{1,6})?)\s*(%|€|eur|euro)(?:\s+rabatt)?\s*$/i.exec(numeric);
    if (m) {
      const number = Number(m[1].replace(',', '.'));
      if (number <= (m[2] === '%' ? 100 : 1_000_000)) { discounts.push({ mode: m[2] === '%' ? 'percent' : 'amount', code: null, value: number }); return; }
    }
    discounts.push({ ...UNKNOWN_DISCOUNT });
  }

  const items: Item[] = [];
  let addressBlock = false;
  let addressNameAllowed = false;
  let freeShipping = false;
  // Boundaries are validated BEFORE scanning; semicolons may delimit fields too.
  const lines = clean(parsed.data.text).replace(/\r\n?/g, '\n')
    .replace(/[,.]\s+(?=(?:kunde|name|vorname|nachname|kontakt|telefon|tel|mobil|handy|whatsapp|e-mail|email|lieferadresse|adresse|rabatt|rabattcode|code|versand)\s*:)/gi, '\n')
    .split(/[\n;]/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line) { addressBlock = false; addressNameAllowed = false; continue; }
    if (/^(?:lieferadresse|lieferanschrift|anschrift|adresse)\s*:?\s*$/i.test(line)) { addressBlock = true; addressNameAllowed = true; continue; }
    const label = /^([^:]{1,40}):\s*(.*)$/.exec(line) ?? /^(telefon|tel\.?|mobil|handy|whatsapp|phone|e-mail|email|name|vorname|nachname)\s+(.+)$/i.exec(line);
    if (label) {
      const key = label[1].trim().toLowerCase().replace(/\.$/, ''); const value = label[2].trim();
      const fields: Record<string, keyof Customer> = { vorname: 'firstName', nachname: 'lastName', telefon: 'phone', tel: 'phone', mobil: 'phone', handy: 'phone', whatsapp: 'phone', phone: 'phone', email: 'email', 'e-mail': 'email', firma: 'company', unternehmen: 'company', land: 'country', country: 'country', hausnummer: 'houseNumber', plz: 'zip', postleitzahl: 'zip', stadt: 'city', ort: 'city', postnummer: 'dhlPostNumber', 'dhl postnummer': 'dhlPostNumber' };
      if (fields[key]) { set(fields[key], value); continue; }
      if (['name', 'kunde', 'kontakt', 'empfänger', 'empfaenger'].includes(key)) { name(value); continue; }
      if (['straße', 'strasse', 'street'].includes(key)) { street(value); continue; }
      if (['plz ort', 'plz/ort'].includes(key)) { if (!location(value)) warn('Postleitzahl und Ort nicht eindeutig erkannt.'); continue; }
      if (['lieferadresse', 'lieferanschrift', 'anschrift', 'adresse'].includes(key)) {
        addressBlock = true; addressNameAllowed = true;
        if (value) {
          for (const [partIndex, part] of value.split(/,\s*/).entries()) {
            if (location(part)) continue;
            if (/\d/.test(part)) { street(part); addressNameAllowed = false; }
            else if (partIndex === 0) { name(part); addressNameAllowed = false; }
            else if (/^(?:de|at|ch|deutschland|germany|österreich|austria|schweiz|switzerland)$/i.test(part)) set('country', part);
            else warn('Adressbestandteil nicht eindeutig erkannt; bitte beschriftete Felder verwenden.');
          }
        }
        continue;
      }
    }
    if (discountLabel.test(line) || /^\d+(?:[.,]\d+)?\s*(?:%|€|eur\b)\s+rabatt\b/i.test(line)) {
      discount(line); addressBlock = false; continue;
    }
    if (metadata.test(line)) {
      if (/^(?:versand(?:kosten)?|shipping)\b/i.test(line) && /\b(?:kostenlos|gratis|frei|free)\b/i.test(line)) freeShipping = true;
      addressBlock = false; continue;
    }
    if (/\b(?:kostenloser|gratis|kostenfreier)\s+versand\b/i.test(line)) { freeShipping = true; addressBlock = false; continue; }
    const email = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,63}$/i.exec(line);
    if (email) { set('email', line); continue; }
    if (/^[+\d][\d ()/\-]{5,39}$/.test(line) && line.replace(/\D/g, '').length >= 7) { set('phone', line); continue; }
    if (addressBlock) {
      if (location(line)) { addressNameAllowed = false; continue; }
      if (/^(?:de|at|ch|deutschland|germany|österreich|austria|schweiz|switzerland)$/i.test(line)) { set('country', line); continue; }
      if (/\d/.test(line) && !itemEvidence(line)) { street(line); addressNameAllowed = false; continue; }
      if (addressNameAllowed && !itemEvidence(line)) { name(line); addressNameAllowed = false; continue; }
      addressBlock = false;
    }
    // A bare name is considered only immediately before an explicit contact or
    // address marker, never by capitalization alone (cosmetics remain items).
    if (/^[\p{L}][\p{L}'’.\-]*\s+[\p{L}][\p{L}'’.\-]*(?:\s+[\p{L}][\p{L}'’.\-]*){0,3}$/u.test(line) &&
      /^(?:[+\d][\d ()/\-]{5,39}$|(?:telefon|tel|mobil|handy|whatsapp|e-mail|email|lieferadresse|adresse)\s*:|[^\s@]+@[^\s@]+\.[a-z]{2,63}$)/i.test(lines[index + 1]?.trim() ?? '')) {
      name(line); continue;
    }
    // Standalone address-shaped lines are not product guesses. Without an
    // address label they are deliberately NOT promoted into customer fields.
    if (locationShape(line) || /(?:straße|strasse|weg|platz|allee|gasse)\s+\d/i.test(line)) { warn('Unbeschriftete mögliche Adresszeile nicht übernommen.'); continue; }
    if (/^(?:hallo|hi|danke|vielen dank|liebe grüße|liebe grüsse|beste grüße|bitte bestellen|bitte speichern|ignore|system|assistant|execute|sql|drop|select|insert|update)\b/i.test(line)) continue;
    const source = line.replace(/^(?:ich\s+(?:hätte|möchte|nehme|brauche)\s+(?:gerne\s+)?|bitte\s+)/i, '').replace(/[.!]$/, '');
    let previous: Item | null = null;
    for (const part of splitProducts(source)) {
      if (discountLabel.test(part.trim())) { discount(part.trim()); previous = null; continue; }
      if (/^(?:versand(?:kosten)?|shipping)\b/i.test(part.trim()) && /\b(?:kostenlos|gratis|frei|free)\b/i.test(part)) freeShipping = true;
      const quantity = quantityOnly.exec(withoutPrices(part));
      if (quantity) {
        const n = Number(quantity[1]);
        if (previous && n >= 1 && n <= 1_000 && (previous.quantity === null || previous.quantity === n)) {
          previous.quantity = n;
          if (/vials?|fläschchen/i.test(part)) {
            if (previous.form === 'unknown') previous.form = 'vial';
            else if (previous.form !== 'vial') { previous.form = 'unknown'; warn('Mehrere Darreichungsformen genannt; Form offen gelassen.'); }
          }
        } else { if (previous) previous.quantity = null; warn('Menge keiner einzelnen Position eindeutig zuordenbar.'); }
        continue;
      }
      // Metadata fragments after a comma must not become a new product.
      if (metadata.test(part.trim())) { previous = null; continue; }
      const item = product(part, warn);
      previous = item;
      if (item) {
        if (items.length < 50) items.push(item);
        else warn('Höchstens 50 Artikelvorschläge; weitere Positionen wurden nicht übernommen.');
      }
    }
  }
  let finalDiscount: Discount = { ...UNKNOWN_DISCOUNT };
  if (discounts.length && discounts.every(d => JSON.stringify(d) === JSON.stringify(discounts[0]))) finalDiscount = discounts[0];
  if (discounts.length && finalDiscount.mode === 'unknown') warn('Rabattangaben fehlen oder sind mehrdeutig; keine Rabattfreigabe.');
  if (items.some(item => item.quantity === null)) warn('Nicht genannte oder mehrdeutige Mengen sind offen.');
  if (!items.length) warn('Keine eindeutigen Artikelvorschläge erkannt.');
  return screenshotExtractionResultSchema.parse({ customer, items, discount: finalDiscount,
    notes: freeShipping ? 'Kostenloser Versand im Text genannt: nur Prüfhinweis, keine Freigabe oder automatische Versandänderung.' : '',
    warnings: [...warnings, REVIEW],
  });
}

function locationShape(value: string): boolean { return /^\d{4,6}\s+\p{L}/u.test(value); }
