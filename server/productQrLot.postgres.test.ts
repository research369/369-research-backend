import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import express, { type Request, type Response } from "express";
import type { AddressInfo } from "node:net";

test("supplier lots, printed ranges, single scans and generated labels share the article identity", async t => {
  const url = new URL(process.env.QR_TEST_DATABASE_URL!);
  assert.equal(url.hostname, "localhost");
  assert.equal(url.pathname, "/qr_card_test");
  process.env.DATABASE_URL = url.href;
  const { getPool, closeDb } = await import("./db.js");
  const { productQrAdminRouter, productQrPublicRouter } = await import("./productQrRouter.js");
  const { purchaseOrderRouter } = await import("./purchaseOrderRouter.js");
  const { ensureProductQrSchema } = await import("./productQrSchema.js");
  const pool = (await getPool())!;
  t.after(closeDb);
  const context = { user: { id: 1, username: "test", role: "admin", name: null, email: null }, req: {} as Request, res: {} as Response };
  const caller = productQrAdminRouter.createCaller(context);
  const articleId = 612;
  await ensureProductQrSchema();
  const { ensureAdminChangeLogSchema } = await import("./adminChangeLogService.js");
  await ensureAdminChangeLogSchema();
  await pool.query("INSERT INTO articles(id,sku,name,stock) VALUES(612,'EXAMPLE','Test',42),(613,'OTHER','Andere Variante',4)");
  await pool.query("INSERT INTO product_qr_tokens(token,article_id,serial_code) SELECT 'testcode' || i,612,'PRINT-' || lpad(i::text,4,'0') FROM generate_series(1,8) i");
  const create = (supplier: string) => caller.createLot({ articleId, supplier, lot: "LOT-A" });
  const [a, b, duplicate] = await Promise.all([create("Quelle A"), create("Quelle B"), create("quelle a")]);
  assert.equal(a.id, duplicate.id);
  assert.match(a.code, /^C-[0-9A-F]{16}$/);
  assert.notEqual(a.code,b.code);
  assert.equal((await caller.batches({articleId})).find(l=>l.id===a.id)?.supplierLot, "LOT-A");
  assert.notEqual(a.id, b.id);
  assert.deepEqual(await caller.printSeries({ articleId }), ["PRINT"]);
  const range = (first: number, last: number, batchId = a.id) => ({ articleId, batchId, selection: { mode: "range" as const, prefix: "PRINT", first, last } });
  assert.equal((await caller.previewLabelAssignment(range(1,3))).newCount, 3);
  assert.deepEqual((await pool.query("SELECT DISTINCT batch_id FROM product_qr_tokens WHERE article_id=612")).rows, [{batch_id:null}]);
  assert.equal((await caller.assignLabels(range(1,3))).newCount, 3);
  assert.equal((await caller.assignLabels(range(1,3))).existingCount, 3);
  await assert.rejects(caller.assignBatch({ token: "testcode1", batchId: b.id, expectedBatchId: null }), /inzwischen geändert/);
  await assert.rejects(caller.assignLabels(range(3,5,b.id)), /anderen Charge/);
  await assert.rejects(caller.assignLabels(range(8,9)), /0009/);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM product_qr_tokens WHERE batch_id IS NOT NULL AND article_id=612")).rows[0].n,3);
  await assert.rejects(caller.assignLabels({ ...range(1,1), articleId: 613 }), /passen nicht/);
  const results = await Promise.allSettled([caller.assignLabels(range(4,5)),caller.assignLabels(range(4,5,b.id))]);
  assert.equal(results.filter(r => r.status === "fulfilled").length,1);
  assert.equal((await caller.assignLabels({articleId,batchId:b.id,selection:{mode:"scan",code:"https://q.369research.eu/i/testcode6"}})).newCount,1);
  const printLot = (batchId: number) => caller.generateTokens({ articleId, batchId });
  const copies = await Promise.all([printLot(a.id), printLot(a.id), caller.generateTokens({articleId, batchId: a.id, count: 10})]);
  assert.equal(copies.reduce((sum, copy) => sum + copy.count, 0), 1);
  assert.equal(new Set(copies.map(copy => copy.urls[0])).size, 1);
  const oldUrl = new URL(copies[0].urls[0]);
  const oldToken = oldUrl.pathname.split("/").pop()!;
  assert.equal((await printLot(duplicate.id)).urls[0], oldUrl.href);
  const inspect = (scan: string) => caller.inspectLabel({scan});
  assert.deepEqual(await inspect("https://q.369research.eu/i/testcode1"), {
    articleId, sku: "EXAMPLE", name: "Test", serialCode: "PRINT-0001", batchId: a.id, batchNumber: a.code, isLotLabel: false,
  });
  assert.equal((await inspect(oldUrl.href))?.isLotLabel, true);
  assert.equal((await inspect("https://q.369research.eu/i/testcode8"))?.batchId, null);
  assert.equal(await inspect("https://elsewhere.invalid/i/testcode1"), null);
  assert.equal(await inspect("https://q.369research.eu/i/unknownTest"), null);
  const image = await caller.qrAsset({ token: oldToken });
  assert.match(image.pngDataUrl, /^data:image\/png;base64,/);
  assert.equal(image.dynamicUrl, oldUrl.href);
  assert.deepEqual(await caller.qrAsset({token: oldToken}), image);
  const compact = await caller.qrAsset({token: oldToken, compactLot:true});
  assert.match(compact.dynamicUrl, /^HTTPS:\/\/Q\.369RESEARCH\.EU\/L\/[A-F0-9]{20}$/);
  const png = Buffer.from(compact.pngDataUrl.split(",")[1], "base64");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [132,132]);
  assert.deepEqual(await inspect(compact.dynamicUrl), await inspect(oldUrl.href));
  assert.deepEqual(await inspect(new URL(compact.dynamicUrl).href), await inspect(oldUrl.href));
  assert.equal(await inspect(compact.dynamicUrl + "X"), null);
  assert.equal(await inspect(compact.dynamicUrl.replace("Q.", "OTHER.")), null);
  await assert.rejects(caller.qrAsset({token:"testcode1", compactLot:true}));
  const newUrl = new URL((await printLot(b.id)).urls[0]);
  assert.notEqual(newUrl.href, oldUrl.href);
  await assert.rejects(caller.assignBatch({token: oldToken, batchId: b.id}), /dauerhaft/);
  await assert.rejects(caller.assignBatch({token: oldToken, batchId: null}), /dauerhaft/);
  await assert.rejects(caller.generateTokens({articleId, count: 10}), /Charge/);
  await assert.rejects(caller.generateTokens({articleId: 613, batchId: a.id}), /passen nicht/);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM product_qr_tokens WHERE article_id=612 AND is_lot_label")).rows[0].n, 2);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM product_qr_tokens WHERE serial_code LIKE 'PRINT-%' AND NOT is_lot_label")).rows[0].n, 8);

  const insertDocument = async (lot: number | null, title: string, published: boolean) => {
    const result = await pool.query(`INSERT INTO product_qr_documents
      (id, article_id, batch_id, title, original_filename, content_type, size_bytes, object_key, is_public)
      VALUES (gen_random_uuid(), $1, $2, $3, 'test.pdf', 'application/pdf', 123, $3, $4) RETURNING id`,
      [articleId, lot, title, published]);
    return result.rows[0].id;
  };
  await insertDocument(a.id, "Freigabe-Quelle-A", true);
  const docB = await insertDocument(b.id, "Freigabe-Quelle-B", true);
  await insertDocument(null, "Allgemeines-Merkblatt", true);
  await insertDocument(b.id, "Unveroeffentlicht", false);
  const app = express(); app.use(productQrPublicRouter);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await new Promise<void>(resolve => server.once("listening", resolve));
  const root = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const compactPath = new URL(compact.dynamicUrl).pathname;
  const redirect = await fetch(root + compactPath, { redirect: "manual" });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), oldUrl.pathname);
  assert.equal(await (await fetch(root + compactPath)).text(), await (await fetch(root + oldUrl.pathname)).text());
  assert.equal((await fetch(root + compactPath.slice(0,-1))).status,404);
  await pool.query("UPDATE product_qr_tokens SET is_active=false WHERE token=$1",[oldToken]);
  assert.equal((await fetch(root + compactPath)).status,404);
  assert.equal(await inspect(compact.dynamicUrl),null);
  await pool.query("UPDATE product_qr_tokens SET is_active=true WHERE token=$1",[oldToken]);
  const collision = oldToken.slice(0,20) + (oldToken[20]==="a" ? "b" : "a") + oldToken.slice(21);
  await pool.query("INSERT INTO product_qr_tokens (token,article_id,batch_id,is_lot_label,is_active) VALUES ($1,613,9999,TRUE,FALSE)",[collision]);
  assert.equal((await fetch(root + compactPath)).status,404);
  assert.equal(await inspect(compact.dynamicUrl),null);
  await pool.query("DELETE FROM product_qr_tokens WHERE token=$1",[collision]);
  for (const [path, included, excluded] of [
    [oldUrl.pathname, "Freigabe-Quelle-A", "Freigabe-Quelle-B"],
    [newUrl.pathname, "Freigabe-Quelle-B", "Freigabe-Quelle-A"],
    ["/i/testcode1", "Freigabe-Quelle-A", "Freigabe-Quelle-B"],
  ]) {
    const response = await fetch(root + path);
    assert.equal(response.status, 200);
    const html = await response.text();
    for (const text of [included, "Allgemeines-Merkblatt", path===newUrl.pathname ? b.code : a.code]) assert.ok(html.includes(text));
    for (const text of [excluded, "Unveroeffentlicht", "LOT-A", "Quelle A", "Quelle B"]) assert.ok(!html.includes(text));
  }
  assert.equal((await fetch(root + oldUrl.pathname + "/documents/" + docB)).status, 404);
  assert.equal((await pool.query("SELECT sum(quantity)::int AS q FROM batches WHERE article_id=612")).rows[0].q,0);
  assert.deepEqual((await pool.query("SELECT stock,sku FROM articles WHERE id=612")).rows,[{stock:42,sku:"EXAMPLE"}]);
  await pool.query("INSERT INTO purchase_orders(id,po_number,supplier_name,order_date) VALUES(612,'PO-612','Quelle B',now())");
  await pool.query("INSERT INTO purchase_order_items(id,purchase_order_id,article_id,name) VALUES(612,612,612,'Test')");
  const receipts=purchaseOrderRouter.createCaller(context);
  const input={mode:"order" as const, orderId:612,requestId:randomUUID(),
    lines:[{itemId:612,articleId,expected:0,total:7,reference:"LOT-A"}]};
  const bookings=await Promise.all([receipts.bookReceipt(input),receipts.bookReceipt(input)]);
  assert.deepEqual(bookings[0],bookings[1]);
  assert.equal(bookings[0].lines[0].batchId,b.id);
  await assert.rejects(receipts.bookReceipt({...input,requestId:randomUUID()}),/inzwischen geändert/);
  const qty = await pool.query("SELECT id,quantity FROM batches WHERE article_id=612");
  assert.equal(qty.rows.find(row=>row.id===b.id).quantity,7);
  assert.equal(qty.rows.find(row=>row.id===a.id).quantity,0);
  const direct={mode:"direct" as const,supplier:"Quelle B",articleId, quantity:3,reference:b.code,requestId:randomUUID()};
  const more=await receipts.bookReceipt(direct);
  assert.equal(more.lines[0].code,b.code);
  assert.deepEqual(await receipts.bookReceipt(direct),more);
  await assert.rejects(receipts.bookReceipt({...direct,quantity:4}),/bereits verwendet/);
  const wrongSource={...direct,supplier:"Quelle A",requestId:randomUUID()};
  await assert.rejects(receipts.bookReceipt(wrongSource),/gehört nicht/);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM purchase_orders WHERE po_number=$1",["WE-"+wrongSource.requestId])).rows[0].n,0);
  assert.equal((await pool.query("SELECT stock FROM articles WHERE id=612")).rows[0].stock,52);
  const auto=await receipts.bookReceipt({...direct,reference:"",requestId:randomUUID()});
  const another=await receipts.bookReceipt({...direct,reference:"",requestId:randomUUID()});
  assert.notEqual(auto.lines[0].code,another.lines[0].code);
  const manager=purchaseOrderRouter.createCaller({...context,user:{...context.user,role:"packing"}});
  await assert.rejects(manager.bookReceipt(direct));
  await assert.rejects(manager.get({id:more.orderId}));
  await assert.rejects(receipts.receiveItem(),/neu laden/);
});
