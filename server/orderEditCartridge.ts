import { eq, sql } from "drizzle-orm";
import { articles, orderItems } from "../drizzle/schema.js";
import type { OrderEditInput } from "./orderEditService.js";
import { editItemShape } from "./orderEditValidation.js";
import { isCampaignExcludedForm, isVialForm } from "./freeBacWaterService.js";
import { packSourceFingerprint } from "./packLineIdentity.js";
import { resultRows } from "./priorityOrderIntegrity.js";
import { is369PlugPlayCartridge } from "./peptidpenCommercialProfile.js";
import { articleVariantDosage, findOrderVariantArticles, normalizeVariantDosage } from "./orderItemIdentity.js";

type StoredItem = typeof orderItems.$inferSelect;
type CartridgeEdit = {
  enabled: boolean;
  unchangedVial?: { oldKey: string; sku: string; articleId: number; oldHash: string };
};

/** Resolve a preparation change to the inventory vial. The order editor never books a second article for the cartridge. */
export async function resolveOrderCartridgeEdit(
  tx: any, item: OrderEditInput["items"][number], old?: StoredItem,
): Promise<CartridgeEdit | undefined> {
  const enabled = item.packAsCartridge;
  if (enabled === undefined || enabled === (old?.isPlugPlay === true)) return;
  if (old?.isNasalSpray || old?.isNasalDiySet) throw Error("ORDER_PACK_CARTRIDGE_VIAL_REQUIRED");
  if (!enabled && old && item.articleId && old.articleId && item.articleId !== old.articleId) return { enabled };

  const sameVial = old && editItemShape(old, false) === editItemShape({ ...item, quantity: old.quantity }, false);
  const bindings = sameVial ? resultRows(await tx.execute(sql`
    SELECT ${sql.raw(packSourceFingerprint)} AS source_hash, m.article_id, m.units
    FROM order_items i LEFT JOIN pack_line_articles m ON m.item_id=i.id AND m.source_hash=${sql.raw(packSourceFingerprint)}
    WHERE i.id=${old.id} AND i.order_id=${old.orderId}
  `)) : [];
  const binding = bindings[0];
  if (bindings.length > 1 || (binding?.article_id && (
    binding.units !== old?.quantity || (item.articleId && binding.article_id !== item.articleId)
  ))) throw Error("ORDER_PACK_CARTRIDGE_VIAL_REQUIRED");

  const articleId = item.articleId ?? binding?.article_id;
  if (!articleId) throw Error("ORDER_PACK_CARTRIDGE_VIAL_REQUIRED");
  const [article] = await tx.select().from(articles).where(eq(articles.id, articleId));
  const vial = { ...item, type: "peptide", name: article?.name ?? "" };
  if (!article || article.isActive !== 1 || is369PlugPlayCartridge(article) ||
      /^(accessory|cosmetic|other|nasal|tablet|capsule)$/i.test(item.type) ||
      item.variant?.startsWith("Bundle:") || !isVialForm(vial, article) ||
      isCampaignExcludedForm(vial, article)) throw Error("ORDER_PACK_CARTRIDGE_VIAL_REQUIRED");

  if (enabled) {
    const dosage = normalizeVariantDosage((item.dosage ?? "").replace(",", "."));
    const knownDosage = articleVariantDosage(article);
    if (!dosage || (knownDosage && dosage !== knownDosage)) throw Error("ORDER_PACK_CARTRIDGE_VIAL_REQUIRED");
    if (!knownDosage) {
      const family = article.shopProductId
        ? await tx.select().from(articles).where(eq(articles.shopProductId, article.shopProductId))
        : [article];
      const [variant] = findOrderVariantArticles({ name: article.name, shopProductId: article.sku, dosage }, family);
      if (variant?.id !== article.id) throw Error("ORDER_PACK_CARTRIDGE_VIAL_REQUIRED");
    }
  }

  if (!sameVial || !binding || item.quantity !== old.quantity) return { enabled };
  // Only an unchanged physical line can carry its QR scans into the revised packing list.
  return {
    enabled, unchangedVial: {
      oldKey: `i/${old.id}/${article.id}/${binding.source_hash}/${old.quantity}`,
      sku: article.sku, articleId: article.id, oldHash: binding.source_hash,
    },
  };
}

export async function preserveCartridgeEditScans(tx: any, old: StoredItem, vial: NonNullable<CartridgeEdit["unchangedVial"]>) {
  const newHash = resultRows(await tx.execute(sql`
    SELECT ${sql.raw(packSourceFingerprint)} AS source_hash
    FROM order_items i WHERE i.id=${old.id} AND i.order_id=${old.orderId}
  `))[0].source_hash;
  await tx.execute(sql`
    UPDATE pack_line_articles SET source_hash=${newHash}
    WHERE item_id=${old.id} AND article_id=${vial.articleId} AND source_hash=${vial.oldHash}
  `);
  const newKey = `i/${old.id}/${vial.articleId}/${newHash}/${old.quantity}`;
  await tx.execute(sql`
    UPDATE pack_unit_scans SET line_key=${newKey}
    WHERE order_id=${old.orderId} AND line_key=${vial.oldKey} AND sku=${vial.sku}
  `);
}
