/**
 * Article Router – tRPC routes for article/inventory management
 */
import { z } from "zod";
import { eq, desc, asc, like, and, sql, gte, lte, inArray } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { router, adminProcedure, productManagerProcedure, stockProcedure, publicProcedure } from "./trpc.js";
import { getDb, getPool } from "./db.js";
import {applyStockMovement} from "./stockMovementService.js";
import { articles, stockHistory, orderItems, orders, articleTranslations, articleFaq } from "../drizzle/schema.js";
import { isBillableOrderItem, isCompletedCommercialOrder } from "./commercialOrderMetrics.js";
import { getPublicSingleBlendComposition } from "./singleBlendComposition.js";
import { isProductDraftArticle } from "./productDraft.js";
import { isReadyNasalArticle, nasalDiySetAvailability } from "./nasalSalesPolicy.js";
import { inspectProductSchema, readFamilyFaqs } from "./productFamily.js";
import { articleSeo } from "../drizzle/schema.js";
import { publicDescriptionProjection, publicSeoProjection, selectPublicFamilySeo } from "./publicShopMetadata.js";
import { planShopStock, shopStockPlanInput } from "./shopStockPlan.js";
import { isSubstitutionEnabled } from "./substitutionService.js";

type PublicShopVariant = {
  dosage: string;
  label: string;
  price: number;
  stock: number;
  inStock: boolean;
  articleId: number;
  inventoryArticleId?: number;
  /** Reale Lager-SKU der Variantenzeile für Warenkorb- und Checkout-Schutz. */
  sku: string;
  hidden?: boolean;
  image?: string;
  purity?: string | null;
};

export function hasReleasedVariants(variants: unknown): boolean {
  return Array.isArray(variants) && variants.some(v => v?.publicationStatus === "finalized-draft");
}

export function publicMetadataSelection(arts: Array<{ id: number; shopVisible: number; isActive: number; variants: unknown }>) {
  const masters = arts.filter(a => a.shopVisible === 1 && a.isActive === 1 && hasReleasedVariants(a.variants));
  if (masters.length > 1) throw new TRPCError({ code: "CONFLICT", message: "Mehrdeutiger öffentlicher Variantenmaster" });
  return { finalized: masters.length === 1, articleIds: masters.length === 1 ? [masters[0].id] : arts.map(a => a.id).sort((a, b) => a - b) };
}

/** Read-only summary: approved hidden inventory children are not a master stock. */
export function summarizeReleasedStock(variants: PublicShopVariant[]) {
  const rows = new Map<number, PublicShopVariant>();
  for (const v of variants) if (!v.hidden && Number.isInteger(v.stock) && v.stock >= 0 && !rows.has(v.articleId)) rows.set(v.articleId, v);
  return { stock: [...rows.values()].reduce((sum, v) => sum + v.stock, 0), inStock: [...rows.values()].some(v => v.inStock && v.stock > 0) };
}

type VariantSource = {
  dosage?: unknown;
  label?: unknown;
  name?: unknown;
  price?: unknown;
  sku?: unknown;
  stock?: unknown;
  isActive?: unknown;
  hidden?: unknown;
  image?: unknown;
  imageUrl?: unknown;
  /** Optionale, persistierte Zuordnung zur tatsächlichen Lagerzeile. */
  inventoryArticleId?: unknown;
};

type ManualArticleVariant = {
  label: string;
  price: number | null;
  sku: string | null;
  stock: number | null;
  isActive: boolean;
  /** Reale Lagerzeile, die für Bestandsbuchungen und Historie verwendet wird. */
  inventoryArticleId: number;
  inventoryArticleActive: boolean;
  /** Preis wurde aus dem zugehörigen Variantenartikel bzw. Hauptartikel ergänzt. */
  priceFallbackUsed?: boolean;
};

function normalizeDosage(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  return value.trim().replace(/(\d)\s*(mg|iu|ml|mcg)\b/gi, "$1 $2").toLowerCase();
}

function extractArticleDosage(name: string): string | null {
  const parenthetical = name.match(/\(([^)]+)\)\s*$/);
  const trailing = name.match(/\b(\d+(?:\.\d+)?\s*(?:mg|IU|ml|mcg))\s*$/i);
  return normalizeDosage(parenthetical?.[1] ?? trailing?.[1]);
}

/** Liest explizit konfigurierte operative Lagerartikel-IDs aus einer Variantenfamilie. */
function getConfiguredInventoryArticleIds(variants: unknown): number[] {
  if (!Array.isArray(variants)) return [];
  return variants.flatMap((raw) => {
    if (!raw || typeof raw !== "object") return [];
    const id = Number((raw as VariantSource).inventoryArticleId);
    return Number.isInteger(id) && id > 0 ? [id] : [];
  });
}

/**
 * Der WaWi-Verkaufsdialog benötigt eine vollständige, auswählbare mg-Liste.
 * Variantenpreise können entweder im JSON des Hauptartikels oder in einer
 * einzelnen Lagerzeile derselben shopProductId liegen. Diese Funktion verbindet
 * beide Quellen ohne Daten in der Datenbank zu überschreiben.
 */
function getManualArticleVariants(
  article: { id: number; name: string; sku: string; sellingPrice: string | null; stock: number; shopProductId: string | null; variants: unknown },
  allArticles: Array<{ id: number; name: string; sku: string; sellingPrice: string | null; stock: number; shopProductId: string | null; isActive: number }>,
): ManualArticleVariant[] {
  const configured = Array.isArray(article.variants) ? article.variants : [];
  const sameProductArticles = article.shopProductId
    ? allArticles.filter((candidate) => candidate.shopProductId === article.shopProductId)
    : [];
  // Ergänzt ältere Einzel-Lagerzeilen. Damit bekommt auch ein Produkt ohne
  // eigenes variants-JSON dieselbe vollständige mg-Auswahl wie der Hauptartikel.
  const variantSources: unknown[] = [
    ...configured,
    ...sameProductArticles.flatMap((candidate) => {
      const dosage = extractArticleDosage(candidate.name) ?? extractArticleDosage(candidate.sku);
      return dosage ? [{ dosage, price: candidate.sellingPrice, stock: candidate.stock }] : [];
    }),
  ];
  const seen = new Set<string>();

  return variantSources.flatMap((raw): ManualArticleVariant[] => {
    if (!raw || typeof raw !== "object") return [];
    const variant = raw as VariantSource;
    const labelSource = variant.dosage ?? variant.label ?? variant.name;
    const dosageKey = normalizeDosage(labelSource);
    if (!dosageKey || seen.has(dosageKey)) return [];
    seen.add(dosageKey);

    const configuredSku = typeof variant.sku === "string" && variant.sku.trim() ? variant.sku.trim() : null;
    const parsedInventoryArticleId = Number(variant.inventoryArticleId);
    const configuredInventoryArticleId = Number.isInteger(parsedInventoryArticleId) && parsedInventoryArticleId > 0
      ? parsedInventoryArticleId
      : null;
    // A configured inventory ID and SKU remain valid after switching to a
    // neutral SKU or dropping dosage text from the inventory article's name.
    const matchingArticle = configuredInventoryArticleId
      ? allArticles.find(candidate => {
        if (candidate.id !== configuredInventoryArticleId ||
            (candidate.id !== article.id && (!article.shopProductId || candidate.shopProductId !== article.shopProductId))) return false;
        const dosage = extractArticleDosage(candidate.name) ?? extractArticleDosage(candidate.sku);
        return dosage && /^\d/.test(dosage) ? dosage === dosageKey : !configuredSku || candidate.sku === configuredSku;
      })
      : article.shopProductId
      ? allArticles
        .filter((candidate) => candidate.shopProductId === article.shopProductId
          && (extractArticleDosage(candidate.name) ?? extractArticleDosage(candidate.sku)) === dosageKey)
        .sort((a, b) => {
          // Für alte, noch nicht migrierte Varianten bleibt die bisherige aktive Auswahl erhalten.
          const activeDifference = Number(b.isActive === 1) - Number(a.isActive === 1);
          if (activeDifference !== 0) return activeDifference;
          const aSkuMatch = configuredSku && a.sku.toLowerCase() === configuredSku.toLowerCase() ? 1 : 0;
          const bSkuMatch = configuredSku && b.sku.toLowerCase() === configuredSku.toLowerCase() ? 1 : 0;
          return bSkuMatch - aSkuMatch;
        })[0]
      : undefined;
    const configuredPrice = Number(variant.price);
    const candidatePrice = Number(matchingArticle?.sellingPrice);
    const basePrice = Number(article.sellingPrice);
    const hasConfiguredPrice = Number.isFinite(configuredPrice) && configuredPrice > 0;
    const hasCandidatePrice = Number.isFinite(candidatePrice) && candidatePrice > 0;
    // Bei mehreren mg-Optionen darf der Hauptartikelpreis nie als stiller
    // Ersatz dienen: sonst würde die Dosierung indirekt über einen falschen
    // Preis bestimmt. Fehlende Preise bleiben deshalb sichtbar fehlend.
    const allowBasePriceFallback = configured.length <= 1 && variantSources.length <= 1;
    const hasBasePrice = allowBasePriceFallback && Number.isFinite(basePrice) && basePrice > 0;
    const rawStock = Number(variant.stock);

    return [{
      label: typeof labelSource === "string" ? labelSource.trim().replace(/(\d)\s*(mg|iu|ml|mcg)\b/gi, "$1 $2") : dosageKey,
      price: hasConfiguredPrice ? configuredPrice : hasCandidatePrice ? candidatePrice : hasBasePrice ? basePrice : null,
      sku: matchingArticle?.sku ?? configuredSku ?? null,
      // Der operative Artikelbestand hat Vorrang vor einer möglicherweise
      // veralteten Kopie im variants-JSON.
      stock: matchingArticle?.stock ?? (Number.isFinite(rawStock) ? rawStock : article.stock),
      isActive: variant.isActive !== false && variant.isActive !== 0,
      inventoryArticleId: matchingArticle?.id ?? article.id,
      inventoryArticleActive: matchingArticle ? matchingArticle.isActive === 1 :
        !configuredInventoryArticleId && (!configuredSku || configuredSku === article.sku),
      ...(!hasConfiguredPrice ? { priceFallbackUsed: true } : {}),
    }];
  });
}

/**
 * Variant data may live either in individual inventory rows (legacy) or in the
 * canonical article's variants JSON (consolidated products). The public shop
 * must support both forms so mg selections never disappear after consolidation.
 */
export function getPublicShopVariants(
  article: {
    id: number;
    name: string;
    sku: string;
    stock: number;
    sellingPrice: string | null;
    shopProductId?: string | null;
    description?: unknown;
    variants: unknown;
    category?: string | null;
    categories?: unknown;
    mockupImageUrl?: string | null;
    labelImageUrl?: string | null;
  },
  inventoryArticles: Array<{ id: number; sku: string; stock: number; shopProductId: string | null; name?: string; category?: string | null; categories?: unknown; purity?: string | null; mockupImageUrl?: string | null; labelImageUrl?: string | null }> = [],
): PublicShopVariant[] {
  if (isReadyNasalArticle({ ...article, shopProductId: article.shopProductId ?? null })) return [];
  // The new blend never falls back to inferred name/SKU amounts or missing
  // inventory links. Legacy products retain their existing mapping below.
  if (article.shopProductId === "somatide" && !getPublicSingleBlendComposition(article, inventoryArticles)) return [];
  const configured = Array.isArray(article.variants) ? article.variants : [];
  const finalized = configured.some(raw => raw && typeof raw === "object" && raw.publicationStatus === "finalized-draft");
  const fromConfigured = configured.flatMap((raw): PublicShopVariant[] => {
    if (!raw || typeof raw !== "object") return [];
    const variant = raw as VariantSource;
    const dosageSource = variant.dosage ?? variant.label ?? variant.name;
    if (typeof dosageSource !== "string" || !dosageSource.trim()) return [];
    const dosage = dosageSource.trim();
    const label = typeof variant.label === "string" && variant.label.trim() ? variant.label.trim() : dosage;
    const rawPrice = Number(variant.price);
    const price = Number.isFinite(rawPrice) ? rawPrice : Number(article.sellingPrice ?? 0);
    const parsedInventoryArticleId = Number(variant.inventoryArticleId);
    const configuredInventoryArticleId = Number.isInteger(parsedInventoryArticleId) && parsedInventoryArticleId > 0
      ? parsedInventoryArticleId
      : null;
    // Eine explizite Lagerartikel-ID ist die einzige Quelle für den Variantenbestand.
    // Bestehende Familien ohne solche Zuordnung behalten bewusst ihr bisheriges JSON-Verhalten.
    const inventoryArticle = configuredInventoryArticleId && article.shopProductId
      ? inventoryArticles.find(candidate => candidate.id === configuredInventoryArticleId
        && candidate.shopProductId === article.shopProductId)
      : undefined;
    if (inventoryArticle?.name && isReadyNasalArticle({ ...inventoryArticle, name: inventoryArticle.name })) return [];
    if (finalized && ((raw as Record<string, unknown>).publicationStatus !== "finalized-draft"
      || !Number.isFinite(rawPrice) || rawPrice <= 0 || !inventoryArticle
      || inventoryArticle.sku !== variant.sku)) return [];
    const rawStock = Number(variant.stock);
    const stock = inventoryArticle?.stock ?? (Number.isFinite(rawStock) ? rawStock : article.stock);
    const explicitlyHidden = variant.hidden === true || variant.isActive === false || variant.isActive === 0;
    const image = [variant.imageUrl, variant.image, inventoryArticle?.mockupImageUrl, inventoryArticle?.labelImageUrl].find((source): source is string => {
      if (typeof source !== "string" || !/^https:\/\/[^\s/\\]+(?:[/?#][^\s\\]*)?$/i.test(source)) return false;
      try { const url = new URL(source); return url.protocol === "https:" && !url.username && !url.password; } catch { return false; }
    });
    return [{
      dosage,
      label,
      price,
      stock,
      inStock: !explicitlyHidden && stock > 0,
      articleId: inventoryArticle?.id ?? article.id,
      ...(article.shopProductId === "somatide" ? { inventoryArticleId: inventoryArticle!.id } : {}),
      sku: inventoryArticle?.sku ?? article.sku,
      ...(explicitlyHidden ? { hidden: true } : {}),
      ...(image ? { image } : {}),
      ...(finalized ? { purity: inventoryArticle?.purity ?? null } : {}),
    }];
  });

  if (fromConfigured.length > 0) return fromConfigured;
  if (finalized) return []; // Never infer a zero-price SKU for a finalized draft.

  const dosageMatch = article.name.match(/(\d+(?:\.\d+)?\s*(?:mg|IU|ml|mcg|iu))\s*\)?\s*$/i);
  const dosage = dosageMatch ? dosageMatch[1].trim() : "";
  if (!dosage) return [];
  const image = [article.mockupImageUrl, article.labelImageUrl].find(source => {
    if (typeof source !== 'string') return false;
    try { const url = new URL(source); return url.protocol === 'https:' && !url.username && !url.password; } catch { return false; }
  });
  return [{
    dosage,
    label: dosage,
    price: Number(article.sellingPrice ?? 0),
    stock: article.stock,
    inStock: article.stock > 0,
    articleId: article.id,
    sku: article.sku,
    ...(image ? { image } : {}),
  }];
}

const articleVariantSchema = z.object({
  sku: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
  dosage: z.string().min(1).optional(),
  price: z.number().min(0).max(9999).optional(),
  inventoryArticleId: z.number().int().positive().optional(),
  isActive: z.boolean().optional(),
  hidden: z.boolean().optional(),
}).superRefine((variant, context) => {
  if (!variant.dosage && !variant.label && !variant.name) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Jede Variante benötigt mindestens dosage, label oder name.",
    });
  }
});

const articleSchema = z.object({
  sku: z.string().min(1),
  name: z.string().min(1),
  category: z.string().optional(),
  purchasePrice: z.number().min(0).optional(),
  sellingPrice: z.number().min(0).optional(),
  taxRate: z.number().min(0).max(100).optional(),
  stock: z.number().int().min(0).optional(),
  minStock: z.number().int().min(0).optional(),
  maxStock: z.number().int().min(0).optional(),
  shopProductId: z.string().optional(),
  notes: z.string().optional(),
  description: z.string().nullable().optional(),
  // Cross-Sell Kategorie für Follow-up Empfehlungs-Engine
  followUpCategory: z.enum(["intake", "output", "regeneration", "signaling", "structural"]).nullable().optional(),
  // Shop-Produktdaten
  mockupImageUrl: z.string().nullable().optional(),
  labelImageUrl: z.string().nullable().optional(),
  casNumber: z.string().nullable().optional(),
  molecularWeight: z.string().nullable().optional(),
  purity: z.string().nullable().optional(),
  badge: z.string().nullable().optional(),
  shortDescription: z.string().nullable().optional(),
  categories: z.array(z.string()).nullable().optional(),
  beautyData: z.record(z.unknown()).nullable().optional(),
  // Kanonische Variantenkonfiguration einer Produktfamilie. Jeder Bestand wird
  // ausschließlich über die referenzierte operative Lagerzeile geführt.
  variants: z.array(articleVariantSchema).nullable().optional(),
});

export const articleRouter = router({
  // PUBLIC: preview complete physical paid + gift demand; never reserve or create an order.
  shopStockPlan: publicProcedure.input(shopStockPlanInput).query(async ({ input }) => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Bestandsprüfung derzeit nicht verfügbar." });
    const catalog = await db.select().from(articles).where(eq(articles.isActive, 1));
    return planShopStock(input.items, catalog, await isSubstitutionEnabled());
  }),

  // PUBLIC: Get stock availability for shop products
  shopAvailability: publicProcedure.query(async () => {
    const db = await getDb();
    if (!db) return [];

    const allArticles = await db.select({
      id: articles.id,
      sku: articles.sku,
      shopProductId: articles.shopProductId,
      stock: articles.stock,
      name: articles.name,
      sellingPrice: articles.sellingPrice,
      description: articles.description,
      variants: articles.variants,
      isActive: articles.isActive,
      shopVisible: articles.shopVisible,
      category: articles.category,
      categories: articles.categories,
    }).from(articles);

    // Jede Variantenfamilie hat genau eine kanonische öffentliche Quelle.
    // Bei konsolidierten Produkten ist das der sichtbare Hauptartikel mit
    // variants-JSON. Aktive historische Lagerzeilen bleiben für die WaWi und
    // Bestandsführung erhalten, dürfen die Shop-Verfügbarkeit aber nicht mit
    // abweichenden Alt-JSONs oder Doppelzeilen überlagern.
    // Öffentliche Verfügbarkeit darf ausschließlich aktive UND shop-sichtbare
    // Artikel berücksichtigen. Unsichtbare Legacy-Zeilen bleiben vollständig
    // für WaWi, Bestellhistorie und Lagerhistorie erhalten, werden aber nie
    // mehr als kaufbare oder ausverkaufte Shop-Produkte ausgeliefert.
    const visibleLinked = allArticles.filter(a =>
      a.shopProductId &&
      a.shopProductId.trim() !== "" &&
      a.isActive !== 0 &&
      a.shopVisible !== 0 && !isReadyNasalArticle(a)
    );
    const groups = new Map<string, typeof visibleLinked>();
    for (const article of visibleLinked) {
      const key = article.shopProductId!.trim().toLowerCase();
      const group = groups.get(key) ?? [];
      group.push(article);
      groups.set(key, group);
    }

    return Array.from(groups.values()).flatMap(group => {
      const canonical = group.find(article =>
        article.shopVisible !== 0 && Array.isArray(article.variants) && article.variants.length > 0
      );

      if (canonical) {
        return getPublicShopVariants(canonical, allArticles).map(variant => ({
          shopProductId: canonical.shopProductId!,
          inStock: variant.inStock,
          stock: variant.stock,
          name: `${canonical.name} (${variant.dosage})`,
          inventorySku: variant.sku,
          ...nasalDiySetAvailability(variant.sku, allArticles),
        }));
      }

      // Nicht konsolidierte sichtbare Produkte behalten die bisherige Ausgabe
      // je aktiver Lagerzeile. Unsichtbare Legacy-Datensätze sind oben ausgeschlossen.
      return group.flatMap(article => {
        const variants = getPublicShopVariants(article);
        if (variants.length === 0) {
          return [{
            shopProductId: article.shopProductId!,
            inStock: (article.stock ?? 0) > 0,
            stock: article.stock ?? 0,
            name: article.name,
            inventorySku: article.sku,
            ...nasalDiySetAvailability(article.sku, allArticles),
          }];
        }
        return variants.map(variant => ({
          shopProductId: article.shopProductId!,
          inStock: variant.inStock,
          stock: variant.stock,
            name: `${article.name} (${variant.dosage})`,
            inventorySku: variant.sku,
            ...nasalDiySetAvailability(variant.sku, allArticles),
          }));
      });
    });
  }),

  // List all articles with search/sort
  list: productManagerProcedure
    .input(z.object({
      search: z.string().optional(),
      sortBy: z.enum(["name", "sku", "stock", "sellingPrice", "createdAt"]).optional(),
      sortDir: z.enum(["asc", "desc"]).optional(),
      onlyLowStock: z.boolean().optional(),
      onlyActive: z.boolean().optional(),
    }).optional())
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      // Für die sichtbare Artikelliste werden nur aktive Artikel ausgegeben.
      // Archivierte Einzelvarianten bleiben jedoch als vertrauenswürdige Quelle
      // für Preis und SKU der aktiven, konsolidierten Variantenfamilie erhalten.
      const allArticlesForVariants = await db.select().from(articles).orderBy(desc(articles.updatedAt));
      let allArticles = [...allArticlesForVariants];

      // Aktive Familien bleiben in der Hauptliste sichtbar. Operative Variantenlagerzeilen
      // werden dort nicht doppelt angezeigt, sobald eine sichtbare Familie sie explizit referenziert.
      // Sie bleiben aktiv für Wareneingang, Bestandsabzug und Smart Substitution.
      const configuredInventoryArticleIds = new Set(
        allArticlesForVariants.flatMap(article => getConfiguredInventoryArticleIds(article.variants)),
      );
      // Eine Variantenfamilie gilt im WaWi-Niedrigbestandsmodus als relevant,
      // sobald die Familienzeile ODER eine aktiv verknüpfte Lagerzeile unter
      // ihrem eigenen Meldebestand liegt. Die Shop-Kaufbarkeit bleibt davon
      // getrennt: Nullbestand darf die WaWi-Variante nie verschwinden lassen.
      const isLowStockArticleOrFamily = (article: typeof allArticlesForVariants[number]) => {
        if (article.stock < article.minStock) return true;
        const linkedInventoryIds = getConfiguredInventoryArticleIds(article.variants);
        return linkedInventoryIds.some((inventoryId) => {
          const inventoryArticle = allArticlesForVariants.find(candidate => candidate.id === inventoryId);
          return Boolean(
            inventoryArticle
            && inventoryArticle.isActive === 1
            && inventoryArticle.stock < inventoryArticle.minStock,
          );
        });
      };
      if (input?.onlyActive !== false) {
        allArticles = allArticles.filter(a => a.isActive === 1
          && !(a.shopVisible === 0 && configuredInventoryArticleIds.has(a.id)
            && !(isProductDraftArticle(a) && Array.isArray(a.variants) && a.variants.length > 0)));
      }

      // Search
      if (input?.search) {
        const s = input.search.toLowerCase();
        allArticles = allArticles.filter(a =>
          a.name.toLowerCase().includes(s) ||
          a.sku.toLowerCase().includes(s) ||
          (a.category && a.category.toLowerCase().includes(s))
        );
      }

      // Low stock filter
      if (input?.onlyLowStock) {
        allArticles = allArticles.filter(isLowStockArticleOrFamily);
      }

      // Sort
      if (input?.sortBy) {
        const dir = input.sortDir === "asc" ? 1 : -1;
        allArticles.sort((a, b) => {
          const key = input.sortBy!;
          const aVal = a[key as keyof typeof a];
          const bVal = b[key as keyof typeof b];
          if (aVal == null) return 1;
          if (bVal == null) return -1;
          if (typeof aVal === "string" && typeof bVal === "string") {
            return aVal.localeCompare(bVal) * dir;
          }
          return (Number(aVal) - Number(bVal)) * dir;
        });
      }

      return allArticles.map(a => ({
        ...a,
        // Für die manuelle Bestellung immer die vollständige Variante liefern.
        // Die Rohdaten können Preis/SKU in einzelnen Lagerartikeln führen.
        variants: getManualArticleVariants(a, allArticlesForVariants),
        purchasePrice: a.purchasePrice ? parseFloat(a.purchasePrice) : 0,
        sellingPrice: a.sellingPrice ? parseFloat(a.sellingPrice) : 0,
        taxRate: a.taxRate ? parseFloat(a.taxRate) : 19,
      }));
    }),

  // Get single article
  get: productManagerProcedure
    .input(z.object({ id: z.number() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      const [article] = await db.select().from(articles).where(eq(articles.id, input.id)).limit(1);
      if (!article) throw new Error("Article not found");

      return {
        ...article,
        purchasePrice: article.purchasePrice ? parseFloat(article.purchasePrice) : 0,
        sellingPrice: article.sellingPrice ? parseFloat(article.sellingPrice) : 0,
        taxRate: article.taxRate ? parseFloat(article.taxRate) : 19,
      };
    }),

  // Create article
  create: productManagerProcedure
    .input(articleSchema)
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      const [inserted] = await db.insert(articles).values({
        sku: input.sku,
        name: input.name,
        category: input.category || null,
        purchasePrice: (input.purchasePrice || 0).toFixed(2),
        sellingPrice: (input.sellingPrice || 0).toFixed(2),
        taxRate: (input.taxRate || 19).toFixed(2),
        stock: input.stock || 0,
        minStock: input.minStock || 5,
        maxStock: input.maxStock || 100,
        shopProductId: input.shopProductId || null,
        notes: input.notes || null,
        followUpCategory: input.followUpCategory ?? null,
      }).returning();

      // Log initial stock
      if (input.stock && input.stock > 0) {
        await db.insert(stockHistory).values({
          articleId: inserted.id,
          changeType: "wareneingang",
          quantityBefore: 0,
          quantityChange: input.stock,
          quantityAfter: input.stock,
          reason: "Erstbestand",
          userName: ctx.user?.name || "Admin",
        });
      }

      return { success: true, id: inserted.id };
    }),

  // Update article
  update: productManagerProcedure
    .input(z.object({ id: z.number() }).merge(articleSchema.partial()))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      const { id, ...data } = input;
      if (data.variants !== undefined || data.sellingPrice !== undefined || data.sku !== undefined || data.shopProductId !== undefined) {
        const [existing] = await db.select({ variants: articles.variants }).from(articles).where(eq(articles.id, id));
        if (Array.isArray(existing?.variants) && existing.variants.some(v => v?.publicationStatus === "finalized-draft"))
          throw new Error("Finalisierte Entwurfsvariante benötigt einen separaten atomaren Preis-/Variantenvertrag.");
      }
      const updateData: Record<string, any> = {};

      if (data.sku !== undefined) updateData.sku = data.sku;
      if (data.name !== undefined) updateData.name = data.name;
      if (data.category !== undefined) updateData.category = data.category || null;
      if (data.purchasePrice !== undefined) updateData.purchasePrice = data.purchasePrice.toFixed(2);
      if (data.sellingPrice !== undefined) updateData.sellingPrice = data.sellingPrice.toFixed(2);
      if (data.taxRate !== undefined) updateData.taxRate = data.taxRate.toFixed(2);
      if (data.minStock !== undefined) updateData.minStock = data.minStock;
      if (data.maxStock !== undefined) updateData.maxStock = data.maxStock;
      if (data.shopProductId !== undefined) updateData.shopProductId = data.shopProductId || null;
      if (data.notes !== undefined) updateData.notes = data.notes || null;
      if (data.followUpCategory !== undefined) updateData.followUpCategory = data.followUpCategory ?? null;
      if (data.mockupImageUrl !== undefined) updateData.mockupImageUrl = data.mockupImageUrl || null;
      if (data.labelImageUrl !== undefined) updateData.labelImageUrl = data.labelImageUrl || null;
      if (data.casNumber !== undefined) updateData.casNumber = data.casNumber || null;
      if (data.molecularWeight !== undefined) updateData.molecularWeight = data.molecularWeight || null;
      if (data.purity !== undefined) updateData.purity = data.purity || null;
      if (data.badge !== undefined) updateData.badge = data.badge || null;
      if (data.shortDescription !== undefined) updateData.shortDescription = data.shortDescription || null;
      if (data.description !== undefined) updateData.description = data.description || null;
      if (data.categories !== undefined) updateData.categories = data.categories && data.categories.length > 0 ? data.categories : null;
      if (data.beautyData !== undefined) updateData.beautyData = data.beautyData || null;
      if (data.variants !== undefined) updateData.variants = data.variants || null;

      if (Object.keys(updateData).length === 0) return { success: true };
      await db.update(articles).set(updateData).where(eq(articles.id, id));

      return { success: true };
    }),

  // Delete (archive) article
  archive: productManagerProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      await db.update(articles).set({ isActive: 0 }).where(eq(articles.id, input.id));
      return { success: true };
    }),

  // Clone article
  clone: productManagerProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      const [original] = await db.select().from(articles).where(eq(articles.id, input.id)).limit(1);
      if (!original) throw new Error("Article not found");

      const [cloned] = await db.insert(articles).values({
        sku: `${original.sku}-KOPIE`,
        name: `${original.name} (Kopie)`,
        category: original.category,
        purchasePrice: original.purchasePrice,
        sellingPrice: original.sellingPrice,
        taxRate: original.taxRate,
        stock: 0,
        minStock: original.minStock,
        maxStock: original.maxStock,
        shopProductId: original.shopProductId,
        notes: original.notes,
      }).returning();
      return { success: true, id: cloned.id };
    }),

  // Update article(Wareneingang / Korrektur)
  adjustStock: stockProcedure
    .input(z.object({
      id: z.number(),
      change: z.number().int(),
      type: z.enum(["wareneingang", "verkauf", "korrektur", "retoure"]),
      reason: z.string().optional(),
      expectedStock: z.number().int().min(-2147483648).max(2147483647).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      const [article] = await db.select().from(articles).where(eq(articles.id, input.id)).limit(1);
      if (!article) throw new Error("Article not found");
      if (input.expectedStock !== undefined && article.stock !== input.expectedStock) {
        throw new TRPCError({ code: "CONFLICT", message: "Bestand wurde inzwischen geändert. Bitte neu laden." });
      }

      const newStock = article.stock + input.change;
      if (newStock < 0 && input.change <= 0) throw new Error("Bestand kann nicht weiter ins Minus gebucht werden");

      await db.transaction(async tx=>{await applyStockMovement(tx,{articleId:article.id,sku:article.sku,expectedStock:article.stock,change:input.change,type:input.type,reason:input.reason||"WaWi-Bestandsbewegung",actor:ctx.user?.name||ctx.user?.username||"Admin"});});

      // E-Mail-Benachrichtigung an Pakko wenn packing-User Bestand manuell reduziert (kein Verkauf)
      if (ctx.user?.role === "packing" && input.change < 0 && input.type !== "verkauf") {
        const apiKey = process.env.RESEND_API_KEY;
        if (apiKey) {
          const changeAbs = Math.abs(input.change);
          const typeLabel = input.type === "korrektur" ? "Korrektur" : input.type === "retoure" ? "Retoure" : input.type;
          const html = `<!DOCTYPE html><html><body style="font-family:-apple-system,sans-serif;background:#f1f5f9;padding:20px;"><div style="max-width:500px;margin:0 auto;background:#fff;border-radius:12px;padding:24px;border:1px solid #e5e7eb;"><h2 style="color:#dc2626;margin:0 0 16px;">&#x26A0;&#xFE0F; Manuelle Bestandsreduzierung</h2><p style="color:#374151;margin:0 0 8px;"><strong>Benutzer:</strong> ${ctx.user.name || ctx.user.username}</p><p style="color:#374151;margin:0 0 8px;"><strong>Produkt:</strong> ${article.name} (SKU: ${article.sku})</p><p style="color:#374151;margin:0 0 8px;"><strong>Typ:</strong> ${typeLabel}</p><p style="color:#374151;margin:0 0 8px;"><strong>Menge:</strong> -${changeAbs} St\u00fcck</p><p style="color:#374151;margin:0 0 8px;"><strong>Bestand vorher:</strong> ${article.stock}</p><p style="color:#374151;margin:0 0 8px;"><strong>Bestand nachher:</strong> ${newStock}</p>${input.reason ? `<p style="color:#374151;margin:0 0 8px;"><strong>Grund:</strong> ${input.reason}</p>` : ""}<p style="color:#6b7280;font-size:12px;margin:16px 0 0;">369 Research WaWi &#xB7; Automatische Benachrichtigung</p></div></body></html>`;
          fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              from: "noreply@mail.369research.eu",
              to: ["pakkorandale@gmail.com"],
              subject: `\u26a0\ufe0f Bestandsreduzierung: ${article.name} (-${changeAbs}) durch ${ctx.user.name || ctx.user.username}`,
              html,
            }),
          }).catch(e => console.warn("[adjustStock] Benachrichtigung fehlgeschlagen:", e));
        }
      }

      return { success: true, newStock };
    }),

  // Stock history for an article
  history: productManagerProcedure
    .input(z.object({
      articleId: z.number().optional(),
      limit: z.number().optional(),
    }).optional())
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      let query = db.select().from(stockHistory).orderBy(desc(stockHistory.createdAt));

      const allHistory = await query;

      let filtered = allHistory;
      if (input?.articleId) {
        filtered = filtered.filter(h => h.articleId === input.articleId);
      }

      if (input?.limit) {
        filtered = filtered.slice(0, input.limit);
      }

      // Enrich with article names
      const articleIds = Array.from(new Set(filtered.map(h => h.articleId)));
      const articleMap = new Map<number, string>();
      for (const aid of articleIds) {
        const [a] = await db.select({ name: articles.name, sku: articles.sku }).from(articles).where(eq(articles.id, aid)).limit(1);
        if (a) articleMap.set(aid, `${a.name} (${a.sku})`);
      }

      return filtered.map(h => ({
        ...h,
        articleName: articleMap.get(h.articleId) || `Artikel #${h.articleId}`,
      }));
    }),

  // Dashboard stats
  dashboardStats: adminProcedure.query(async () => {
    const db = await getDb();
    if (!db) throw new Error("Database not available");

    const allArticles = await db.select().from(articles).where(eq(articles.isActive, 1));

    const totalArticles = allArticles.length;
    const totalStock = allArticles.reduce((sum, a) => sum + a.stock, 0);
    const lowStockArticles = allArticles.filter(a => a.stock < a.minStock);
    const totalPurchaseValue = allArticles.reduce((sum, a) => sum + (parseFloat(a.purchasePrice || "0") * a.stock), 0);
    const totalSellingValue = allArticles.reduce((sum, a) => sum + (parseFloat(a.sellingPrice || "0") * a.stock), 0);
    const maxStock = allArticles.reduce((max, a) => Math.max(max, a.stock), 0);

    return {
      totalArticles,
      totalStock,
      lowStockCount: lowStockArticles.length,
      lowStockArticles: lowStockArticles.map(a => ({
        id: a.id,
        sku: a.sku,
        name: a.name,
        stock: a.stock,
        minStock: a.minStock,
        sellingPrice: parseFloat(a.sellingPrice || "0"),
      })),
      totalPurchaseValue,
      totalSellingValue,
      maxStock,
    };
  }),

  // Sales statistics (Umsatzstatistik)
  salesStats: adminProcedure
    .input(z.object({
      from: z.string().optional(),
      to: z.string().optional(),
    }).optional())
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      // Only commercial sales belong to sales/product analytics. Zero-total
      // replacements, samples and goodwill orders remain in operations but
      // must never inflate sales counts, revenue or product rankings.
      const allOrders = await db.select().from(orders);
      const paidOrders = allOrders.filter(isCompletedCommercialOrder);

      // Date filter
      let filtered = paidOrders;
      if (input?.from) {
        const fromDate = new Date(input.from);
        filtered = filtered.filter(o => o.orderDate >= fromDate);
      }
      if (input?.to) {
        const toDate = new Date(input.to);
        toDate.setHours(23, 59, 59);
        filtered = filtered.filter(o => o.orderDate <= toDate);
      }

      // Get all order items for these orders
      const orderIds = filtered.map(o => o.orderId);
      let allItems: any[] = [];
      if (orderIds.length > 0) {
        const items = await db.select().from(orderItems);
        allItems = items.filter(i => orderIds.includes(i.orderId));
      }

      // Product stats
      const productMap = new Map<string, { name: string; quantity: number; revenue: number }>();
      for (const item of allItems) {
        if (!isBillableOrderItem(item)) continue;
        const key = item.name;
        const existing = productMap.get(key) || { name: item.name, quantity: 0, revenue: 0 };
        existing.quantity += item.quantity;
        existing.revenue += parseFloat(item.price) * item.quantity;
        productMap.set(key, existing);
      }

      const topProducts = Array.from(productMap.values())
        .sort((a, b) => b.revenue - a.revenue);

      // Daily revenue
      const dailyMap = new Map<string, number>();
      for (const order of filtered) {
        const day = order.orderDate.toISOString().split("T")[0];
        dailyMap.set(day, (dailyMap.get(day) || 0) + parseFloat(order.total));
      }

      const dailyRevenue = Array.from(dailyMap.entries())
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([date, revenue]) => ({ date, revenue }));

      return {
        totalOrders: filtered.length,
        totalRevenue: filtered.reduce((sum, o) => sum + parseFloat(o.total), 0),
        avgOrderValue: filtered.length > 0
          ? filtered.reduce((sum, o) => sum + parseFloat(o.total), 0) / filtered.length
          : 0,
        topProducts,
        dailyRevenue,
      };
    }),

  // CMS: Update article description (manual or AI-generated)
  updateDescription: productManagerProcedure
    .input(z.object({
      id: z.number(),
      description: z.object({
        wirkung: z.string(),
        risiko: z.string(),
        dosierung: z.string(),
        quellen: z.array(z.string()),
        fazit: z.string(),
        kurztext: z.string().optional(),
      }),
    }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");
      await db.update(articles).set({
        description: input.description,
      }).where(eq(articles.id, input.id));
      return { success: true };
    }),

  // CMS: Generate description via AI
  generateDescription: productManagerProcedure
    .input(z.object({
      id: z.number(),
      name: z.string(),
      category: z.string().optional(),
    }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      // Call Forge LLM to generate description
      const FORGE_API_KEY = process.env.FORGE_API_KEY;
      const FORGE_API_URL = process.env.FORGE_API_URL || "https://forge.manus.ai";
      if (!FORGE_API_KEY) throw new Error("FORGE_API_KEY not configured");

      const prompt = `Du bist ein Experte für Forschungspeptide und Pharmazeutika. Erstelle eine wissenschaftliche Produktbeschreibung für das Forschungspeptid "${input.name}" (Kategorie: ${input.category || "Peptid"}).

WICHTIG: Alle Beschreibungen sind ausschließlich für Forschungszwecke. Keine Gesundheitsversprechen. Keine Einnahmeempfehlungen für Menschen.

Antworte als JSON mit genau dieser Struktur:
{
  "wirkung": "Beschreibung des Wirkmechanismus und der Forschungsergebnisse (2-3 Sätze, wissenschaftlich aber verständlich)",
  "risiko": "Bekannte Risiken und Nebenwirkungen aus der Forschung (2-3 Sätze)",
  "dosierung": "Typische Forschungsdosierungen aus Studien (1-2 Sätze, z.B. 'In Studien wurden Dosierungen von X-Y mg verwendet')",
  "quellen": ["Quelle 1 (z.B. PubMed-Studie)", "Quelle 2"],
  "fazit": "Kurzes Fazit zur Bedeutung für die Forschung (1-2 Sätze)",
  "kurztext": "Einzeiliger Marketingtext für den Shop (max 100 Zeichen, z.B. 'Dualer GIP/GLP-1-Agonist für die Forschung')"
}

Nur das JSON, kein Markdown, keine Erklärung.`;

      const response = await fetch(`${FORGE_API_URL}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${FORGE_API_KEY}`,
        },
        body: JSON.stringify({
          model: "anthropic/claude-sonnet-4-20250514",
          messages: [
            { role: "system", content: "Du bist ein wissenschaftlicher Berater für Forschungspeptide. Antworte nur mit validem JSON." },
            { role: "user", content: prompt },
          ],
          temperature: 0.3,
        }),
      });

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`LLM API error: ${response.status} - ${errText}`);
      }

      const result = await response.json() as any;
      const content = result.choices?.[0]?.message?.content;
      if (!content) throw new Error("No content from LLM");

      // Parse JSON from response
      let description;
      try {
        // Try to extract JSON from potential markdown code blocks
        const jsonMatch = content.match(/```json?\s*([\s\S]*?)```/) || content.match(/\{[\s\S]*\}/);
        const jsonStr = jsonMatch ? (jsonMatch[1] || jsonMatch[0]) : content;
        description = JSON.parse(jsonStr.trim());
      } catch (e) {
        throw new Error(`Failed to parse LLM response: ${content}`);
      }

      // Save to DB
      await db.update(articles).set({
        description: description,
      }).where(eq(articles.id, input.id));

      return { success: true, description };
    }),

  // CMS: Toggle shop visibility
  toggleShopVisible: productManagerProcedure
    .input(z.object({
      id: z.number(),
      visible: z.boolean(),
    }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");
      if (input.visible) {
        const [article] = await db.select().from(articles).where(eq(articles.id, input.id)).limit(1);
        if (isProductDraftArticle(article ?? {})) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Unvollständiger Produktentwurf: Preis und Produktfreigabe müssen zuerst bestätigt werden." });
        }
      }
      await db.update(articles).set({
        shopVisible: input.visible ? 1 : 0,
      }).where(eq(articles.id, input.id));
      return { success: true };
    }),

  // PUBLIC: Get all shop-visible products (Single Source of Truth)
  shopProducts: publicProcedure.query(async () => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Public catalog unavailable" });
    const allArticles = await db.select().from(articles)
      .where(and(eq(articles.shopVisible, 1), eq(articles.isActive, 1)))
      .orderBy(asc(articles.sortOrder), asc(articles.name));
    // Sichtbare Produkte bleiben die einzige Shopquelle; explizit verknüpfte
    // Variantenbestände werden jedoch immer an ihren echten Lagerzeilen gelesen.
    const inventoryArticles = await db.select({
      id: articles.id,
      sku: articles.sku,
      stock: articles.stock,
      shopProductId: articles.shopProductId,
      name: articles.name,
      category: articles.category,
      categories: articles.categories,
      purity: articles.purity,
      mockupImageUrl: articles.mockupImageUrl,
      labelImageUrl: articles.labelImageUrl,
    }).from(articles);

    // Group by shopProductId to aggregate variants
    const productMap = new Map<string, any>();
    const releasedFamilies = new Set<string>();
    for (const a of allArticles) {
      if (isReadyNasalArticle(a)) continue;
      const pid = a.shopProductId;
      if (!pid) continue;
      if (hasReleasedVariants(a.variants)) releasedFamilies.add(pid);
      const price = a.sellingPrice ? parseFloat(a.sellingPrice) : 0;
      const salePrice = a.salePrice ? parseFloat(a.salePrice) : null;
      if (!productMap.has(pid)) {
        productMap.set(pid, {
          id: pid,
          shopProductId: pid,
          name: a.name.replace(/\s*\(?\d+(?:\.\d+)?\s*(?:mg|IU|ml|mcg|iu)\)?\s*$/i, '').trim(),
          category: a.category || '',
          categories: (a.categories as string[]) || (a.category ? [a.category] : []),
          price,
          salePrice,
          salePriceLabel: a.salePriceLabel || null,
          mockupImage: a.mockupImageUrl || null,
          image: a.labelImageUrl || null,
          casNumber: a.casNumber || '',
          molecularWeight: a.molecularWeight || '',
          purity: a.purity || (pid === 'somatide' || (Array.isArray(a.variants) && a.variants.some(v => v?.publicationStatus === 'finalized-draft')) ? null : '99%'),
          ...(pid === 'somatide' ? { composition: getPublicSingleBlendComposition(a, inventoryArticles),
            masterArticleId: getPublicSingleBlendComposition(a, inventoryArticles) ? a.id : null } : {}),
          badge: a.badge || null,
          labReportImage: a.labReportImageUrl || null,
          galleryImages: (a.galleryImages as string[]) || null,
          shortDescription: a.shortDescription || null,
          beautyData: a.beautyData || null,
          photoComingSoon: a.photoComingSoon === 1,
          description: publicDescriptionProjection(a.description),
          stock: 0,
          inStock: false,
          variants: [] as any[],
        });
      }
      const product = productMap.get(pid)!;
      product.variants.push(...getPublicShopVariants(a, inventoryArticles));
      product.stock += a.stock;
      if (a.stock > 0) product.inStock = true;
    }
    return Array.from(productMap.values()).map(p => {
      const byDosage = new Map<string, PublicShopVariant>();
      for (const variant of p.variants as PublicShopVariant[]) {
        const key = variant.dosage.toLowerCase();
        const existing = byDosage.get(key);
        // Prefer a visible/in-stock record when legacy and consolidated sources coexist.
        if (!existing || (!variant.hidden && variant.inStock && (!existing.inStock || existing.hidden))) {
          byDosage.set(key, variant);
        }
      }
      p.variants = Array.from(byDosage.values()).sort((a, b) => a.price - b.price);
      if (p.variants.length > 0) p.price = p.variants[0].price;
      if (releasedFamilies.has(p.id)) Object.assign(p, summarizeReleasedStock(p.variants));
      if (releasedFamilies.has(p.id) && p.variants.some((v: PublicShopVariant) => v.purity === null)) p.purity = null;
      return p;
    });
  }),

  // CMS: Get article with description (PUBLIC - for shop product pages)
  shopArticle: publicProcedure
    .input(z.object({ shopProductId: z.string() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Public catalog unavailable" });
      const allArticles = await db.select().from(articles)
        .where(eq(articles.shopProductId, input.shopProductId));
      const visible = allArticles.filter(a => a.shopVisible === 1 && a.isActive === 1 && !isReadyNasalArticle(a));
      if (visible.length === 0) return null;
      const selectedIds = publicMetadataSelection(visible).articleIds;
      const first = visible.find(a => a.id === selectedIds[0])!;
      const byDosage = new Map<string, PublicShopVariant>();
      for (const article of visible) {
        for (const variant of getPublicShopVariants(article, allArticles)) {
          const key = variant.dosage.toLowerCase();
          const existing = byDosage.get(key);
          if (!existing || (!variant.hidden && variant.inStock && (!existing.inStock || existing.hidden))) {
            byDosage.set(key, variant);
          }
        }
      }
      const variants = Array.from(byDosage.values()).sort((a, b) => a.price - b.price);
      return {
        id: first.shopProductId,
        shopProductId: first.shopProductId,
        name: first.name.replace(/\s*\(?\d+(?:\.\d+)?\s*(?:mg|IU|ml|mcg|iu)\)?\s*$/i, '').trim(),
        description: publicDescriptionProjection(first.description),
        sellingPrice: first.sellingPrice ? parseFloat(first.sellingPrice) : 0,
        price: variants.length > 0 ? variants[0].price : (first.sellingPrice ? parseFloat(first.sellingPrice) : 0),
        salePrice: first.salePrice ? parseFloat(first.salePrice) : null,
        salePriceLabel: first.salePriceLabel || null,
        mockupImage: first.mockupImageUrl || null,
        image: first.labelImageUrl || null,
        casNumber: first.casNumber || '',
        molecularWeight: first.molecularWeight || '',
        purity: hasReleasedVariants(first.variants) && variants.some(v => v.purity === null) ? null
          : first.purity || (first.shopProductId === 'somatide' || hasReleasedVariants(first.variants) ? null : '99%'),
        ...(first.shopProductId === 'somatide' ? { composition: getPublicSingleBlendComposition(first, allArticles),
          masterArticleId: getPublicSingleBlendComposition(first, allArticles) ? first.id : null } : {}),
        badge: first.badge || null,
        labReportImage: first.labReportImageUrl || null,
        galleryImages: (first.galleryImages as string[]) || null,
        shortDescription: first.shortDescription || null,
        beautyData: first.beautyData || null,
        photoComingSoon: first.photoComingSoon === 1,
        category: first.category || '',
        categories: (first.categories as string[]) || (first.category ? [first.category] : []),
        ...(hasReleasedVariants(first.variants) ? summarizeReleasedStock(variants) : {
          stock: visible.reduce((sum, a) => sum + a.stock, 0),
          inStock: visible.some(a => a.stock > 0),
        }),
        variants,
      };
    }),

  // PUBLIC: Translations + FAQs für ein Produkt (mehrsprachige Produktseiten)
  shopArticleTranslations: publicProcedure
    .input(z.object({ shopProductId: z.string() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Public catalog unavailable" });

      // The exact same public visibility gate as shopArticle. Archived/hidden rows
      // are not a source of published translations, FAQs or SEO metadata.
      const candidates = await db.select()
        .from(articles)
        .where(eq(articles.shopProductId, input.shopProductId));
      const arts = candidates.filter(a => a.shopVisible === 1 && a.isActive === 1 && !isReadyNasalArticle(a));
      if (arts.length === 0) return { translations: [], faqs: [] };

      // Do not merge archived/draft content into a newly finalized family.
      const metadataSelection = publicMetadataSelection(arts);
      const articleIds = metadataSelection.articleIds;
      // Legacy editors may attach public FAQs to a historical hidden family row.
      // Public family visibility is still gated above; FAQ visibility is filtered below.
      const familyIds = candidates.map(a => a.id).sort((a, b) => a - b);
      const seoRows = await db.select({ articleId: articleSeo.articleId, seoTitle: articleSeo.seoTitle, seoDescription: articleSeo.seoDescription,
        ogImage: articleSeo.ogImage, robots: articleSeo.robots, schemaEnabled: articleSeo.schemaEnabled, faqEnabled: articleSeo.faqEnabled })
        .from(articleSeo).where(inArray(articleSeo.articleId, familyIds)).orderBy(asc(articleSeo.articleId), asc(articleSeo.id));
      const seo = selectPublicFamilySeo(seoRows, articleIds, candidates.filter(a => a.isActive === 1 && !isReadyNasalArticle(a)).map(a => a.id));

      // Translations für alle Varianten laden
      // Verwende getPool() für Raw-SQL um Drizzle inArray()-Probleme mit mehreren IDs zu umgehen
      const pool = await getPool();
      const translationsResult = pool
        ? await pool.query(
            `SELECT * FROM article_translations WHERE article_id = ANY($1) ORDER BY array_position($1::int[], article_id), id`,
            [articleIds]
          )
        : { rows: [] };
      const allTranslations = translationsResult.rows as Array<{
        id: number; article_id: number; lang: string; name: string | null;
        description: Record<string, unknown> | null; seo_title: string | null;
        seo_description: string | null; keywords: string | null;
        slug: string | null; benefits: string | null; research_summary: string | null;
        created_at: Date; updated_at: Date;
      }>;

      // Deduplizieren + Mergen: pro lang alle Einträge zusammenführen
      // (verschiedene article_ids = Varianten desselben Produkts)
      // Alle Felder aus allen Einträgen zusammenführen – Accordion-Felder haben Vorrang
      const byLang = new Map<string, typeof allTranslations[0]>();
      for (const t of allTranslations) {
        if (!byLang.has(t.lang)) {
          byLang.set(t.lang, t);
        } else {
          const existing = byLang.get(t.lang)!;
          const existingDesc = (existing.description as Record<string, unknown>) || {};
          const newDesc = (t.description as Record<string, unknown>) || {};
          const mergedDesc: Record<string, unknown> = { ...existingDesc };
          for (const [key, value] of Object.entries(newDesc)) {
            if (value === null || value === undefined) continue;
            if (Array.isArray(value) && (value as unknown[]).length === 0) continue;
            if (typeof value === 'string' && value.trim() === '') continue;
            const ev = mergedDesc[key];
            if (ev === null || ev === undefined ||
                (Array.isArray(ev) && (ev as unknown[]).length === 0) ||
                (typeof ev === 'string' && ev.trim() === '')) {
              mergedDesc[key] = value;
            }
          }
          byLang.set(t.lang, { ...existing, description: mergedDesc as typeof existing.description });
        }
      }

      // FAQs für alle Varianten laden
      const faqSchema = await inspectProductSchema(db);
      const faqFlags = pool && faqSchema.columns.article_faq.has("schema_enabled")
        ? (await pool.query<{ id: number; schema_enabled: number | null }>(
          `SELECT id, schema_enabled FROM article_faq WHERE article_id = ANY($1)`, [familyIds])).rows : [];
      const flagsById = new Map(faqFlags.map(f => [f.id, f.schema_enabled]));
      const faqsResult = { rows: (await readFamilyFaqs(db, faqSchema, familyIds)).filter(f => f.isVisible === 1).map(f => ({
          id: f.id, article_id: f.articleId, lang: f.lang, question: f.question, answer: f.answer,
          sort_order: f.sortOrder, is_visible: f.isVisible, created_at: f.createdAt, updated_at: f.updatedAt,
        })) };
      const allFaqs = faqsResult.rows as Array<{
        id: number; article_id: number; lang: string; question: string;
        answer: string; sort_order: number | null; is_visible: number;
        created_at: Date; updated_at: Date;
      }>;

      return {
        seo: publicSeoProjection(seo),
        translations: Array.from(byLang.values()).map(t => ({
          id: (t as unknown as { id: number }).id,
          articleId: (t as unknown as { article_id: number }).article_id,
          lang: t.lang,
          title: (t as unknown as { name: string | null }).name,
          shortDescription: null,
          description: publicDescriptionProjection(t.description),
          metaTitle: (t as unknown as { seo_title: string | null }).seo_title,
          metaDescription: (t as unknown as { seo_description: string | null }).seo_description,
          keywords: (t as unknown as { keywords: string | null }).keywords,
          slug: (t as unknown as { slug: string | null }).slug,
          benefits: (t as unknown as { benefits: string | null }).benefits,
          researchSummary: (t as unknown as { research_summary: string | null }).research_summary,
        })),
        faqs: allFaqs.map(f => ({
          id: f.id,
          articleId: f.article_id,
          lang: f.lang,
          question: f.question,
          answer: f.answer,
          sortOrder: f.sort_order,
          isVisible: 1,
          schemaEnabled: flagsById.get(f.id) === 0 ? 0 : 1,
        })),
      };
    }),

  // Check stock availability for shop products (PUBLIC)
  checkAvailability: productManagerProcedure
    .input(z.object({
      shopProductIds: z.array(z.string()),
    }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("Database not available");

      const allArticles = await db.select().from(articles).where(eq(articles.isActive, 1));

      const availability = new Map<string, { inStock: boolean; stock: number }>();
      for (const pid of input.shopProductIds) {
        const article = allArticles.find(a => a.shopProductId === pid);
        if (article) {
          availability.set(pid, { inStock: article.stock > 0, stock: article.stock });
        } else {
          // Ohne aktive WaWi-Lagerzeile gibt es keinen verifizierbaren Bestand.
          // Niemals eine künstliche Pseudo-Verfügbarkeit ausgeben.
          availability.set(pid, { inStock: false, stock: 0 });
        }
      }

      return Object.fromEntries(availability);
    }),

  /**
   * shopSubstitutionMap (PUBLIC)
   * Gibt zurück welche Varianten durch Smart Substitution kaufbar sind,
   * obwohl ihr eigener Bestand 0 ist.
   * Format: { "tb-500|10 mg": true, "3g-triple-g|30 mg": true, ... }
   * Gibt leeres Objekt zurück wenn Smart Substitution deaktiviert ist.
   * Wird vom Shop-Frontend (StockContext) genutzt um ausverkaufte Varianten
   * trotzdem kaufbar zu machen.
   */
  shopSubstitutionMap: publicProcedure.query(async () => {
    const { isSubstitutionEnabled, resolveSubstitution, extractDosageMg, isSubstitutionEligible } = await import('./substitutionService.js');
    const enabled = await isSubstitutionEnabled();
    if (!enabled) return {} as Record<string, boolean>;

    const db = await getDb();
    if (!db) return {} as Record<string, boolean>;

    const allArticles = await db.select().from(articles).where(eq(articles.isActive, 1));
    const result: Record<string, boolean> = {};

    const inventory = allArticles.map(article => ({
      id: article.id,
      name: article.name,
      sku: article.sku,
      stock: article.stock,
      shopProductId: article.shopProductId,
      category: article.category,
      variants: article.variants,
      isActive: article.isActive,
    }));

    // Zielvarianten kommen aus der kanonischen variants-Konfiguration und aus
    // Legacy-Lagerzeilen. So bleibt Smart Sub funktionsfähig, auch wenn eine
    // ausverkaufte Dosierung nur noch im JSON des sichtbaren Hauptartikels lebt.
    for (const article of allArticles) {
      if (!article.shopProductId || !isSubstitutionEligible(article.category)) continue;

      for (const variant of getPublicShopVariants(article)) {
        // Ein bestandsbedingt ausgeblendetes Ziel darf durch Smart Sub wieder
        // kaufbar werden, aber ausschließlich wenn der Resolver eine exakte
        // Kombination aus real vorhandenen kleineren Lagerartikeln findet.
        if (variant.stock > 0) continue;
        const dosageMg = extractDosageMg(variant.dosage);
        if (dosageMg === null) continue;

        const sub = resolveSubstitution(
          article.shopProductId,
          dosageMg,
          1,
          inventory,
        );

        if (sub.possible) {
          const productKey = article.shopProductId.toLowerCase().trim();
          const dosageKey = variant.dosage.toLowerCase().trim().replace(/(\d)\s*mg\b/i, "$1 mg");
          result[`${productKey}|${dosageKey}`] = true;
        }
      }
    }

    return result;
  }),
});
