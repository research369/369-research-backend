import type { MainshopCatalogArticle } from "../server/mainshopCanonicalPricing.js";

export type SyntheticArticle = MainshopCatalogArticle & {
  mockupImageUrl?: string | null;
  labelImageUrl?: string | null;
  nasalSprayImageUrl?: string | null;
};

/** Synthetic only: identifiers, stock and prices are not a real catalog snapshot. */
export function offersFixture(): SyntheticArticle[] {
  const common = { shopProductId: "pt-141", category: "Peptide", categories: ["Peptide"], isActive: 1, shopVisible: 0, salePrice: null, variants: [] };
  return [
    { ...common, id: 5000, sku: "SYNTHETIC-PT141-MASTER", name: "Synthetic PT141 family", shopVisible: 1, stock: 999, sellingPrice: "99", salePrice: "1", mockupImageUrl: "https://assets.example.test/WRONG-family.webp", variants: [
      { dosage: "5 mg", label: "5 mg", price: 20, inventoryArticleId: 5001, sku: "SYNTHETIC-PT141-5MG", stock: 777, imageUrl: "https://assets.example.test/pt141-5.webp" },
      { dosage: "10 mg", label: "10 mg", price: 40, inventoryArticleId: 5002, sku: "SYNTHETIC-PT141-10MG", stock: 777 },
      { dosage: "15 mg", label: "15 mg", price: 60, inventoryArticleId: 5003, sku: "SYNTHETIC-PT141-15MG", isActive: false },
    ] },
    { ...common, id: 5001, sku: "SYNTHETIC-PT141-5MG", name: "Synthetic PT141 (5 mg)", stock: 4, sellingPrice: "21", mockupImageUrl: "https://assets.example.test/inventory-5.webp", nasalSprayImageUrl: "https://assets.example.test/pt141-5-diy.webp" },
    { ...common, id: 5002, sku: "SYNTHETIC-PT141-10MG", name: "Synthetic PT141 (10 mg)", stock: 0, sellingPrice: "41", salePrice: "32", labelImageUrl: "https://assets.example.test/inventory-10-label.webp" },
    { ...common, id: 5003, sku: "SYNTHETIC-PT141-15MG", name: "Synthetic PT141 (15 mg)", stock: 8, sellingPrice: "61", isActive: 0 },
    { ...common, id: 5010, sku: "SYNTHETIC-BAC-10ML", name: "Synthetic BAC Wasser (10 ml)", shopProductId: "bac-wasser", category: "Zubehör", categories: ["Zubehör"], stock: 1, sellingPrice: "5" },
    { ...common, id: 5011, sku: "SYNTHETIC-BAC-3ML", name: "Synthetic BAC Wasser (3 ml)", shopProductId: "bac-wasser-3ml", category: "Zubehör", categories: ["Zubehör"], stock: 100, sellingPrice: "4" },
  ];
}

export const syntheticExpectedOffers = {
  kind: "369-storefront-offers", version: 1, shopProductId: "pt-141", masterArticleId: 5000, complete: true,
  variants: [
    { articleId: 5001, sku: "SYNTHETIC-PT141-5MG", dosage: "5 mg", label: "5 mg", stock: 4, formats: [
      { format: "vial", price: 20, image: "https://assets.example.test/pt141-5.webp", directlyAvailable: true },
      { format: "cartridge", price: 35, image: null, directlyAvailable: true },
      { format: "nasal-diy", price: 27, image: "https://assets.example.test/pt141-5-diy.webp", directlyAvailable: true },
    ] },
    { articleId: 5002, sku: "SYNTHETIC-PT141-10MG", dosage: "10 mg", label: "10 mg", stock: 0, formats: [
      { format: "vial", price: 32, image: "https://assets.example.test/inventory-10-label.webp", directlyAvailable: false },
      { format: "cartridge", price: 47, image: null, directlyAvailable: false },
      { format: "nasal-diy", price: 39, image: null, directlyAvailable: false },
    ] },
  ],
};
