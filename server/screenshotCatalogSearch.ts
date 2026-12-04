import type { ScreenshotCandidate } from './screenshotOrderInventory.js';

export type ScreenshotMatchType = 'exact' | 'prefix' | 'alias' | 'fuzzy';
type SearchInput = { query?: string; strength?: string; form?: ScreenshotCandidate['form'] };
const aliases: Record<string, string> = { reta: '3g', retatrutide: '3g', retatrutid: '3g', r3ta: '3g', tirze: 'tirzepatide', tierze: 'tirzepatide', tirz: 'tirzepatide' };
// Explicit identities, not a word+number heuristic. Normalize both query and
// catalog before parsing doses; their intrinsic digits must never become mg.
const intrinsicFamilies = ['nexus 4', 'ss 31', 'll 37', 'b7 33', 'cbl 514', 'igf 1 lr3', 'mots c'];
const intrinsicPatterns = intrinsicFamilies.map(name => ({
  pattern: new RegExp(`\\b${name.split(' ').join('[\\s-]*')}(?=$|[^a-z0-9]|\\d)`, 'g'),
  identity: name.replace(/ /g, ''),
}));
const protectedNames = ['bpc157', 'tb500', 'cjc1295', 'slupp332', '5amino1mq', ...intrinsicPatterns.map(p => p.identity)];
const text = (v: unknown) => intrinsicPatterns.reduce((s, p) => s.replace(p.pattern, p.identity), String(v ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/ß/g, 'ss')
  .replace(/bpc[\s-]*157/g, 'bpc157').replace(/ghk[\s-]*cu/g, 'ghkcu').replace(/tb[\s-]*500/g, 'tb500')
  .replace(/cjc[\s-]*1295/g, 'cjc1295').replace(/slu[\s-]*pp[\s-]*332/g, 'slupp332').replace(/5[\s-]*amino[\s-]*1[\s-]*mq/g, '5amino1mq')
  .replace(/triple[\s-]*g/g, '3g'));
const words = (v: unknown) => text(v).replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
const compact = (v: unknown) => words(v).join('');
const canonical = (v: string) => aliases[v] ?? v;
function normalizedStrength(v: unknown): string {
  const s = String(v ?? '').toLowerCase().replace(/,/g, '.').replace(/\s+/g, '').replace(/µg|μg|ug/g, 'mcg');
  const m = s.match(/^(\d+(?:\.\d+)?)(mg|mcg|iu|ml)?$/);
  return m ? `${Number(m[1])}${m[2] ?? ''}` : s;
}

/** Bounded optimal-string-alignment distance: adjacent transpositions count as one typo. */
export function screenshotTypoDistance(a: string, b: string, limit: number): number {
  if (a.length > 64 || b.length > 64 || Math.abs(a.length - b.length) > limit) return limit + 1;
  let previousPrevious: number[] = [], previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) current[j] = Math.min(current[j], previousPrevious[j - 2] + 1);
    }
    previousPrevious = previous; previous = current;
  }
  return previous[b.length];
}

function parseQuery(query: string, catalog: ScreenshotCandidate[]) {
  let value = text(query.slice(0, 200));
  const strengths: string[] = [];
  value = value.replace(/(^|[^a-z0-9])(\d+(?:[.,]\d+)?)\s*(mcg|mg|µg|μg|ug|iu|ml)\b/g, (_, before, n, u) => { strengths.push(normalizedStrength(n + u)); return before + ' '; });
  // Product digits are identity, never dosage. Only known complete identities may
  // precede an attached bare strength (3g10, reta10, ghkcu100, bpc15710).
  const known = new Set([...protectedNames, 'ghkcu', '3g', ...Object.keys(aliases)]);
  for (const c of catalog) for (const w of words(`${c.name} ${c.shopProductId}`)) if (w.length >= 3 && /[a-z]/.test(w) && !/^(mg|mcg|iu|ml)$/.test(w)) known.add(w);
  const identities = [...known].sort((a, b) => b.length - a.length || a.localeCompare(b, 'en'));
  const rawTokens = value.replace(/,/g, '.').replace(/[^a-z0-9.]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  const hasIdentity = rawTokens.some(w => known.has(w));
  const tokens = rawTokens.flatMap(w => {
    if (hasIdentity && /^\d+(?:\.\d+)?$/.test(w)) { strengths.push(normalizedStrength(w + 'mg')); return []; }
    if (known.has(w)) return [w];
    const identity = identities.find(id => w.startsWith(id) && /^\d+(?:\.\d+)?(?:mcg|mg|ug|iu|ml)?$/.test(w.slice(id.length)));
    if (identity) { const dose = w.slice(identity.length); strengths.push(normalizedStrength(/\d$/.test(dose) ? dose + 'mg' : dose)); return [identity]; }
    return words(w);
  });
  return { tokens: tokens.slice(0, 32), strengths };
}

/** Fresh projected inventory in, ranked suggestions out. No cache or selection side effects. */
export function rankScreenshotCatalog(catalog: ScreenshotCandidate[], input: SearchInput) {
  const query = String(input.query ?? '').trim();
  const parsed = parseQuery(query, catalog);
  const constraints = [...parsed.strengths, ...(input.strength?.trim() ? [normalizedStrength(input.strength)] : [])];
  const matchesStrength = (dosage: string, required = constraints) => required.every(s => /^\d+(?:\.\d+)?$/.test(s)
    ? normalizedStrength(dosage).replace(/[a-z]+$/, '') === s : normalizedStrength(dosage) === s);
  const ranked: (ScreenshotCandidate & { matchType: ScreenshotMatchType; matchScore: number })[] = [];
  for (const c of catalog) {
    const exactSku = Boolean(query && compact(query) === compact(c.sku));
    // A persisted SKU may contain arbitrary numeric identifiers, not dosage.
    const required = exactSku ? (input.strength?.trim() ? [normalizedStrength(input.strength)] : []) : constraints;
    if (!c.available || (input.form && c.form !== input.form) || !matchesStrength(c.dosage, required)) continue;
    const source = words(`${c.name} ${c.sku} ${c.shopProductId}`), haystack = source.map(canonical);
    let matchType: ScreenshotMatchType = 'exact', matchScore = 900;
    if (exactSku) matchScore = 1100;
    else if (query && compact(query) === compact(c.name)) matchScore = 1050;
    else {
      let prefix = false, alias = false, typoCost = 0, matched = true;
      for (const raw of parsed.tokens) {
        const token = canonical(raw);
        if (haystack.includes(token)) { alias ||= raw !== token || !source.includes(raw); continue; }
        if (token.length >= 2 && !/\d/.test(token) && haystack.some(w => w.startsWith(token))) { prefix = true; alias ||= raw !== token; continue; }
        // Never fuzzy-match short names, strengths, SKUs or product-number tokens.
        const limit = token.length >= 7 ? 2 : token.length >= 4 ? 1 : 0;
        const distances = limit && /^[a-z]+$/.test(token) ? haystack.filter(w => /^[a-z]+$/.test(w) && w.length >= 4).map(w => screenshotTypoDistance(token, w, limit)) : [];
        const distance = distances.length ? Math.min(...distances) : limit + 1;
        if (!limit || distance > limit) { matched = false; break; }
        typoCost += distance;
      }
      if (!matched) continue;
      matchType = typoCost ? 'fuzzy' : alias ? 'alias' : prefix ? 'prefix' : 'exact';
      matchScore = typoCost ? 500 - typoCost * 10 : alias ? 700 : prefix ? 800 : 900;
    }
    ranked.push({ ...c, matchType, matchScore });
  }
  return ranked.sort((a, b) => b.matchScore - a.matchScore || a.name.localeCompare(b.name, 'de') || a.sku.localeCompare(b.sku, 'en') || a.form.localeCompare(b.form, 'en')).slice(0, 100);
}
