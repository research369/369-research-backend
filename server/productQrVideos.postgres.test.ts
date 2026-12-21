import assert from "node:assert/strict";
import test from "node:test";
import express, { type Request, type Response } from "express";
import type { AddressInfo } from "node:net";

// Run only against a newly created, empty LOCAL database. Never use a production URL.
test("public QR and editor provide the common guide without changing saved pages", async t => {
  const url = new URL(process.env.QR_TEST_DATABASE_URL || "");
  assert.equal(url.hostname, "localhost");
  if (url.port === "51492") {
    assert.equal(url.username, "qrtest");
    assert.equal(url.pathname, "/qr_video_test");
    assert.match(url.search, /^\?host=\/tmp\/369-qr-cards\.[A-Za-z0-9]{6}$/);
  } else {
    assert.equal(url.search, "");
    assert.ok(!url.port || url.port === "5432");
    assert.match(url.username, /^qr_video_role_[0-9_]+$/);
    assert.match(url.pathname, /^\/qr_video_test_[0-9_]+$/);
  }
  process.env.DATABASE_URL = url.href;
  const { getPool, closeDb } = await import("./db.js");
  const { ensureProductQrSchema } = await import("./productQrSchema.js");
  const { productQrAdminRouter, productQrPublicRouter } = await import("./productQrRouter.js");
  const { PEPTIDE_MIXING_GUIDE } = await import("./productQrVideos.js");
  const pool = (await getPool())!;
  t.after(closeDb);
  await pool.query(`CREATE TABLE articles (
    id INTEGER PRIMARY KEY, sku TEXT, name TEXT NOT NULL, category TEXT,
    categories JSONB, beauty_data JSONB, is_active INTEGER NOT NULL DEFAULT 1,
    shop_product_id TEXT, shop_visible INTEGER NOT NULL DEFAULT 1, updated_at TIMESTAMP DEFAULT NOW()
  ); CREATE TABLE batches (id INTEGER PRIMARY KEY, article_id INTEGER, batch_number TEXT, is_active INTEGER DEFAULT 1);`);
  await ensureProductQrSchema();
  await pool.query(`INSERT INTO articles (id,sku,name,category,categories,beauty_data) VALUES
    (101,'TEST-101','Test Vial 5 mg','Vials','["Vials"]',NULL),
    (102,'TEST-102','Testprodukt P&P 5 mg','Plug & Play',NULL,NULL),
    (103,'TEST-103','Testkosmetik','369 BeautyLine',NULL,NULL),
    (104,'TEST-104','Testkosmetik Metadaten','Sonstiges',NULL,'{"how":"Test"}'),
    (105,'TEST-105','Retinal Matrixyl Shot','Goodies',NULL,NULL),
    (106,'TEST-106','Testzubehör','Zubehör',NULL,NULL),
    (107,'TEST-107','Testtabletten','Tabletten',NULL,NULL),
    (108,'TEST-108','Forschungspeptid 10 mg','Vials','["Cosmetic Peptides"]',NULL);`);
  const otherVideo = { title: "Bestehendes Video", url: "https://www.youtube.com/watch?v=abcdefghijk" };
  await pool.query(`INSERT INTO product_qr_pages (article_id,protocol_text,product_note,video_entries,card_fields)
    SELECT id,'Originaltext bleibt','Originalnotiz bleibt',$1::jsonb,'{"concentration":"Original-Protokollwert"}'::jsonb FROM articles`, [JSON.stringify([otherVideo])]);
  await pool.query("UPDATE product_qr_pages SET video_entries=$1::jsonb WHERE article_id=101", [JSON.stringify([{ title: "Vorhandener Short", url: "https://www.youtube.com/shorts/O3nMb5LuSVQ" }, otherVideo])]);
  const snapshot = (await pool.query("SELECT * FROM product_qr_pages ORDER BY article_id")).rows;
  const tokenSnapshot = (await pool.query("SELECT * FROM product_qr_tokens ORDER BY article_id")).rows;
  const app = express();
  app.use(productQrPublicRouter);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await new Promise<void>(resolve => server.once("listening", resolve));
  const root = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const caller = productQrAdminRouter.createCaller({
    user: { id: 1, username: "test", role: "product_manager", name: null, email: null },
    req: {} as Request, res: {} as Response,
  });
  for (const id of [101,102,103,104,105,106,107,108]) {
    const cosmetic = [103,104,105].includes(id);
    const page = await caller.page({ articleId: id });
    assert.deepEqual(page.defaultVideos, cosmetic ? [] : [PEPTIDE_MIXING_GUIDE]);
    assert.equal(page.protocolText, "Originaltext bleibt");
    assert.equal(page.productNote, "Originalnotiz bleibt");
    assert.equal(page.tokenCount, 1);
    assert.deepEqual(page.videos, id === 101 ? [{ title: "Vorhandener Short", url: "https://www.youtube.com/shorts/O3nMb5LuSVQ" }, otherVideo] : [otherVideo]);
    const token = tokenSnapshot.find(row => row.article_id === id)!.token;
    const response = await fetch(root + "/i/" + token);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-security-policy")!, /frame-src https:\/\/www.youtube-nocookie.com/);
    const html = await response.text();
    assert.equal((html.match(/src="https:\/\/www.youtube-nocookie.com\/embed\/O3nMb5LuSVQ"/g) || []).length, cosmetic ? 0 : 1);
    assert.match(html, /src="https:\/\/www.youtube-nocookie.com\/embed\/abcdefghijk"/);
    assert.match(html, /loading="lazy"/);
    if (id === 101) {
      assert.match(html, /<b>Protokoll<\/b>/);
      assert.doesNotMatch(html, /<b>Konzentration<\/b>/);
    }
  }
  assert.deepEqual((await pool.query("SELECT * FROM product_qr_pages ORDER BY article_id")).rows, snapshot);
  assert.deepEqual((await pool.query("SELECT * FROM product_qr_tokens ORDER BY article_id")).rows, tokenSnapshot);
  const page = await caller.page({ articleId: 106 });
  await caller.savePage({ articleId: 106, protocolText: page.protocolText, productNote: page.productNote, videos: page.videos, recommendedShopProductIds: page.recommendedShopProductIds });
  assert.deepEqual((await caller.page({ articleId: 106 })).videos, [otherVideo]);
  assert.deepEqual((await caller.page({ articleId: 106 })).defaultVideos, [PEPTIDE_MIXING_GUIDE]);

  const short = {title:"Produktvideo",url:"https://q.369research.eu/i/media/"+"a".repeat(64)+".mp4"};
  const update = {articleId:106,protocolText:page.protocolText,productNote:page.productNote,recommendedShopProductIds:page.recommendedShopProductIds};
  await caller.savePage({...update,videos:[otherVideo,short]});
  assert.deepEqual((await caller.page({articleId:106})).videos,[otherVideo,short]);
  const token = tokenSnapshot.find(row=>row.article_id===106)!.token;
  const response = await fetch(root+"/i/"+token);
  assert.match(response.headers.get("content-security-policy")!, /media-src 'self'/);
  const html = await response.text();
  assert.ok(html.includes('src="/i/media/'+'a'.repeat(64)+'.mp4"'));
  assert.ok(html.includes('poster="/i/media/'+'a'.repeat(64)+'.jpg"'));
  assert.equal((html.match(/<video /g)||[]).length,1);
  assert.equal((await fetch(root+"/i/media/"+"b".repeat(64)+".mp4")).status,404);
  assert.equal((await fetch(root+"/i/media/other.pdf")).status,404);
  await assert.rejects(caller.savePage({...update,videos:[{...short,url:short.url+"?fake=1"}]}));
  await assert.rejects(caller.savePage({...update,videos:[{...short,url:short.url.replace("q.369research.eu","other.example")}]}));
});
