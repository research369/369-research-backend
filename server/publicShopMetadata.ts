// Narrow public projection; never spread article/admin rows into SEO output.
const DESCRIPTION_KEYS = ['summary', 'research', 'forschung', 'disclaimer', 'highlights', 'wirkung', 'risiko', 'dosierung', 'quellen', 'kurzfazit', 'kurztext', 'fazit', 'lieferumfang', 'eigenschaften'] as const;
// Only named public specification text, never arbitrary nested object values.
const PROPERTY_KEYS = ['form', 'menge', 'lagerung', 'reinheit', 'haltbarkeit', 'molekulargewicht', 'cas', 'sequenz', 'gesamtgehalt', 'referenzhinweis', 'inhalt', 'blend_typ', 'summenformel', 'menge_pro_einheit', 'gehalt_pro_einheit', 'substanz', 'aktivitaet', 'zusammensetzung', 'gesamtmasse', 'blend', 'lyophilisation', 'reinheit_hinweis', 'hinweis', 'massenverhältnis', 'gesamtvolumen', 'konzentration', 'loesungsmittel', 'chargennachweis', 'loesungsmittelanteile', 'ipamorelin_cas_referenz', 'ipamorelin_referenzmasse', 'tesamorelin_cas_referenz', 'tesamorelin_referenzmasse'] as const;
export function publicDescriptionProjection(value: unknown): Record<string, unknown> | null {
  // Existing productAdmin accepts JSON text; JSONB can therefore contain a
  // serialized object. Decode once, then apply the same strict public allowlist.
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of DESCRIPTION_KEYS) {
    const v = source[key];
    if (typeof v === 'string') result[key] = v;
    else if (Array.isArray(v)) result[key] = v.filter((item): item is string => typeof item === 'string');
  }
  if (source.eigenschaften && typeof source.eigenschaften === 'object' && !Array.isArray(source.eigenschaften)) {
    const properties = source.eigenschaften as Record<string, unknown>;
    const projected: Record<string, string | string[]> = {};
    for (const key of PROPERTY_KEYS) {
      const v = properties[key];
      if (typeof v === 'string') projected[key] = v;
      else if (Array.isArray(v)) projected[key] = v.filter((item): item is string => typeof item === 'string');
    }
    if (Object.keys(projected).length) result.eigenschaften = projected;
  }
  // ProductModalComparison accepts exactly six complete public text rows.
  const comparison = source.vergleich;
  if (Array.isArray(comparison) && comparison.length === 6) {
    const rows = comparison.flatMap(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
      const row = item as Record<string, unknown>;
      if (typeof row.eigenschaft !== 'string' || !row.eigenschaft.trim()
        || typeof row.klassisch !== 'string' || !row.klassisch.trim()
        || typeof row.nAcetyl !== 'string' || !row.nAcetyl.trim()) return [];
      return [{ eigenschaft: row.eigenschaft, klassisch: row.klassisch, nAcetyl: row.nAcetyl }];
    });
    if (rows.length === 6) result.vergleich = rows;
  }
  if (Array.isArray(source.besonderheiten)) {
    const features = source.besonderheiten.filter((item): item is string => typeof item === 'string' && !!item.trim());
    if (features.length) result.besonderheiten = features;
  }
  // Legacy product FAQs are public text, not arbitrary nested admin objects.
  for (const key of ['faqs', 'faq']) {
    if (!Array.isArray(source[key])) continue;
    result[key] = (source[key] as unknown[]).flatMap(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
      const faq = item as Record<string, unknown>;
      if (typeof faq.question !== 'string' || typeof faq.answer !== 'string'
        || faq.isVisible === 0 || faq.isVisible === false || faq.active === 0 || faq.active === false) return [];
      return [{ question: faq.question, answer: faq.answer,
        ...(typeof faq.lang === 'string' ? { lang: faq.lang } : {}) }];
    });
  }
  // ProductModal uses this existing marker to suppress legacy dosing fallback.
  // Preserve only its presence/labels, never arbitrary nested draft fields.
  const composition = source.compositionVariants;
  if (Array.isArray(composition) && composition.length) result.compositionVariants = composition.map(v => ({
    ...(v && typeof v === 'object' && typeof v.label === 'string' ? { label: v.label } : {}),
  }));
  else if (composition && typeof composition === 'object' && Object.keys(composition).length) {
    result.compositionVariants = [{}];
  }
  return result;
}
export function selectPublicFamilySeo<T extends { articleId: number }>(rows: T[], preferredIds: number[], fallbackIds: number[]): T | undefined {
  // Never depend on database row order; hidden active family rows are a last-resort
  // source of the same narrow public SEO fields, not product/admin state.
  for (const id of [...new Set([...preferredIds, ...fallbackIds.slice().sort((a, b) => a - b)])]) {
    const row = rows.find(row => row.articleId === id);
    if (row) return row;
  }
  return undefined;
}
export function publicSeoProjection(seo: { seoTitle?: string | null; seoDescription?: string | null; ogImage?: string | null; robots?: string | null; schemaEnabled?: number | null; faqEnabled?: number | null } | undefined) {
  return { title: seo?.seoTitle ?? null, description: seo?.seoDescription ?? null, ogImage: seo?.ogImage ?? null,
    schemaEnabled: seo?.schemaEnabled === 0 ? 0 : 1, faqEnabled: seo?.faqEnabled === 0 ? 0 : 1,
    robots: seo?.robots === 'noindex,follow' || seo?.robots === 'noindex,nofollow' ? seo.robots : 'index,follow' };
}
