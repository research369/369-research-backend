/**
 * Bundle Router – tRPC routes for the 369 Research Bundle System
 * 27 Forscher-Bundles across 8 categories (MASS, LEAN, RECOVERY, MITO, GLOW, MIND, LOOKS, CAPS)
 */
import { z } from "zod";
import { eq, asc, sql } from "drizzle-orm";
import { router, publicProcedure, adminProcedure } from "./trpc.js";
import { getDb, getPool, withReadOnlyDatabase } from "./db.js";
import {bundleRecoveryInput,proposeBundleCartRecovery} from './bundleCartRecovery.js';
import {getActiveGlobalAutomaticDiscountFromDb} from './globalAutomaticDiscountConfig.js';
import {isStrictExclusiveCampaign} from './exclusiveCampaignPolicy.js';
import { bundles, bundleItems, articles } from "../drizzle/schema.js";
import { notifyBundleFailure } from "./bundleAlertService.js";
import { withBundleStock } from "./bundleVariantStock.js";

async function loadBundleInventory(db: NonNullable<Awaited<ReturnType<typeof getDb>>>) {
  return db.select({
    id: articles.id, sku: articles.sku, name: articles.name, stock: articles.stock,
    shopProductId: articles.shopProductId, variants: articles.variants, isActive: articles.isActive,
  }).from(articles).where(eq(articles.isActive, 1));
}

// ============================================================
// Bundle Router
// ============================================================
export const bundleRouter = router({

  previewCartRecovery: publicProcedure.input(bundleRecoveryInput).query(async({input})=>
    withReadOnlyDatabase(async()=>{
      const db=await getDb();if(!db)throw Error('Database not available');
      const catalog=await db.select({sku:articles.sku,shopProductId:articles.shopProductId,name:articles.name,
        sellingPrice:articles.sellingPrice,salePrice:articles.salePrice,variants:articles.variants,
        isActive:articles.isActive,shopVisible:articles.shopVisible}).from(articles);
      const definitions=await db.select().from(bundles);
      const members=await db.select().from(bundleItems);
      return proposeBundleCartRecovery(input.items,catalog,definitions,members,
        isStrictExclusiveCampaign(await getActiveGlobalAutomaticDiscountFromDb()));
    })),

  /**
   * PUBLIC: Get all active bundles with their items and article details
   * Used by the shop frontend to render the bundle catalog
   */
  getAll: publicProcedure
    .input(z.object({
      category: z.string().optional(), // filter by category
    }).optional())
    .query(async ({ input }) => {
      try {
      const db = await getDb();
      if (!db) return [];

      // Fetch bundles
      let bundleQuery = db
        .select()
        .from(bundles)
        .where(eq(bundles.isActive, 1))
        .orderBy(asc(bundles.sortOrder));

      const allBundles = await bundleQuery;

      // Filter by category if provided
      const filteredBundles = input?.category
        ? allBundles.filter(b => b.category === input.category)
        : allBundles;

      if (filteredBundles.length === 0) return [];

      // Fetch all bundle items for these bundles
      const bundleIds = filteredBundles.map(b => b.id);
      const allItems = await db
        .select({
          id: bundleItems.id,
          bundleId: bundleItems.bundleId,
          articleSku: bundleItems.articleSku,
          quantity: bundleItems.quantity,
          isFreeGift: bundleItems.isFreeGift,
          isTablet: bundleItems.isTablet,
          fixedDosageMg: bundleItems.fixedDosageMg,
          sortOrder: bundleItems.sortOrder,
        })
        .from(bundleItems)
        .where(sql`${bundleItems.bundleId} = ANY(ARRAY[${sql.join(bundleIds.map(id => sql`${id}`), sql`, `)}]::int[])`)
        .orderBy(asc(bundleItems.sortOrder));

      // Fetch article details for all SKUs
      const skus = [...new Set(allItems.map(i => i.articleSku))];
      const articleDetails = skus.length > 0
        ? await db
          .select({
            sku: articles.sku,
            shopProductId: articles.shopProductId,
            name: articles.name,
            sellingPrice: articles.sellingPrice,
            stock: articles.stock,
            categories: articles.categories,
            mockupImageUrl: articles.mockupImageUrl,
            shortDescription: articles.shortDescription,
            variants: articles.variants,
          })
          .from(articles)
          .where(sql`${articles.sku} = ANY(ARRAY[${sql.join(skus.map(s => sql`${s}`), sql`, `)}])`)
        : [];

      const articleMap = new Map(articleDetails.map(a => [a.sku, a]));

      const inventory = await loadBundleInventory(db);

      // Assemble result
      return filteredBundles.map(bundle => {
        const items = allItems
          .filter(i => i.bundleId === bundle.id)
          .map(item => ({
            ...item,
            article: withBundleStock(articleMap.get(item.articleSku), inventory, item.quantity),
          }));

        // Calculate base price (sum of non-free items at full price)
        const basePrice = items
          .filter(i => !i.isFreeGift)
          .reduce((sum, item) => {
            const price = parseFloat(item.article?.sellingPrice ?? "0");
            return sum + price * item.quantity;
          }, 0);

        const discountMultiplier = 1 - parseFloat(bundle.discountPercent ?? "0") / 100;
        const discountedPrice = basePrice * discountMultiplier;

        return {
          ...bundle,
          items,
          basePrice: Math.round(basePrice * 100) / 100,
          discountedPrice: Math.round(discountedPrice * 100) / 100,
          savings: Math.round((basePrice - discountedPrice) * 100) / 100,
        };
      });
      } catch (error) {
        void notifyBundleFailure(error);
        throw error;
      }
    }),

  /**
   * PUBLIC: Get a single bundle by slug with full details
   */
  getBySlug: publicProcedure
    .input(z.object({ slug: z.string() }))
    .query(async ({ input }) => {
      const db = await getDb();
      if (!db) return null;

      const [bundle] = await db
        .select()
        .from(bundles)
        .where(eq(bundles.slug, input.slug))
        .limit(1);

      if (!bundle) return null;

      const items = await db
        .select()
        .from(bundleItems)
        .where(eq(bundleItems.bundleId, bundle.id))
        .orderBy(asc(bundleItems.sortOrder));

      const skus = items.map(i => i.articleSku);
      const articleDetails = skus.length > 0
        ? await db
          .select()
          .from(articles)
          .where(sql`${articles.sku} = ANY(ARRAY[${sql.join(skus.map(s => sql`${s}`), sql`, `)}])`)
        : [];

      const articleMap = new Map(articleDetails.map(a => [a.sku, a]));

      const inventory = await loadBundleInventory(db);
      const enrichedItems = items.map(item => ({
        ...item,
        article: withBundleStock(articleMap.get(item.articleSku), inventory, item.quantity),
      }));

      const basePrice = enrichedItems
        .filter(i => !i.isFreeGift)
        .reduce((sum, item) => {
          const price = parseFloat(item.article?.sellingPrice ?? "0");
          return sum + price * item.quantity;
        }, 0);

      const discountMultiplier = 1 - parseFloat(bundle.discountPercent ?? "0") / 100;
      const discountedPrice = basePrice * discountMultiplier;

      return {
        ...bundle,
        items: enrichedItems,
        basePrice: Math.round(basePrice * 100) / 100,
        discountedPrice: Math.round(discountedPrice * 100) / 100,
        savings: Math.round((basePrice - discountedPrice) * 100) / 100,
      };
    }),

  /**
   * PUBLIC: Get available pen colors (check stock)
   * Returns only pens that are in stock
   */
  getPenOptions: publicProcedure.query(async () => {
    const db = await getDb();
    if (!db) return [];

    const penSkus = ['PEN-BLAU', 'PEN-LILA', 'PEN-ROSA', 'PEN-GOLD'];
    const pens = await db
      .select({
        sku: articles.sku,
        name: articles.name,
        sellingPrice: articles.sellingPrice,
        stock: articles.stock,
        mockupImageUrl: articles.mockupImageUrl,
      })
      .from(articles)
      .where(sql`${articles.sku} = ANY(ARRAY[${sql.join(penSkus.map(s => sql`${s}`), sql`, `)}])`);

    return pens
      .filter(p => (p.stock ?? 0) > 0)
      .map(p => ({
        sku: p.sku,
        name: p.name,
        price: parseFloat(p.sellingPrice ?? "39"),
        stock: p.stock ?? 0,
        color: p.sku.replace('PEN-', '').toLowerCase(), // blau, lila, rosa, gold
        imageUrl: p.mockupImageUrl ?? null,
      }));
  }),

  /**
   * ADMIN: Update bundle (image, active status, description)
   */
  update: adminProcedure
    .input(z.object({
      id: z.number(),
      imageUrl: z.string().optional(),
      isActive: z.boolean().optional(),
      description: z.string().optional(),
      tagline: z.string().optional(),
    }))
    .mutation(async ({ input }) => {
      const db = await getDb();
      if (!db) throw new Error("DB not available");

      const updateData: Record<string, unknown> = {};
      if (input.imageUrl !== undefined) updateData.imageUrl = input.imageUrl;
      if (input.isActive !== undefined) updateData.isActive = input.isActive;
      if (input.description !== undefined) updateData.description = input.description;
      if (input.tagline !== undefined) updateData.tagline = input.tagline;

      await db.update(bundles).set(updateData).where(eq(bundles.id, input.id));
      return { success: true };
    }),
});
