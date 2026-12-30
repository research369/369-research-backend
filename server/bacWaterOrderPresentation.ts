/** Presentation only: order quantities, prices, identities and stored sources stay untouched. */
export function isBacWaterOrderName(name: string): boolean {
  return /^bac[\s-]*(?:wasser|water)(?:\s*[-:]?\s*\(?\s*\d+(?:[.,]\d+)?\s*ml\s*\)?)?(?:\s*\((?:gratis|free)\))?\s*$/i.test(name.trim());
}

type OrderDisplayItem = { name: string; dosage?: string | null; variant?: string | null; price?: number | string | null; isFreeGift?: boolean };

/** Never interpret a pack offer such as "10x 3ml – 25€" as the ordered quantity. */
export function presentBacWaterOrderItem<T extends OrderDisplayItem>(item: T): T | (Omit<T, 'name' | 'dosage' | 'variant'> & { name: string; dosage: null; variant: null }) {
  if (!isBacWaterOrderName(item.name)) return item;
  const nameHasVolume = /\d+(?:[.,]\d+)?\s*ml\b/i.test(item.name);
  const volume = nameHasVolume ? undefined : [item.dosage, item.variant]
    .find(value => typeof value === 'string' && /^\s*\(?\d+(?:[.,]\d+)?\s*ml\)?\s*$/i.test(value));
  const isGratis = item.isFreeGift === true || [item.dosage, item.variant].some(value =>
    typeof value === 'string' && (/^\s*\(?GRATIS\)?\s*$/i.test(value)
      || (item.price !== undefined && item.price !== null && item.price !== '' && Number(item.price) === 0 && /\bgratis\b/i.test(value))));
  const name = volume ? item.name.replace(/(\s*\((?:gratis|free)\))?\s*$/i, ` (${volume.trim().replace(/^\(|\)$/g, '')})$1`) : item.name;
  return { ...item, name: isGratis && !/\b(?:gratis|free)\b/i.test(name) ? `${name} (GRATIS)` : name, dosage: null, variant: null };
}
