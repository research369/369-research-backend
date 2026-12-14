// Narrow public projection; never spread article/admin rows into SEO output.
const DESCRIPTION_KEYS = ['summary', 'research', 'disclaimer', 'highlights', 'wirkung', 'risiko', 'dosierung', 'quellen', 'kurzfazit', 'kurztext', 'fazit'] as const;
export function publicDescriptionProjection(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of DESCRIPTION_KEYS) {
    const v = source[key];
    if (typeof v === 'string') result[key] = v;
    else if (Array.isArray(v)) result[key] = v.filter((item): item is string => typeof item === 'string');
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
export function publicSeoProjection(seo: { seoTitle?: string | null; seoDescription?: string | null; ogImage?: string | null; robots?: string | null; schemaEnabled?: number | null; faqEnabled?: number | null } | undefined) {
  return { title: seo?.seoTitle ?? null, description: seo?.seoDescription ?? null, ogImage: seo?.ogImage ?? null,
    schemaEnabled: seo?.schemaEnabled === 0 ? 0 : 1, faqEnabled: seo?.faqEnabled === 0 ? 0 : 1,
    robots: seo?.robots === 'noindex,follow' || seo?.robots === 'noindex,nofollow' ? seo.robots : 'index,follow' };
}
