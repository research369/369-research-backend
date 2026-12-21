import { compactLotUrl, lotTokenFromCode } from "./compactLotQr.js";
import { qrMedia, isQrShort } from "./productQrMedia.js";
import { channelId, channelLinks } from "./productQrChannels.js";
import { resolveProductQr, scannedProductToken } from "./productQrScan.js";
import { defaultProductQrVideos, withDefaultProductQrVideos } from "./productQrVideos.js";
import { Router, static as serveStatic } from "express";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { escapeHtml, fieldsSchema, labCard, selectCard, cardLabels } from "./productQrCard.js";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { Readable } from "node:stream";
import QRCode from "qrcode";
import { z } from "zod";
import { adminProcedure, productManagerProcedure, router } from "./trpc.js";
import { qrLotProcedures } from "./productQrLotRouter.js";
import { lotDirectoryProcedures } from "./lotDirectory.js";
import { getPool } from "./db.js";
import { createOpaqueToken, QR_PUBLIC_BASE_URL } from "./qrCampaignService.js";
import { deleteProductQrDocument, getProductQrDocument, MAX_DOCUMENT_BYTES, putProductQrDocument } from "./productQrDocumentStore.js";

const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{8,80}$/);

function wawiIdentity(name: string, storedName?: string | null, storedStrength?: string | null) {
  const source = String(storedName || name || "").trim();
  if (storedStrength) return { displayName: source, strength: String(storedStrength).trim() };
  const match = source.match(/^(.*?)(?:\s*\(\s*|\s+)(\d+(?:[.,]\d+)?\s*(?:mg|mcg|µg|g|i\.?u\.?|ml))\s*\)?$/i);
  if (!match) return { displayName: source, strength: "" };
  return { displayName: match[1].replace(/\s*[·|]\s*$/, "").trim(), strength: match[2].replace(/\s+/g, " ").trim() };
}

function optionalSection(title: string, value: unknown): string {
  const text = String(value ?? "").trim();
  if (!text) return "";
  return `<section class="content-section"><h2>${escapeHtml(title)}</h2><p>${escapeHtml(text)}</p></section>`;
}

function safeVideoEmbedUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim() || value.length > 2048) return null;
  try {
    if (isQrShort(value.trim())) return value.trim();
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    const host = url.hostname.toLowerCase();
    const youtubeIdPattern = /^[A-Za-z0-9_-]{11}$/;
    if (host === "youtu.be") {
      const id = url.pathname.split("/").filter(Boolean)[0] || "";
      return youtubeIdPattern.test(id) ? `https://www.youtube-nocookie.com/embed/${id}` : null;
    }
    if (["youtube.com", "www.youtube.com", "m.youtube.com"].includes(host)) {
      const match = url.pathname.match(/^\/(?:embed|shorts|live)\/([A-Za-z0-9_-]{11})(?:\/|$)/);
      const id = url.pathname === "/watch" ? url.searchParams.get("v") || "" : match?.[1] || "";
      return youtubeIdPattern.test(id) ? `https://www.youtube-nocookie.com/embed/${id}` : null;
    }
    if (["youtube-nocookie.com", "www.youtube-nocookie.com"].includes(host)) {
      const match = url.pathname.match(/^\/embed\/([A-Za-z0-9_-]{11})(?:\/|$)/);
      return match ? `https://www.youtube-nocookie.com/embed/${match[1]}` : null;
    }
    if (["vimeo.com", "www.vimeo.com"].includes(host)) {
      const match = url.pathname.match(/(?:^|\/)(\d{1,20})(?:\/([A-Za-z0-9]+))?\/?$/);
      const id = match?.[1] || "";
      const privacyHash = url.searchParams.get("h") || match?.[2] || "";
      if (!/^\d{1,20}$/.test(id) || (privacyHash && !/^[A-Za-z0-9]+$/.test(privacyHash))) return null;
      return `https://player.vimeo.com/video/${id}${privacyHash ? `?h=${encodeURIComponent(privacyHash)}` : ""}`;
    }
    if (host === "player.vimeo.com") {
      const match = url.pathname.match(/^\/video\/(\d{1,20})(?:\/([A-Za-z0-9]+))?\/?$/);
      const privacyHash = url.searchParams.get("h") || match?.[2] || "";
      if (!match || (privacyHash && !/^[A-Za-z0-9]+$/.test(privacyHash))) return null;
      return `https://player.vimeo.com/video/${match[1]}${privacyHash ? `?h=${encodeURIComponent(privacyHash)}` : ""}`;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeVideoEntries(value: unknown): Array<{ title: string; url: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const title = typeof (entry as Record<string, unknown>).title === "string" ? (entry as Record<string, string>).title.trim() : "";
    const url = typeof (entry as Record<string, unknown>).url === "string" ? (entry as Record<string, string>).url.trim() : "";
    return title && safeVideoEmbedUrl(url) ? [{ title, url }] : [];
  });
}

const documentMimeTypes = new Set(["application/pdf", "image/jpeg", "image/png"]);
function safeDocumentFilename(value: string): string {
  const file = basename(value).replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return (file || "Dokument").slice(0, 255);
}

function validateDocumentBytes(bytes: Buffer, contentType: string): boolean {
  if (contentType === "application/pdf") return bytes.subarray(0, 5).toString("ascii") === "%PDF-";
  if (contentType === "image/png") return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (contentType === "image/jpeg") return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  return false;
}

const cardAssets = fileURLToPath(new URL("./assets/qr-card/", import.meta.url));
const cardCss = readFileSync(new URL("./assets/qr-card/card.css", import.meta.url), "utf8");

function renderProductCard(input: {
  hiddenChannels: z.infer<typeof channelId>[];
  articleName: string;
  strength?: string | null;
  fields: z.infer<typeof fieldsSchema>;
  batchNumber?: string | null;
  protocolText?: string | null;
  productNote?: string | null;
  videos?: Array<{ title: string; url: string }>;
  documents?: Array<{ id: string; title: string; url: string }>;
  recommendations?: Array<{ id: string; name: string }>;
}): string {
  const name = escapeHtml(input.articleName);
  const strength = String(input.strength ?? "").trim();
  const batch = String(input.batchNumber ?? "").trim();
  const detail = optionalSection("Protokoll:", input.protocolText);
  const note = optionalSection("Ergänzung zum Produkt", input.productNote);
  const videos = (input.videos || []).flatMap((video) => {
    const title = String(video.title || "").trim();
    const embedUrl = safeVideoEmbedUrl(video.url);
    if (title && embedUrl && isQrShort(embedUrl)) {
      const path = new URL(embedUrl).pathname;
      return ['<section class="video-section"><h2>' + escapeHtml(title) + '</h2><video class="qr-short" controls playsinline preload="none" aria-label="' + escapeHtml(title) + '" poster="' + path.slice(0, -4) + '.jpg" src="' + path + '"></video></section>'];
    }
    return title && embedUrl
      ? [`<section class="video-section"><h2>${escapeHtml(title)}</h2><div class="video-frame"><iframe title="${escapeHtml(title)}" src="${escapeHtml(embedUrl)}" loading="lazy" referrerpolicy="strict-origin-when-cross-origin" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen></iframe></div></section>`]
      : [];
  }).join("");
  const documents = (input.documents || []).length
    ? `<section class="content-section"><h2>Dokumente</h2><ul>${input.documents!.map((document) => `<li><a href="${escapeHtml(document.url)}">${escapeHtml(document.title)}</a></li>`).join("")}</ul></section>`
    : "";
  const recommendations = (input.recommendations || []).slice(0, 3);
  const recommendationsHtml = recommendations.length
    ? `<section class="content-section"><h2>Passende Produkte</h2><ul>${recommendations.map((item) => `<li><a href="https://www.369research.eu/product/${encodeURIComponent(item.id)}">${escapeHtml(item.name)}</a></li>`).join("")}</ul></section>`
    : "";

  return `<!doctype html>
<html lang="de">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>${name}</title>
  <style>${cardCss}</style>
</head>
<body><main>
  ${labCard(input.articleName, strength, batch, input.fields, "/i/assets")}
  ${channelLinks(input.hiddenChannels)}
  <div class="content">${detail}${note}${videos}${documents}${recommendationsHtml}</div>
</main></body></html>`;
}

export const productQrPublicRouter = Router();
productQrPublicRouter.use("/i/media", qrMedia);
productQrPublicRouter.use("/i/assets", serveStatic(cardAssets, { index: false, maxAge: "1h", setHeaders: res => res.setHeader("Access-Control-Allow-Origin", "*") }));

productQrPublicRouter.get("/i/:token/documents/:documentId", async (req, res) => {
  const token = tokenSchema.safeParse(req.params.token);
  const documentId = z.string().uuid().safeParse(req.params.documentId);
  if (!token.success || !documentId.success) return res.status(404).send("Dokument nicht gefunden");
  const pool = await getPool();
  if (!pool) return res.status(503).send("Dokument derzeit nicht verfügbar");

  try {
    const result = await pool.query(
      `SELECT d.object_key, d.content_type, d.original_filename
         FROM product_qr_tokens t
         JOIN articles a ON a.id = t.article_id AND a.is_active = 1
         JOIN product_qr_documents d ON d.id = $2 AND d.article_id = t.article_id
          AND d.is_active = TRUE AND d.is_public = TRUE
          AND (d.batch_id IS NULL OR d.batch_id = t.batch_id)
         LEFT JOIN batches b ON b.id = d.batch_id AND b.article_id = d.article_id
        WHERE t.token = $1 AND t.is_active = TRUE
          AND (d.batch_id IS NULL OR b.id IS NOT NULL AND b.is_active = 1)
        LIMIT 1`,
      [token.data, documentId.data],
    );
    if (result.rows.length === 0) return res.status(404).send("Dokument nicht gefunden");
    const row = result.rows[0];
    const object = await getProductQrDocument(row.object_key);
    if (!object.Body) return res.status(404).send("Dokument nicht gefunden");
    res.set({
      "Cache-Control": "no-store",
      "Content-Type": row.content_type,
      "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(row.original_filename)}`,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
    });
    if (object.Body instanceof Readable) {
      object.Body.on("error", (error) => {
        console.error("[Product QR] Document stream failed", error instanceof Error ? error.name : "unknown");
        if (!res.headersSent) res.status(503).send("Dokument derzeit nicht verfügbar");
        else res.destroy();
      });
      return object.Body.pipe(res);
    }
    return res.end(Buffer.from(await object.Body.transformToByteArray()));
  } catch (error) {
    console.error("[Product QR] Document retrieval failed", error);
    return res.status(503).send("Dokument derzeit nicht verfügbar");
  }
});

productQrPublicRouter.get("/L/:code", async (req, res) => {
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" });
  try {
    const pool = await getPool();
    if (!pool) return res.sendStatus(503);
    const token = await lotTokenFromCode(pool, req.params.code);
    if (!token) return res.status(404).send("QR-Code nicht gefunden");
    return res.redirect(302, "/i/" + token);
  } catch {
    return res.status(503).send("Information derzeit nicht verfügbar");
  }
});

productQrPublicRouter.get("/i/:token", async (req, res) => {
  const token = tokenSchema.safeParse(req.params.token);
  if (!token.success) return res.status(404).send("QR-Code nicht gefunden");
  const pool = await getPool();
  if (!pool) return res.status(503).send("Information derzeit nicht verfügbar");

  try {
    const result = await pool.query(
      `SELECT COALESCE(p.display_name, a.name) AS article_name,
              t.article_id, a.name AS inventory_name, a.category, a.categories, a.beauty_data, p.card_fields,
              p.strength_label, p.hidden_channels,
              p.protocol_text,
              p.product_note,
              p.video_entries,
              p.recommended_shop_product_ids,
              t.batch_id,
              CASE WHEN b.article_id = t.article_id THEN b.batch_number ELSE NULL END AS batch_number
         FROM product_qr_tokens t
         JOIN articles a ON a.id = t.article_id AND a.is_active = 1
         LEFT JOIN product_qr_pages p ON p.article_id = t.article_id
         LEFT JOIN batches b ON b.id = t.batch_id AND b.article_id = t.article_id AND b.is_active = 1
        WHERE t.token = $1 AND t.is_active = TRUE
        LIMIT 1`,
      [token.data],
    );
    if (result.rows.length === 0) return res.status(404).send("QR-Code nicht gefunden");

    const row = result.rows[0];
    const recommendationIds = Array.isArray(row.recommended_shop_product_ids)
      ? row.recommended_shop_product_ids.filter((id: unknown): id is string => typeof id === "string").slice(0, 3)
      : [];
    const recommendationRows = recommendationIds.length
      ? await pool.query(
          `SELECT DISTINCT ON (shop_product_id) shop_product_id, name
             FROM articles
            WHERE shop_product_id = ANY($1::text[]) AND is_active = 1 AND shop_visible = 1
            ORDER BY shop_product_id, updated_at DESC`,
          [recommendationIds],
        )
      : { rows: [] as Array<{ shop_product_id: string; name: string }> };
    const recommendationNames = new Map<string, string>(recommendationRows.rows.map((item: any) => [item.shop_product_id, item.name]));
    const documentRows = await pool.query(
      `SELECT d.id, d.title
         FROM product_qr_documents d
         LEFT JOIN batches b ON b.id = d.batch_id AND b.article_id = d.article_id
        WHERE d.article_id = $1 AND d.is_active = TRUE AND d.is_public = TRUE
          AND (d.batch_id IS NULL OR d.batch_id = $2 AND b.is_active = 1)
        ORDER BY d.created_at, d.id`,
      [row.article_id, row.batch_id],
    );
    res.set({
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; media-src 'self'; frame-src https://www.youtube-nocookie.com https://player.vimeo.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "X-Robots-Tag": "noindex, nofollow",
    });
    const selected = selectCard(row.inventory_name, row.category ?? "", row.card_fields, row.protocol_text || "", row.product_note || "");
    return res.status(200).type("html").send(renderProductCard({
      fields: selected.fields,
      articleName: wawiIdentity(row.article_name, row.display_name, row.strength_label).displayName,
      strength: wawiIdentity(row.article_name, row.display_name, row.strength_label).strength,
      batchNumber: row.batch_number,
      hiddenChannels: row.hidden_channels ?? [],
      protocolText: selected.showOriginal ? row.protocol_text : "",
      productNote: selected.showOriginal ? row.product_note : "",
      videos: withDefaultProductQrVideos({ name: row.inventory_name, category: row.category, categories: row.categories, beautyData: row.beauty_data }, normalizeVideoEntries(row.video_entries)),
      documents: documentRows.rows.map((document: any) => ({
        id: document.id,
        title: document.title,
        url: `/i/${encodeURIComponent(token.data)}/documents/${encodeURIComponent(document.id)}`,
      })),
      recommendations: recommendationIds.flatMap((id: string) => {
        const name = recommendationNames.get(id);
        return typeof name === "string" ? [{ id, name }] : [];
      }),
    }));
  } catch (error) {
    console.error("[Product QR] Page lookup failed", error);
    return res.status(503).send("Information derzeit nicht verfügbar");
  }
});

export const productQrAdminRouter = router({
  inspectLabel: adminProcedure.input(z.object({ scan: z.string().trim().min(1).max(500) })).query(async ({input}) => {
    const pool = await getPool();
    if (!pool) throw new Error("Database not available");
    const token = await scannedProductToken(pool, input.scan);
    return token ? resolveProductQr(pool, token) : null;
  }),
  ...qrLotProcedures,
  ...lotDirectoryProcedures,
  page: productManagerProcedure
    .input(z.object({ articleId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const result = await pool.query(
        `SELECT a.id AS article_id, COALESCE(p.display_name, a.name) AS article_name,
                p.strength_label, a.is_active, a.name AS inventory_name, a.category, a.categories, a.beauty_data, p.card_fields, p.hidden_channels, p.xmin::text AS page_version,
                p.protocol_text, p.product_note, p.video_entries, p.recommended_shop_product_ids,
                p.updated_at, p.updated_by,
                (SELECT COUNT(*)::int FROM product_qr_tokens t WHERE t.article_id = a.id) AS token_count
           FROM articles a
           LEFT JOIN product_qr_pages p ON p.article_id = a.id
          WHERE a.id = $1 LIMIT 1`,
        [input.articleId],
      );
      if (result.rows.length === 0) throw new Error("Artikel nicht gefunden");
      const row = result.rows[0];
      const documents = await pool.query(
        `SELECT id, batch_id, title, original_filename, content_type, size_bytes, is_public, is_active, created_at
           FROM product_qr_documents
          WHERE article_id = $1 AND is_active = TRUE
          ORDER BY created_at DESC, id`,
        [input.articleId],
      );
      const identity = wawiIdentity(row.article_name, row.display_name, row.strength_label);
      const selected = selectCard(row.inventory_name, row.category ?? "", row.card_fields, row.protocol_text || "", row.product_note || "");
      return {
        card: {
          fields: selected.fields,
          inputs: selected.available.map(key => ({ key, label: cardLabels[key] })),
          showOriginal: selected.showOriginal,
          version: row.page_version || "",
          template: `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${cardCss.replaceAll("/i/assets/", QR_PUBLIC_BASE_URL + "/i/assets/")}body{padding:0;background:transparent}.card{box-shadow:none}</style></head><body><main>${labCard(identity.displayName, identity.strength, "", selected.fields, QR_PUBLIC_BASE_URL + "/i/assets", true)}${channelLinks(row.hidden_channels ?? [], true)}</main></body></html>`,
        },
        articleId: Number(row.article_id),
        hiddenChannels: row.hidden_channels ?? [],
        articleName: identity.displayName,
        strength: identity.strength,
        isActive: Number(row.is_active) === 1,
        protocolText: row.protocol_text || "",
        productNote: row.product_note || "",
        videos: normalizeVideoEntries(row.video_entries),
        defaultVideos: defaultProductQrVideos({ name: row.inventory_name, category: row.category, categories: row.categories, beautyData: row.beauty_data }),
        documents: documents.rows.map((document: any) => ({
          id: document.id,
          batchId: document.batch_id == null ? null : Number(document.batch_id),
          title: document.title,
          originalFilename: document.original_filename,
          contentType: document.content_type,
          sizeBytes: Number(document.size_bytes),
          isPublic: document.is_public === true,
          createdAt: document.created_at,
        })),
        recommendedShopProductIds: Array.isArray(row.recommended_shop_product_ids) ? row.recommended_shop_product_ids : [],
        tokenCount: Number(row.token_count || 0),
        updatedAt: row.updated_at || null,
        updatedBy: row.updated_by || null,
      };
    }),

  uploadDocuments: productManagerProcedure
    .input(z.object({
      articleId: z.number().int().positive(),
      files: z.array(z.object({
        title: z.string().trim().min(1).max(240),
        filename: z.string().trim().min(1).max(1024),
        contentType: z.enum(["application/pdf", "image/jpeg", "image/png"]),
        base64: z.string().min(1).max(11_184_812),
      }).strict()).min(1).max(3),
    }))
    .mutation(async ({ input, ctx }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const article = await pool.query("SELECT id FROM articles WHERE id = $1 LIMIT 1", [input.articleId]);
      if (article.rows.length === 0) throw new Error("Artikel nicht gefunden");
      const uploaded: Array<{ id: string; batchId: number | null; title: string; originalFilename: string; contentType: "application/pdf" | "image/jpeg" | "image/png"; sizeBytes: number; isPublic: boolean; createdAt: unknown }> = [];
      const failed: Array<{ filename: string; reason: string }> = [];
      for (const file of input.files) {
        const bytes = Buffer.from(file.base64, "base64");
        if (bytes.length === 0 || bytes.length > MAX_DOCUMENT_BYTES || bytes.toString("base64") !== file.base64) {
          failed.push({ filename: safeDocumentFilename(file.filename), reason: "Datei ist leer, zu groß oder ungültig kodiert" });
          continue;
        }
        if (!documentMimeTypes.has(file.contentType) || !validateDocumentBytes(bytes, file.contentType)) {
          failed.push({ filename: safeDocumentFilename(file.filename), reason: "Nur gültige PDF-, JPEG- oder PNG-Dateien sind erlaubt" });
          continue;
        }
        const id = randomUUID();
        const extension = file.contentType === "application/pdf" ? "pdf" : file.contentType === "image/jpeg" ? "jpg" : "png";
        const objectKey = `product-qr/${input.articleId}/${id}.${extension}`;
        try {
          await putProductQrDocument(objectKey, bytes, file.contentType);
          const inserted = await pool.query(
            `INSERT INTO product_qr_documents
              (id, article_id, title, original_filename, object_key, content_type, size_bytes, is_public, created_by, updated_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, $8, $8)
             RETURNING id, batch_id, title, original_filename, content_type, size_bytes, is_public, created_at`,
            [id, input.articleId, file.title, safeDocumentFilename(file.filename), objectKey, file.contentType, bytes.length, ctx.user?.username || "product_manager"],
          );
          const row = inserted.rows[0];
          uploaded.push({
            id: row.id,
            batchId: null,
            title: row.title,
            originalFilename: row.original_filename,
            contentType: row.content_type,
            sizeBytes: Number(row.size_bytes),
            isPublic: row.is_public === true,
            createdAt: row.created_at,
          });
        } catch {
          await deleteProductQrDocument(objectKey).catch(() => undefined);
          failed.push({ filename: safeDocumentFilename(file.filename), reason: "Datei konnte nicht gespeichert werden" });
        }
      }
      return { uploaded, failed };
    }),

  updateDocument: productManagerProcedure
    .input(z.object({
      articleId: z.number().int().positive(),
      id: z.string().uuid(),
      title: z.string().trim().min(1).max(240),
      batchId: z.number().int().positive().nullable(),
      isPublic: z.boolean(),
    }))
    .mutation(async ({ input, ctx }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      if (input.batchId != null) {
        const batch = await pool.query("SELECT id FROM batches WHERE id = $1 AND article_id = $2 AND is_active = 1 LIMIT 1", [input.batchId, input.articleId]);
        if (batch.rows.length === 0) throw new Error("Charge gehört nicht zu diesem Artikel oder ist nicht aktiv");
      }
      const result = await pool.query(
        `UPDATE product_qr_documents
            SET title = $3, batch_id = $4, is_public = $5, updated_at = NOW(), updated_by = $6
          WHERE id = $1 AND article_id = $2 AND is_active = TRUE
          RETURNING id`,
        [input.id, input.articleId, input.title, input.batchId, input.isPublic, ctx.user?.username || "product_manager"],
      );
      if (result.rows.length === 0) throw new Error("QR-Dokument nicht gefunden");
      return { success: true };
    }),

  savePage: productManagerProcedure
    .input(z.object({
      articleId: z.number().int().positive(),
      hiddenChannels: z.array(channelId).max(2).optional(),
      card: z.object({ fields: fieldsSchema, version: z.string().max(32) }).optional(),
      protocolText: z.string().max(20000),
      productNote: z.string().max(20000),
      videos: z.array(z.object({
        title: z.string().trim().min(1).max(160),
        url: z.string().trim().min(1).max(2048).refine((value) => safeVideoEmbedUrl(value) !== null, "Gültige YouTube-, Vimeo- oder 369-Video-URL erforderlich"),
      }).strict()).max(20).optional(),
      recommendedShopProductIds: z.array(z.string().trim().min(1).max(120)).max(3),
    }))
    .mutation(async ({ input, ctx }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const article = await pool.query("SELECT id,name,category FROM articles WHERE id = $1 LIMIT 1", [input.articleId]);
      if (article.rows.length === 0) throw new Error("Artikel nicht gefunden");
      const uniqueIds = [...new Set(input.recommendedShopProductIds)];
      if (uniqueIds.length !== input.recommendedShopProductIds.length) throw new Error("Shop-Produkte dürfen nicht doppelt ausgewählt werden");
      if (uniqueIds.length) {
        const shopProducts = await pool.query(
          `SELECT DISTINCT shop_product_id FROM articles
            WHERE shop_product_id = ANY($1::text[]) AND is_active = 1 AND shop_visible = 1`,
          [uniqueIds],
        );
        if (shopProducts.rows.length !== uniqueIds.length) throw new Error("Mindestens ein ausgewähltes Shop-Produkt ist nicht mehr verfügbar");
      }
      const structured = input.card
        ? selectCard(article.rows[0].name, article.rows[0].category ?? "", input.card.fields, "", "").fields
        : null;
      const saved = await pool.query(
        `INSERT INTO product_qr_pages AS current_page
          (article_id, protocol_text, product_note, video_entries, recommended_shop_product_ids, updated_by, card_fields, hidden_channels)
         VALUES ($1, $2, $3, COALESCE($4::jsonb, '[]'::jsonb), $5::jsonb, $6, $7::jsonb, COALESCE($9::text[], '{}'::text[]))
         ON CONFLICT (article_id) DO UPDATE SET
           protocol_text = EXCLUDED.protocol_text,
           product_note = EXCLUDED.product_note,
           video_entries = CASE WHEN $4::jsonb IS NULL THEN current_page.video_entries ELSE EXCLUDED.video_entries END,
           recommended_shop_product_ids = EXCLUDED.recommended_shop_product_ids,
           hidden_channels = COALESCE($9::text[], current_page.hidden_channels),
           card_fields = COALESCE(EXCLUDED.card_fields, current_page.card_fields),
           updated_at = NOW(), updated_by = EXCLUDED.updated_by
         WHERE $8::text IS NULL OR current_page.xmin::text = $8`,
        [input.articleId, input.protocolText, input.productNote, input.videos === undefined ? null : JSON.stringify(input.videos), JSON.stringify(input.recommendedShopProductIds), ctx.user?.username || "product_manager",
          structured === null ? null : JSON.stringify(structured), input.card?.version ?? null, input.hiddenChannels ? [...new Set(input.hiddenChannels)] : null],
      );
      if (!saved.rowCount) throw new Error("Die QR-Karte wurde inzwischen geändert. Bitte erneut öffnen und die Änderungen vergleichen.");
      return { success: true };
    }),

  generateTokens: adminProcedure
    .input(z.object({
      articleId: z.number().int().positive(),
      // Older WaWi clients send a print quantity. It never determines the token count.
      count: z.number().int().min(1).max(1000).optional(),
      batchId: z.number().int().positive().nullable().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      if (!input.batchId) throw new Error("Bitte zuerst eine Charge für den Eigendruck auswählen.");
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const identity = [input.articleId, input.batchId];
        const batch = await client.query(
          `SELECT b.id FROM batches b JOIN articles a ON a.id = b.article_id
            WHERE a.id = $1 AND b.id = $2 AND a.is_active = 1 AND b.is_active = 1
            FOR UPDATE OF b FOR SHARE OF a`, identity);
        if (!batch.rowCount) throw new Error("Charge und aktive Artikelvariante passen nicht zusammen.");
        const existing = await client.query(
          "SELECT token, is_active FROM product_qr_tokens WHERE article_id = $1 AND batch_id = $2 AND is_lot_label", identity);
        let token = existing.rows[0]?.token;
        if (token && !existing.rows[0].is_active) throw new Error("Der Chargen-QR ist deaktiviert.");
        if (!token) {
          token = createOpaqueToken();
          await client.query(
            `INSERT INTO product_qr_tokens (article_id, batch_id, token, updated_by, is_lot_label)
             VALUES ($1, $2, $3, $4, TRUE)`, [...identity, token, ctx.user.username || "admin"]);
        }
        await client.query("COMMIT");
        return { count: existing.rowCount ? 0 : 1, urls: [`${QR_PUBLIC_BASE_URL}/i/${token}`] };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }),

  tokens: adminProcedure
    .input(z.object({
      articleId: z.number().int().positive(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(100).default(50),
    }))
    .query(async ({ input }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const result = await pool.query(
        `SELECT t.token, t.serial_code, t.batch_id, b.batch_number, t.is_active, t.is_lot_label, t.created_at
           FROM product_qr_tokens t
           LEFT JOIN batches b ON b.id = t.batch_id AND b.article_id = t.article_id
          WHERE t.article_id = $1
          ORDER BY t.created_at DESC, t.token ASC
          LIMIT $2 OFFSET $3`,
        [input.articleId, input.limit, input.offset],
      );
      return result.rows.map((row) => ({
        token: row.token,
        url: `${QR_PUBLIC_BASE_URL}/i/${row.token}`,
        serialCode: row.serial_code || null,
        isLotLabel: row.is_lot_label === true,
        batchId: row.batch_id == null ? null : Number(row.batch_id),
        batchNumber: row.batch_number || null,
        isActive: row.is_active === true,
        createdAt: row.created_at,
      }));
    }),

  batches: adminProcedure
    .input(z.object({ articleId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const result = await pool.query(
        `SELECT b.id, b.batch_number, b.supplier_name, o.supplier_lot FROM batches b
          LEFT JOIN product_lot_origins o ON o.batch_id=b.id
          WHERE article_id = $1 AND is_active = 1
          ORDER BY created_at DESC, id DESC`,
        [input.articleId],
      );
      return result.rows.map((row) => ({ id: Number(row.id), batchNumber: String(row.batch_number), supplierName: row.supplier_name || "", supplierLot: row.supplier_lot || "" }));
    }),

  importTokens: adminProcedure
    .input(z.object({
      entries: z.array(z.object({
        qrUrl: z.string().url().max(500),
        articleId: z.number().int().positive(),
        serialCode: z.string().trim().min(1).max(200).nullable().optional(),
      }).strict()).min(1).max(14650),
    }))
    .mutation(async ({ input, ctx }) => {
      const prepared = input.entries.map((entry) => {
        let parsed: URL;
        try { parsed = new URL(entry.qrUrl); } catch { throw new Error("Eine QR-URL ist ungültig"); }
        const match = parsed.pathname.match(/^\/i\/([A-Za-z0-9_-]{8,80})$/);
        if (
          parsed.origin !== new URL(QR_PUBLIC_BASE_URL).origin ||
          parsed.username || parsed.password ||
          !match || parsed.search || parsed.hash ||
          `${parsed.origin}${parsed.pathname}` !== `${QR_PUBLIC_BASE_URL}/i/${match?.[1]}`
        ) throw new Error("QR-URLs müssen exakt dem bestehenden /i/<token>-Format entsprechen");
        return { token: match[1], articleId: entry.articleId, serialCode: entry.serialCode || null };
      });
      const tokens = prepared.map((entry) => entry.token);
      const serials = prepared.flatMap((entry) => entry.serialCode ? [entry.serialCode] : []);
      if (new Set(tokens).size !== tokens.length) throw new Error("Die Importdatei enthält doppelte QR-Tokens");
      if (new Set(serials).size !== serials.length) throw new Error("Die Importdatei enthält doppelte Seriencodes");

      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const articleIds = [...new Set(prepared.map((entry) => entry.articleId))];
        const articles = await client.query(
          "SELECT id, is_active FROM articles WHERE id = ANY($1::int[]) FOR SHARE",
          [articleIds],
        );
        const activeIds = new Set(articles.rows.filter((row) => Number(row.is_active) === 1).map((row) => Number(row.id)));
        const invalidIds = articleIds.filter((id) => !activeIds.has(id));
        if (invalidIds.length) throw new Error(`Artikel fehlen oder sind inaktiv: ${invalidIds.join(", ")}`);

        const existing = await client.query(
          "SELECT token, article_id, serial_code FROM product_qr_tokens WHERE token = ANY($1::varchar[]) FOR UPDATE",
          [tokens],
        );
        const existingByToken = new Map<string, { articleId: number; serialCode: string | null }>(
          existing.rows.map((row) => [row.token, { articleId: Number(row.article_id), serialCode: row.serial_code || null }]),
        );
        for (const entry of prepared) {
          const current = existingByToken.get(entry.token);
          if (current && (current.articleId !== entry.articleId || (entry.serialCode && current.serialCode !== entry.serialCode))) {
            throw new Error(`QR-Token ${entry.token} ist bereits anders zugeordnet; der Import wurde vollständig abgebrochen`);
          }
        }

        const inserted = await client.query(
          `INSERT INTO product_qr_tokens (token, article_id, serial_code, updated_by)
           SELECT u.token, u.article_id, u.serial_code, $4
             FROM UNNEST($1::varchar[], $2::int[], $3::varchar[]) AS u(token, article_id, serial_code)
           ON CONFLICT (token) DO NOTHING
           RETURNING token`,
          [
            prepared.map((entry) => entry.token),
            prepared.map((entry) => entry.articleId),
            prepared.map((entry) => entry.serialCode),
            ctx.user?.username || "admin",
          ],
        );
        await client.query("COMMIT");
        return { imported: inserted.rows.length, alreadyPresent: prepared.length - inserted.rows.length, total: prepared.length };
      } catch (error: any) {
        await client.query("ROLLBACK");
        if (error?.code === "23505") throw new Error("Ein Seriencode ist bereits einem anderen QR-Token zugeordnet; der Import wurde abgebrochen");
        throw error;
      } finally {
        client.release();
      }
    }),

  qrAsset: adminProcedure
    .input(z.object({ token: tokenSchema, compactLot: z.boolean().optional() }))
    .query(async ({ input }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const result = await pool.query("SELECT token FROM product_qr_tokens WHERE token = $1 AND is_active = TRUE LIMIT 1", [input.token]);
      if (result.rows.length === 0) throw new Error("QR-Token nicht gefunden");
      if (input.compactLot) {
        const dynamicUrl = compactLotUrl(input.token);
        if (await scannedProductToken(pool, dynamicUrl) !== input.token)
          throw new Error("Chargen-QR nicht eindeutig oder inaktiv");
        const pngDataUrl = await QRCode.toDataURL([{ data: dynamicUrl, mode: "alphanumeric" }],
          { version: 2, errorCorrectionLevel: "L", margin: 4, scale: 4 });
        return { dynamicUrl, pngDataUrl };
      }
      const dynamicUrl = `${QR_PUBLIC_BASE_URL}/i/${result.rows[0].token}`;
      const pngDataUrl = await QRCode.toDataURL(dynamicUrl, { width: 900, margin: 2, errorCorrectionLevel: "M" });
      return { dynamicUrl, pngDataUrl };
    }),

  bindToken: adminProcedure
    .input(z.object({
      token: tokenSchema,
      articleId: z.number().int().positive(),
      serialCode: z.string().trim().max(200).optional().nullable(),
      batchId: z.number().int().positive().optional().nullable(),
    }))
    .mutation(async ({ input, ctx }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const article = await client.query("SELECT id FROM articles WHERE id = $1 LIMIT 1 FOR SHARE", [input.articleId]);
        if (article.rows.length === 0) throw new Error("Artikel nicht gefunden");
        if (input.batchId != null) {
          const batch = await client.query("SELECT id FROM batches WHERE id = $1 AND article_id = $2 AND is_active = 1 LIMIT 1 FOR SHARE", [input.batchId, input.articleId]);
          if (batch.rows.length === 0) throw new Error("Charge gehört nicht zu diesem Artikel oder ist nicht aktiv");
        }
        await client.query(
          `INSERT INTO product_qr_tokens (token, article_id, batch_id, serial_code, updated_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [input.token, input.articleId, input.batchId ?? null, input.serialCode || null, ctx.user?.username || "admin"],
        );
        await client.query("COMMIT");
        return { success: true };
      } catch (error: any) {
        await client.query("ROLLBACK");
        if (error?.code === "23505") throw new Error("Dieser QR-Token ist bereits vergeben und wurde nicht geändert");
        throw error;
      } finally {
        client.release();
      }
    }),

  assignBatch: adminProcedure
    .input(z.object({ token: tokenSchema, batchId: z.number().int().positive().nullable(), expectedBatchId: z.number().int().positive().nullable().optional() }))
    .mutation(async ({ input, ctx }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const tokenResult = await client.query("SELECT article_id, batch_id, is_lot_label FROM product_qr_tokens WHERE token = $1 FOR UPDATE", [input.token]);
        if (tokenResult.rows.length === 0) throw new Error("QR-Token nicht gefunden");
        if (tokenResult.rows[0].is_lot_label && tokenResult.rows[0].batch_id !== input.batchId) {
          throw new Error("Ein Chargen-QR ist dauerhaft an seine Charge gebunden.");
        }
        if (input.expectedBatchId !== undefined && tokenResult.rows[0].batch_id !== input.expectedBatchId) {
          throw new Error("Die Charge wurde inzwischen geändert. Bitte den Artikel erneut öffnen.");
        }
        const articleId = Number(tokenResult.rows[0].article_id);
        if (input.batchId != null) {
          const batch = await client.query("SELECT id FROM batches WHERE id = $1 AND article_id = $2 AND is_active = 1 LIMIT 1 FOR SHARE", [input.batchId, articleId]);
          if (batch.rows.length === 0) throw new Error("Charge gehört nicht zu diesem Artikel oder ist nicht aktiv");
        }
        await client.query(
          "UPDATE product_qr_tokens SET batch_id = $2, updated_at = NOW(), updated_by = $3 WHERE token = $1",
          [input.token, input.batchId, ctx.user?.username || "admin"],
        );
        await client.query("COMMIT");
        return { success: true };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }),
});
