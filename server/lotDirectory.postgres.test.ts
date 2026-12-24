import { test } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "express";

test("directory resolves adjacent supplier labels, keeps stock stable and restricts access", async (t) => {
  const url = new URL(process.env.QR_TEST_DATABASE_URL!);
  assert.equal(url.hostname, "localhost");
  assert.equal(url.pathname, "/qr_card_test");
  process.env.DATABASE_URL = url.href;
  const { getPool, closeDb } = await import("./db.js");
  const { productQrAdminRouter } = await import("./productQrRouter.js");
  const { ensureProductQrSchema } = await import("./productQrSchema.js");
  const { ensureLotCoaSchema } = await import("./lotCoaSchema.js");
  const { ensureInternalBarcodeSchema } = await import(
    "./internalBarcodeSchema.js"
  );
  const { ensureAdminChangeLogSchema } = await import(
    "./adminChangeLogService.js"
  );
  await ensureProductQrSchema();
  await ensureInternalBarcodeSchema();
  await ensureAdminChangeLogSchema();
  const pool = (await getPool())!;
  t.after(closeDb);
  await ensureLotCoaSchema(pool);
  const context = {
    user: { id: 1, username: "test", role: "admin", name: null, email: null },
    req: {} as Request,
    res: {} as Response,
  };
  const admin = productQrAdminRouter.createCaller(context);
  const pack = productQrAdminRouter.createCaller({
    ...context,
    user: { ...context.user, role: "packing" },
  });
  const articleId = 8710;
  await pool.query(
    "INSERT INTO articles(id,name,sku,stock) VALUES(8710,'Glow Stack 70mg','39AB70CD',27)",
  );
  await pool.query(
    "INSERT INTO internal_article_barcodes(article_id,barcode_value) VALUES(8710,'39AB70CD')",
  );
  const a = await admin.createLot({ articleId, lot: "A", supplier: "QSC" });
  const b = await admin.createLot({
    articleId,
    lot: "B",
    supplier: "Yurong Chemical",
  });
  const internal = { fileId: "fixture_drive_coa_file", title: "Interner Laborbericht" };
  await pool.query(
    `INSERT INTO wawi_supplier_lot_coas (article_id, supplier, supplier_lot, variant, drive_file_id, title)
     VALUES ($1,'qsc','a','Glow Stack 70mg',$2,$3)`,
    [articleId, internal.fileId, internal.title],
  );
  assert.deepEqual(await admin.batchCoas({ batchId: a.id }), [internal]);
  assert.deepEqual(await admin.batchCoas({ batchId: b.id }), []);
  assert.equal((await admin.supplierLotCoas())[0].fileId, internal.fileId);
  assert.equal((await admin.page({ articleId })).documents.length, 0);
  assert.deepEqual(await admin.addBatchCoa({ batchId: a.id, ...internal }), { added: true });
  assert.deepEqual(await admin.addBatchCoa({ batchId: a.id, ...internal }), { added: false });
  assert.deepEqual(await admin.batchCoas({ batchId: a.id }), [internal]);
  const visitor = productQrAdminRouter.createCaller({ ...context, user: null });
  await assert.rejects(visitor.supplierLotCoas(), /Bitte anmelden/);
  await pool.query(
    "INSERT INTO product_qr_tokens(token,article_id,serial_code) SELECT 'glowtest'||i,8710,'GLOW-'||lpad(i::text,4,'0') FROM generate_series(32,35)i",
  );
  const range = (batchId: number, first: number, last: number) => ({
    articleId,
    batchId,
    selection: { mode: "range" as const, prefix: "GLOW", first, last },
  });
  await admin.assignLabels(range(a.id, 32, 32));
  await admin.assignLabels(range(b.id, 33, 33));
  const scan = (n: number) =>
    admin.scanLotCode({ scan: "https://q.369research.eu/i/glowtest" + n });
  for (const [n, id, supplier] of [
    [32, a.id, "QSC"],
    [33, b.id, "Yurong Chemical"],
  ] as const) {
    const read = await scan(n);
    assert.equal(read.kind, "qr");
    assert.equal(read.batchId, id);
    assert.equal(
      (await admin.lotOverview()).find((row) => row.id === id)?.supplier,
      supplier,
    );
  }
  assert.equal((await scan(34)).batchId, null);
  assert.equal(
    (await admin.scanLotCode({ scan: "39AB70CD" })).articleId,
    articleId,
  );
  await assert.rejects(admin.scanLotCode({ scan: "39AB" }));
  await assert.rejects(
    admin.previewLabelAssignment(range(a.id, 32, 34)),
    /anderen Charge/,
  );
  await assert.rejects(
    admin.assignLabels(range(a.id, 32, 34)),
    /anderen Charge/,
  );
  assert.equal((await scan(34)).batchId, null);
  assert.equal(
    (await admin.previewLabelAssignment(range(b.id, 34, 35))).newCount,
    2,
  );
  assert.equal((await scan(35)).batchId, null);
  await admin.assignLabels(range(b.id, 34, 35));
  assert.equal((await admin.assignLabels(range(b.id, 34, 35))).newCount, 0);
  assert.equal(
    (await pool.query("SELECT stock FROM articles WHERE id=$1", [articleId]))
      .rows[0].stock,
    27,
  );
  const profile = {
    name: "QSC",
    contact: "Einkauf",
    note: "Intern",
    previous: null,
  };
  await admin.saveSupplier(profile);
  assert.equal(
    (await admin.supplierDirectory()).filter((s) => s.name === "QSC").length,
    1,
  );
  await assert.rejects(admin.saveSupplier(profile));
  await admin.saveSupplier({
    ...profile,
    note: "Neu",
    previous: { contact: "Einkauf", note: "Intern" },
  });
  await assert.rejects(
    admin.saveSupplier({
      ...profile,
      previous: { contact: "Einkauf", note: "Intern" },
    }),
  );
  for (const call of [
    () => pack.lotOverview(),
    () => pack.supplierDirectory(),
    () => pack.scanLotCode({ scan: "39AB70CD" }),
    () => pack.saveSupplier(profile),
    () => pack.supplierLotCoas(),
    () => pack.batchCoas({ batchId: a.id }),
    () => pack.addBatchCoa({ batchId: a.id, ...internal }),
  ]) {
    await assert.rejects(call, /Keine Berechtigung/);
  }
});
