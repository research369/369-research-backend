import { Router } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getPool } from "./db.js";
import { getProductQrDocument } from "./productQrDocumentStore.js";

const mediaBase = "https://q.369research.eu/i/media/";
export const isQrShort = (url: string) => /^https:\/\/q\.369research\.eu\/i\/media\/[a-f0-9]{64}\.mp4$/.test(url);

// Serve only content-addressed, published QR media. No arbitrary bucket keys,
// document access or redirects. Support byte ranges for mobile Safari and seeking.
export const qrMedia = Router();
qrMedia.get("/:file", async (req, res) => {
  const match = /^([a-f0-9]{64})\.(mp4|jpg)$/.exec(req.params.file);
  if (!match) return res.sendStatus(404);
  const range = req.headers.range;
  if (range && !/^bytes=(?:\d{1,15}-\d{0,15}|-\d{1,15})$/.test(range)) return res.sendStatus(416);
  try {
    const pool = await getPool();
    if (!pool) return res.sendStatus(503);
    const enabled = await pool.query(
      "SELECT 1 FROM product_qr_pages p JOIN articles a ON a.id=p.article_id AND a.is_active=1 " +
      "WHERE p.video_entries @> $1::jsonb AND EXISTS (SELECT 1 FROM product_qr_tokens t WHERE t.article_id=p.article_id AND t.is_active) LIMIT 1",
      [JSON.stringify([{url:mediaBase + match[1] + ".mp4"}])],
    );
    if (!enabled.rowCount) return res.sendStatus(404);
    const file = await getProductQrDocument("qr-shorts/" + req.params.file, range);
    if (!(file.Body instanceof Readable)) return res.sendStatus(502);
    res.set({
      "Content-Type": match[2] === "mp4" ? "video/mp4" : "image/jpeg",
      "Accept-Ranges": "bytes", "Cache-Control": "public, max-age=300, no-transform",
      "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex, nofollow",
    });
    if (file.ContentLength != null) res.set("Content-Length", String(file.ContentLength));
    if (file.ContentRange) res.status(206).set("Content-Range", file.ContentRange);
    if (req.method === "HEAD") { file.Body.destroy(); return res.end(); }
    await pipeline(file.Body, res);
  } catch (error) {
    if (res.headersSent || res.destroyed) return;
    const code = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
    return res.sendStatus(code === 404 || code === 416 ? code : 502);
  }
});
