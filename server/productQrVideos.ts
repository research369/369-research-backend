export type ProductQrVideo = { title: string; url: string };
export type ProductQrVideoArticle = {
  name?: string | null;
  category?: string | null;
  categories?: unknown;
  beautyData?: unknown;
};

export const PEPTIDE_MIXING_GUIDE: Readonly<ProductQrVideo> = Object.freeze({
  title: "Wie mischt man ein Peptid? Einfach erklärt",
  url: "https://www.youtube.com/watch?v=O3nMb5LuSVQ",
});

function cosmeticCategory(value: unknown): boolean {
  return typeof value === "string" && /^(?:(?:369\s*)?beauty\s*line|kosmetik|kosmetische produkte|cosmetics?|skin care|hautpflege)$/i.test(value.trim());
}

export function isCosmeticQrArticle(article: ProductQrVideoArticle): boolean {
  const categories = Array.isArray(article.categories) ? article.categories : [];
  if (cosmeticCategory(article.category) || categories.some(cosmeticCategory)) return true;
  if (article.beautyData && typeof article.beautyData === "object" && !Array.isArray(article.beautyData) && Object.keys(article.beautyData).length) return true;
  // Covers legacy cosmetic goodie rows that have no BeautyLine category.
  return /\b(?:serum|creme|cream|maske|mask|retinal)\b/i.test(article.name || "");
}

export function defaultProductQrVideos(article: ProductQrVideoArticle): ProductQrVideo[] {
  return isCosmeticQrArticle(article) ? [] : [{ ...PEPTIDE_MIXING_GUIDE }];
}

export function productQrVideoIdentity(video: ProductQrVideo): string {
  try {
    const url = new URL(video.url);
    const host = url.hostname.toLowerCase();
    if (host === "youtu.be") return `youtube:${url.pathname.split("/").filter(Boolean)[0]}`;
    if (["youtube.com", "www.youtube.com", "m.youtube.com", "youtube-nocookie.com", "www.youtube-nocookie.com"].includes(host)) {
      const id = url.pathname === "/watch" ? url.searchParams.get("v") : url.pathname.match(/^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})(?:\/|$)/)?.[1];
      if (id) return `youtube:${id}`;
    }
  } catch { /* Existing validation is authoritative; exact URL is a safe fallback. */ }
  return video.url.trim();
}

export function withDefaultProductQrVideos(article: ProductQrVideoArticle, stored: readonly ProductQrVideo[]): ProductQrVideo[] {
  const defaults = defaultProductQrVideos(article);
  const identities = new Set(defaults.map(productQrVideoIdentity));
  return [...defaults, ...stored.filter(video => !identities.has(productQrVideoIdentity(video)))];
}
