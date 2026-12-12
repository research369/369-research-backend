import { test } from "node:test";
import assert from "node:assert/strict";
import express, { type Request, type Response } from "express";
import type { AddressInfo } from "node:net";

test("existing labels and source text, first label on create, form-specific editor and public QR page", async t => {
  const url = new URL(process.env.QR_TEST_DATABASE_URL!);
  assert.equal(url.hostname, "localhost");
  assert.equal(url.pathname, "/qr_card_test");
  process.env.DATABASE_URL = url.href;
  const { getPool, closeDb } = await import("./db.js");
  const { ensureProductQrSchema } = await import("./productQrSchema.js");
  const { productQrAdminRouter, productQrPublicRouter } = await import("./productQrRouter.js");
  const pool = (await getPool())!;
  t.after(closeDb);
  await pool.query("INSERT INTO articles(id,sku,name) VALUES(10,'old','Test Vial · 5 mg')");
  await ensureProductQrSchema();
  await pool.query("INSERT INTO product_qr_tokens(token,article_id) VALUES('original_label',10)");
  await ensureProductQrSchema();
  const app = express();
  app.use(productQrPublicRouter);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await new Promise<void>(resolve => server.once("listening", resolve));
  const root = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const caller = productQrAdminRouter.createCaller({ user: { id: 1, username: "test", role: "product_manager", name: null, email: null },
    req: {} as Request, res: {} as Response });
  const old = { articleId: 10, protocolText: "**Vial:** Alt A / Alt B\n**Plug&Play Patrone:** Fremde Form\nAlle Einheiten TEST",
    productNote: "Zeile eins\nNur zu Forschungszwecken\nZusatz", recommendedShopProductIds: [] };
  await caller.savePage(old);
  const legacy = await caller.page({ articleId: 10 });
  assert.equal(legacy.tokenCount, 1);
  assert.equal(legacy.card.fields.application, "Zeile eins\nZusatz");
  assert.equal(legacy.card.fields.vial, "Alt A");
  const original = await (await fetch(root + "/i/original_label")).text();
  assert.match(original, /Alt A/);
  assert.doesNotMatch(original, /Fremde Form/);
  for (const asset of ["helix.svg", "brand.png", "inter.woff2", "spacegrotesk.woff2"]) {
    assert.equal((await fetch(root + "/i/assets/" + asset)).status, 200);
  }
  await pool.query("INSERT INTO articles(id,sku,name) VALUES(11,'new','Beispiel · P&P · 10 mg'),(12,'other','Beispiel Serum')");
  const blank = await caller.page({ articleId: 11 });
  assert.equal(blank.articleName, "Beispiel · P&P");
  assert.equal(blank.strength, "10 mg");
  assert.equal(blank.tokenCount, 1);
  assert.deepEqual(blank.card.inputs.map(i => i.key), ["cartridge", "units", "application", "purpose"]);
  assert.deepEqual((await caller.page({ articleId: 12 })).card.inputs.map(i => i.key), ["units","application","purpose"]);
  const { token } = (await pool.query("SELECT token FROM product_qr_tokens WHERE article_id=11")).rows[0];
  const getCard = async () => {
    const response = await fetch(root + "/i/" + token);
    assert.equal(response.status, 200);
    return response.text();
  };
  assert.doesNotMatch(await getCard(), /data-field=|data-batch[^>]*>Batch <strong>[^<]/);
  const edits = { articleId: 11, protocolText: "", productNote: "", recommendedShopProductIds: [],
    card: { version: blank.card.version, fields: { vial: "Falsche Form", cartridge: "Test <A>" } } };
  await caller.savePage(edits);
  const after = await getCard();
  assert.match(after, /Test &lt;A&gt;/);
  assert.doesNotMatch(after, /Falsche Form|data-field="vial"/);
  await assert.rejects(() => caller.savePage(edits), /inzwischen geändert/);
  assert.equal((await caller.page({ articleId: 11 })).tokenCount, 1);
  await caller.savePage({ ...old, card: { version: legacy.card.version, fields: { ...legacy.card.fields, units: "Eigener Text" } } });
  assert.equal((await caller.page({ articleId: 10 })).protocolText, old.protocolText);
  await caller.savePage({ ...old, articleId: 12, protocolText: "Freie Bestandsnotiz", productNote: "" });
  assert.equal((await caller.page({ articleId: 12 })).card.showOriginal,true);
  const youtube = 'href="https://www.youtube.com/@369Research"';
  const whatsapp = 'href="https://whatsapp.com/channel/0029VbCjCg73rZZbFb5d8A11"';
  assert.ok(original.includes(youtube) && original.includes(whatsapp));
  assert.deepEqual(blank.hiddenChannels, []);
  assert.ok(after.includes(youtube) && after.includes(whatsapp));
  const readSettings = () => caller.page({ articleId: 11 });
  const visibility = async (hiddenChannels: ("youtube" | "whatsapp")[]) => {
    const page = await readSettings();
    await caller.savePage({ ...edits, card: { fields: page.card.fields, version: page.card.version }, hiddenChannels });
    return getCard();
  };
  const withoutYoutube = await visibility(["youtube"]);
  assert.ok(!withoutYoutube.includes(youtube) && withoutYoutube.includes(whatsapp));
  const pageBeforeLegacySave = await readSettings();
  await caller.savePage({ ...edits, card: { fields: pageBeforeLegacySave.card.fields, version: pageBeforeLegacySave.card.version } });
  assert.deepEqual((await readSettings()).hiddenChannels, ["youtube"]);
  assert.ok(!(await visibility(["youtube","whatsapp"])).includes("data-channel-links"));
  const restored = await visibility([]);
  assert.ok(restored.includes(youtube) && restored.includes(whatsapp));
  assert.match(restored, /Test &lt;A&gt;/);
  assert.deepEqual((await caller.page({articleId:10})).hiddenChannels, []);
  await pool.query("BEGIN; INSERT INTO articles(id,sku,name) VALUES(13,'undo','Test'); ROLLBACK;");
  assert.equal((await pool.query("SELECT token FROM product_qr_tokens WHERE article_id=13")).rowCount,0);
});
