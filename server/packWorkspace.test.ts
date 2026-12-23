import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";
import type { AddressInfo } from "node:net";

// Run only against an explicitly supplied disposable local PostgreSQL database.
test(
  "shared paid queue, role-specific projection, cross-role scans and shipment",
  { skip: !process.env.PACK_TEST_DATABASE_URL },
  async () => {
    const url = new URL(process.env.PACK_TEST_DATABASE_URL!);
    assert(["localhost", "127.0.0.1"].includes(url.hostname));
    assert.equal(url.pathname, "/pack_workspace_test");
    process.env.DATABASE_URL = url.href;
    process.env.JWT_SECRET = randomUUID();
    Object.assign(process.env, {
      DHL_SANDBOX: "true",
      DHL_API_KEY: "test",
      DHL_BUSINESS_USERNAME: "test",
      DHL_BUSINESS_PASSWORD: "test",
      DHL_BILLING_NUMBER: "12345678901234",
    });
    const network = globalThis.fetch;
    let bookings = 0;
    const references: string[] = [];
    const labelPdf = Buffer.from("%PDF-1.4\nTest label").toString("base64");
    globalThis.fetch = async (url, options) => {
      if (String(url).startsWith("http://127.0.0.1:"))
        return network(url, options);
      assert.equal(options?.method, "POST");
      assert.match(String(url), /dhl.*orders\?/);
      bookings++;
      references.push(JSON.parse(String(options?.body)).shipments[0].refNo);
      return Response.json({
        items: [{ shipmentNo: "TEST-TRACK-" + bookings, label: { b64: labelPdf } }],
      });
    };
    const { getPool, closeDb } = await import("./db.js");
    const { createToken } = await import("./auth.js");
    const { packWorkspace, ensurePackWorkspace } = await import(
      "./packWorkspace.js"
    );
    const pool = (await getPool())!;
    const app = express().use(express.json()).use("/pack", packWorkspace);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const base =
      "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/pack";
    async function call(
      path: string,
      key: string,
      body?: unknown,
      status = 200,
    ) {
      const response = await fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: "Bearer " + key,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      assert.match(response.headers.get("cache-control") ?? "", /no-store/);
      return result;
    }
    try {
      await pool.query(`
      ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'packing';
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS packing_photo_data text;
    `);
      const { ensureDhlRelabelSchema } = await import("./dhlRelabelSchema.js");
      const { ensurePriorityOrderIntegritySchema } = await import(
        "./priorityOrderIntegrity.js"
      );
      const { ensureGoodieSchema } = await import("./goodieSchema.js");
      const { ensureInternalBarcodeSchema } = await import(
        "./internalBarcodeSchema.js"
      );
      await ensureDhlRelabelSchema();
      await ensurePriorityOrderIntegritySchema();
      await ensureGoodieSchema();
      await ensureInternalBarcodeSchema();
      const { ensureProductQrSchema } = await import("./productQrSchema.js");
      await ensureProductQrSchema();
      await pool.query(`
      INSERT INTO users (id,username,role,password_hash) VALUES(10,'test','admin','test'),(11,'internal','packing','test');
      INSERT INTO orders(order_id,status,first_name,last_name,email,phone,street,house_number,zip,city,country,shipping_country,payment_method,order_date,shipping,subtotal,total)
        SELECT id,'bezahlt','Test','Person','','','Testweg','1','10115','Berlin','DE','DE','SEPA',now(),0,30,30 FROM unnest(ARRAY['P1','P2']) id;
      INSERT INTO articles(id,sku,name) VALUES(109,'36AB100CD','Test A'),(110,'23JK10LM','Test B');
      INSERT INTO internal_article_barcodes(article_id,barcode_value,symbology) VALUES(109,'36AB100CD','CODE128'),(110,'23JK10LM','CODE128');
      INSERT INTO order_items(id,order_id,name,quantity,article_id,price,type) VALUES(1,'P1','Klarname',3,NULL,10,'test'),(2,'P2','Anderer Klarname',1,110,30,'test');
      INSERT INTO goodie_assignments(id,order_id,article_id,quantity,article_name_snapshot,sku_snapshot,assigned_by,request_id) VALUES(8,'P1',110,1,'test','23JK10LM','test','gift');
      INSERT INTO shop_settings(key,value) VALUES('packing_automation_config','{"enabled":true,"requireServerConfirmedPackingPhoto":true,"requireDhlAddressValidation":false,"domesticProfile":"DHL_DE_STANDARD","internationalProfile":"DHL_EU","packstationProfile":"DHL_DE_STANDARD","requestBrowserPrint":true,"sendShippingEmail":false,"openWhatsAppAfterLabel":false,"manualLabelOverride":{"enabled":false,"allowedRoles":["admin"],"allowedWarningCodes":["provider_unavailable"],"requireServerConfirmedPackingPhoto":true,"requireCompletePackingChecklist":true}}');
    `);
      await ensurePackWorkspace();
      await ensurePackWorkspace();
      const admin = createToken(10, "admin"),
        staff = createToken(11, "packing");
      const a = await call("/operators", admin, { label: "A" });
      const b = await call("/operators", admin, { label: "B" });
      await call("/operators", a.secret, undefined, 403);
      const queue = async (key: string) =>
        (await call("/orders", key)).map((row: any) => row.order_id);
      await pool.query("UPDATE orders SET status='offen' WHERE order_id='P2'");
      assert.deepEqual(await queue(a.secret), ["P1"]);
      assert.deepEqual(await queue(admin), ["P1"]);
      await call("/orders/P2", a.secret, undefined, 404);
      await call(
        "/orders/P2/scan",
        a.secret,
        { sku: "23JK10LM", requestId: randomUUID() },
        404,
      );
      await pool.query(
        "UPDATE orders SET status='bezahlt' WHERE order_id='P2'",
      );
      assert.deepEqual(await queue(a.secret), ["P1", "P2"]);
      await pool.query(
        "UPDATE orders SET internal_note='Selbstabholer' WHERE order_id='P2'",
      );
      assert.deepEqual(await queue(b.secret), ["P1"]);
      await call("/orders/P2", a.secret, undefined, 404);
      await call("/orders/P1/bind", admin, { itemId: 1, sku: "36AB100CD" });
      // A paid historical order and the standard checkout gift are packable without a manual binding.
      await pool.query(`
        UPDATE orders SET internal_note=NULL WHERE order_id='P2';
        UPDATE articles SET name='Historisch (10 mg)' WHERE id=110;
        UPDATE order_items SET name='Historisch',dosage='10 mg',type='peptide',article_id=NULL WHERE id=2;
        INSERT INTO stock_history(article_id,order_id,change_type,quantity_before,quantity_after,quantity_change)
          VALUES(110,'P2','verkauf',3,2,-1);
        INSERT INTO articles(id,sku,name,shop_product_id) VALUES(171,'20AB3CD','BAC Wasser 3 ml','bac-wasser-3ml');
        INSERT INTO internal_article_barcodes(article_id,barcode_value,symbology) VALUES(171,'20AB3CD','CODE128');
        INSERT INTO order_items(id,order_id,name,variant,quantity,price,type) VALUES(3,'P2','BAC Wasser 3ml (GRATIS)','3ml',1,0,'accessory');
      `);
      assert.deepEqual((await call("/orders/P2",a.secret)).lines.map((l:any)=>l.sku),["23JK10LM","20AB3CD"]);
      await pool.query("UPDATE orders SET internal_note='Selbstabholer' WHERE order_id='P2'");
      const detail = await call("/orders/P1", a.secret);
      assert.deepEqual(Object.keys(detail.lines[0]).sort(), [
        "quantity",
        "scanned",
        "sku",
      ]);
      assert.deepEqual(
        Object.keys(detail.recipient).sort(),
        "order_id first_name last_name company street house_number zip city country delivery_type dhl_post_number"
          .split(" ")
          .sort(),
      );
      assert(!JSON.stringify(detail).includes("Klarname"));
      const scan = { sku: "36AB100CD", requestId: randomUUID() };
      const total = (d: any) =>
        d.lines.find((l: any) => l.sku === scan.sku).scanned;
      assert.equal(total(await call("/orders/P1/scan", a.secret, scan)), 1);
      assert.equal(total(await call("/orders/P1/scan", a.secret, scan)), 1);
      await call(
        "/orders/P1/scan",
        a.secret,
        { sku: "23AB15CD", requestId: randomUUID() },
        409,
      );
      assert.equal(total(await call("/orders/P1", staff)), 1);
      await Promise.all(
        [staff, a.secret].map((key) =>
          call("/orders/P1/scan", key, { ...scan, requestId: randomUUID() }),
        ),
      );
      assert.equal(total(await call("/orders/P1", a.secret)), 3);
      await call(
        "/orders/P1/scan",
        a.secret,
        { ...scan, requestId: randomUUID() },
        409,
      );
      await call("/orders/P1/complete", a.secret, {}, 409);
      await call("/orders/P1/scan", a.secret, {
        sku: "23JK10LM",
        requestId: randomUUID(),
      });
      await call("/orders/P1/complete", admin, {
        photoData: "data:image/jpeg;base64,/9j/2Q==",
      });
      assert.equal((await call("/orders/P1", a.secret)).photoReady, true);

      await call("/orders/P2/label", b.secret, {}, 404);
      const label = await call("/orders/P1/label", a.secret, {});
      assert.equal(label.pdf, labelPdf);
      assert.equal(label.trackingNumber, "TEST-TRACK-1");
      assert.deepEqual(await call("/orders/P1/label", admin, {}), label);
      assert.equal(bookings, 1);
      const ship = { generationId: label.generationId };

      await call(
        "/orders/P1/ship",
        a.secret,
        { generationId: randomUUID() },
        409,
      );
      await pool.query("UPDATE orders SET zip='20095' WHERE order_id='P1'");
      await call("/orders/P1/ship", a.secret, ship, 409);
      await pool.query("UPDATE orders SET zip='10115' WHERE order_id='P1'");
      await call("/orders/P1/ship", admin, ship);
      await call("/orders/P1/ship", a.secret, ship, 404);
      assert.equal(bookings, 1);
      assert.deepEqual(await call("/orders", a.secret), []);
      await call("/orders/P1", a.secret, undefined, 404);
      assert.equal(
        (await pool.query("SELECT status FROM orders WHERE order_id='P1'"))
          .rows[0].status,
        "versendet",
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM packing_photo_history",
          )
        ).rows[0].n,
        1,
      );
      const lotToken = "abcdef0123456789abcd" + "0".repeat(28);
      await pool.query(`
        INSERT INTO orders(order_id,status,first_name,last_name,email,phone,street,house_number,zip,city,country,shipping_country,payment_method,order_date,shipping,subtotal,total)
          SELECT id,'bezahlt','Test','Person','','','Testweg','1','10115','Berlin','DE','DE','SEPA',now(),0,30,30 FROM unnest(ARRAY['Q1','Q2']) id;
        INSERT INTO articles(id,sku,name,stock) VALUES(120,'23AB5CD','QR Test',20);
        INSERT INTO order_items(id,order_id,name,quantity,article_id,price,type) VALUES(4,'Q1','QR Test',3,120,10,'test'),(5,'Q2','QR Test',1,120,10,'test');
        INSERT INTO batches(id,article_id,article_name,batch_number) VALUES(200,120,'QR Test','TEST-LOT');
      `);
      await pool.query(`
        INSERT INTO product_qr_tokens(token,article_id,serial_code,batch_id,is_lot_label) VALUES
          ('oneserial',120,'PRINT-0001',200,false),($1,120,NULL,200,true),('otherserial',110,'OTHER-0001',NULL,false);
      `, [lotToken]);
      const scanQr = (token: string, requestId = randomUUID()) => ({sku: 'https://q.369research.eu/i/' + token, requestId});
      const single = scanQr("oneserial");
      const qrLine = (n: number) => [{sku:"23AB5CD",quantity:3,scanned:n}];
      assert.deepEqual((await call("/orders/Q1", a.secret)).lines, qrLine(0));
      await call("/orders/Q1/scan", admin, scanQr("otherserial"),409);
      await call("/orders/Q1/scan", admin, scanQr("notknown"),409);
      await call("/orders/Q1/scan", admin, {sku:"23AB5CD",requestId:randomUUID()},409);
      assert.deepEqual((await call("/orders/Q1/scan", a.secret, single)).lines, qrLine(1));
      assert.deepEqual((await call("/orders/Q1/scan", a.secret, single)).lines, qrLine(1));
      await call("/orders/Q1/scan", admin, scanQr("oneserial"),409);
      await call("/orders/Q2/scan", a.secret, scanQr("oneserial"),409);
      const shortScan = { sku:"HTTPS://Q.369RESEARCH.EU/L/ABCDEF0123456789ABCD", requestId:randomUUID() };
      assert.equal((await call("/orders/Q1/scan", admin, shortScan)).lines[0].scanned, 2);
      assert.deepEqual((await call("/orders/Q1/scan", a.secret, shortScan)).lines, qrLine(2));
      assert.equal((await pool.query("SELECT qr_token FROM pack_unit_scans WHERE request_id=$1", [shortScan.requestId])).rows[0].qr_token,
        lotToken);
      assert.deepEqual((await call("/orders/Q1/scan", a.secret, scanQr(lotToken))).lines, qrLine(3));
      await call("/orders/Q1/scan", admin, scanQr(lotToken),409);
      assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM pack_unit_scans WHERE batch_id=200 AND order_id='Q1'")).rows[0].n,3);
      const internalScans = await call("/orders/Q1",admin);
      const batchNumber = (await pool.query("SELECT batch_number FROM batches WHERE id=200")).rows[0].batch_number;
      assert.deepEqual(internalScans.lines[0].scannedBatches,[{batchNumber,quantity:3}]);
      assert.equal((await call("/orders/Q1",a.secret)).lines[0].scannedBatches,undefined);
      assert.equal((await pool.query("SELECT stock FROM articles WHERE id=120")).rows[0].stock,20);
      // Existing scan, checkout gift and paid water must stay distinct across roles.
      await pool.query(`
        UPDATE order_items SET name='Vial',price=70,type='peptide' WHERE id=5;
        INSERT INTO order_items(id,order_id,name,variant,quantity,price,type)
          VALUES(6,'Q2','BAC Wasser 3ml (GRATIS)','3ml',1,0,'accessory');
        INSERT INTO product_qr_tokens(token,article_id,serial_code) VALUES('wateritem',171,'BAC-001');
      `);
      const water = (n: number) => ({ sku:'20AB3CD', quantity:1, scanned:n, ...(n ? {autoIncluded:n} : {}) });
      assert.deepEqual((await call('/orders/Q2', a.secret)).lines[1], water(0));
      const vial = scanQr(lotToken);
      assert.deepEqual((await call('/orders/Q2/scan', a.secret, vial)).lines[1], water(1));
      assert.deepEqual((await call('/orders/Q2/scan', a.secret, vial)).lines[1], water(1));
      assert.equal((await call('/orders/Q2', admin)).lines[1].autoIncluded, 1);
      await call('/orders/Q2/scan', admin, scanQr('wateritem'),409);
      assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM pack_unit_scans WHERE order_id='Q2'")).rows[0].n,1);
      await pool.query(`
        INSERT INTO order_items(id,order_id,name,variant,quantity,article_id,price,type)
          VALUES(7,'Q2','BAC Wasser 3 ml','Gratis im Bundle',1,NULL,4,'accessory');
      `);
      const mixed = await call('/orders/Q2', a.secret);
      assert.deepEqual(mixed.lines[1],water(1));
      assert.deepEqual(mixed.lines[2],water(0));
      assert.equal((await call('/orders/Q2', admin)).lines[2].sku, '20AB3CD');
      assert.equal((await call('/orders/Q2/scan', a.secret,scanQr('wateritem'))).lines[2].scanned,1);
      const excess = await call('/orders/Q2/scan', admin, {sku:'20AB3CD',requestId:randomUUID()},409);
      assert.match(JSON.stringify(excess), /Sollmenge bereits erreicht/);
      assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM pack_unit_scans WHERE order_id='Q2'")).rows[0].n,2);
      // Changing eligibility must remove derived progress without recording a synthetic scan.
      await pool.query("UPDATE articles SET category='Kapseln / Tabletten' WHERE id=120");
      assert.deepEqual((await call('/orders/Q2', a.secret)).lines[1], water(0));
      await pool.query(`
        UPDATE articles SET category='Vials' WHERE id=120;
        UPDATE order_items SET quantity=2,variant='Bundle: Test',price=30 WHERE id=5;
        UPDATE order_items SET quantity=2 WHERE id=6;
      `);
      const partial = await call('/orders/Q2/scan', admin, scanQr(lotToken));
      assert.equal(partial.lines[1].scanned,1);
      assert.equal(partial.lines[1].quantity,2);
      assert.equal((await call('/orders/Q2/scan', a.secret, scanQr(lotToken))).lines[1].autoIncluded,2);
      await pool.query("UPDATE order_items SET quantity=3 WHERE id=6");
      assert.equal((await call('/orders/Q2',a.secret)).lines[1].scanned,0);
      // Paid water scanned before the vial, with the gift listed first.
      await pool.query(`
        INSERT INTO orders(order_id,status,first_name,last_name,email,phone,street,house_number,zip,city,country,shipping_country,payment_method,order_date,shipping,subtotal,total)
          VALUES('Q3','bezahlt','Test','Person','','','Testweg','1','10115','Berlin','DE','DE','SEPA',now(),0,74,74);
        INSERT INTO order_items(id,order_id,name,variant,quantity,article_id,price,type) VALUES
          (21,'Q3','BAC Wasser 3ml (GRATIS)','3ml',1,NULL,0,'accessory'),
          (22,'Q3','BAC Wasser 3 ml','3ml',1,171,4,'accessory'),
          (23,'Q3','Vial','10mg',1,109,70,'peptide');
      `);
      const paidFirst = await call('/orders/Q3/scan', admin, {sku:'20AB3CD',requestId:randomUUID()});
      assert.deepEqual(paidFirst.lines.map((l:any)=>l.scanned),[0,1,0]);
      const done = await call('/orders/Q3/scan', a.secret, {sku:'36AB100CD',requestId:randomUUID()});
      assert.deepEqual(done.lines.map((l:any)=>l.scanned),[1,1,1]);
      assert.deepEqual(done.lines[0],water(1));
      assert.equal(done.lines[1].autoIncluded,undefined);
      // No ID, two paid bottles, a separate 10 ml line and an ambiguous multipack.
      await pool.query(`
        INSERT INTO articles(id,sku,name,shop_product_id) VALUES(111,'20AB10CD','BAC Wasser 10 ml','bac-wasser');
        INSERT INTO internal_article_barcodes(article_id,barcode_value,symbology) VALUES(111,'20AB10CD','CODE128');
        INSERT INTO order_items(id,order_id,name,variant,quantity,price,type) VALUES
          (24,'Q3','Bac Wasser 3ml','1x 3ml – 4€',2,4,'accessory'),
          (25,'Q3','BAC Wasser 10 ml',NULL,1,7,'accessory'),
          (26,'Q3','BAC Wasser 3 ml','5x 3ml – 15€',1,15,'accessory');
      `);
      const extras = (await call('/orders/Q3', admin)).lines.slice(3);
      assert.deepEqual(extras.map((l:any)=>[l.sku,l.quantity,l.scanned]),[['20AB3CD',2,0],['20AB10CD',1,0],[null,1,0]]);
      await pool.query("INSERT INTO articles(id,sku,name,shop_product_id) VALUES(172,'20XY3ZZ','Duplicate','bac-wasser-3ml')");
      const conflict = (await call('/orders/Q3', admin)).lines;
      assert.equal(conflict.find((l:any)=>l.sourceId===24).sku,null);
      assert.equal(conflict.find((l:any)=>l.sourceId===22).sku,'20AB3CD');

      // Older checkout row with exact dosage but no sale or stored article ID.
      // A later booking for a different product must not prevent packing it.
      await pool.query(`
        INSERT INTO orders(order_id,status,first_name,last_name,email,phone,street,house_number,zip,city,country,shipping_country,payment_method,order_date,shipping,subtotal,total)
          VALUES('LEGACY-EXACT','bezahlt','Test','Person','','','Testweg','1','10115','Berlin','DE','DE','SEPA',now(),0,240,240);
        INSERT INTO articles(id,sku,name,shop_product_id,stock,is_active,category,variants) VALUES
          (351,'74AB20CD','Test-Familie','legacy-exact',0,1,'Vials','[{"sku":"74AB20CD","label":"20 mg","dosage":"20 mg","isActive":true,"inventoryArticleId":351}]'),
          (352,'74AB10CD','Test-Familie (10 mg)','legacy-exact',0,1,'Vials',NULL);
        INSERT INTO internal_article_barcodes(article_id,barcode_value,symbology) VALUES (351,'74AB20CD','CODE128'),(352,'74AB10CD','CODE128');
        INSERT INTO order_items(id,order_id,name,dosage,variant,quantity,article_id,price,type) VALUES
          (31,'LEGACY-EXACT','Test-Familie (20 mg)','20 mg','20 mg',3,NULL,80,'peptide'),
          (32,'LEGACY-EXACT','Other product',NULL,NULL,1,109,0,'peptide');
        INSERT INTO stock_history(article_id,order_id,change_type,quantity_before,quantity_after,quantity_change)
          VALUES(109,'LEGACY-EXACT','verkauf',1,0,-1);
        INSERT INTO product_qr_tokens(token,article_id,serial_code) VALUES
          ('legacypackfive',351,'TEST-0005'),('legacypacksix',351,'TEST-0006'),('legacypackseven',351,'TEST-0007'),
          ('legacywrongdose',352,'TEST-0010');
      `);
      const exactLegacy = "/orders/LEGACY-EXACT";
      const legacyLine = async () => (await call(exactLegacy, admin)).lines.find((l:any) => l.sourceId===31);
      assert.equal((await legacyLine()).sku, "74AB20CD");
      await call(exactLegacy+"/scan", admin, scanQr("legacywrongdose"), 409);

      const distinctMovement = await pool.query(`
        INSERT INTO stock_history(article_id,order_id,change_type,quantity_before,quantity_after,quantity_change)
          VALUES(352,'LEGACY-EXACT','verkauf',1,0,-1) RETURNING id
      `);
      assert.equal((await legacyLine()).sku, null);
      await pool.query("DELETE FROM stock_history WHERE id=$1", [distinctMovement.rows[0].id]);

      await pool.query("UPDATE order_items SET is_plug_play=true WHERE id=31");
      assert.equal((await legacyLine()).sku, null);
      await pool.query("UPDATE order_items SET is_plug_play=false WHERE id=31");
      await pool.query("UPDATE articles SET variants=variants::jsonb||variants::jsonb WHERE id=351");
      assert.equal((await legacyLine()).sku, null);
      await pool.query("UPDATE articles SET variants=jsonb_build_array(variants::jsonb->0) WHERE id=351");

      const qrFirst = scanQr("legacypackfive");
      await call(exactLegacy+"/scan", admin, qrFirst);
      await call(exactLegacy+"/scan", admin, qrFirst);
      assert.equal((await legacyLine()).scanned, 1);
      await call(exactLegacy+"/scan", admin, scanQr("legacypacksix"));
      await call(exactLegacy+"/scan", admin, scanQr("legacypackseven"));
      assert.equal((await legacyLine()).scanned, 3);
      const beyond = await call(exactLegacy+"/scan", admin, {sku:"74AB20CD",requestId:randomUUID()}, 409);
      assert.match(beyond.error, /Sollmenge bereits erreicht/);
      assert.equal((await pool.query("SELECT stock FROM articles WHERE id=351")).rows[0].stock, 0);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM stock_history WHERE order_id='LEGACY-EXACT'")).rows[0].n, 1);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM pack_line_articles WHERE item_id=31")).rows[0].n, 0);

      await pool.query(`
        INSERT INTO orders(order_id,status,first_name,last_name,email,phone,street,house_number,zip,city,country,shipping_country,payment_method,order_date,shipping,subtotal,total)
          VALUES('PACK-PP','bezahlt','Test','Person','','','Testweg','1','10115','Berlin','DE','DE','SEPA',now(),0,280,280);
        INSERT INTO order_items(id,order_id,name,dosage,quantity,article_id,price,type,is_plug_play)
          VALUES(41,'PACK-PP','Test P&P','5 mg',4,120,70,'peptide',false);
        INSERT INTO batches(id,article_id,article_name,batch_number) VALUES(201,120,'QR Test','TEST-LOT-B');
        INSERT INTO product_qr_tokens(token,article_id,serial_code,batch_id) VALUES
          ('cartridge0001',120,'PP-0001',200),('cartridge0002',120,'PP-0002',200),('cartridge0003',120,'PP-0003',201);
        INSERT INTO internal_article_barcodes(article_id,barcode_value,symbology) VALUES(120,'23AB5CD','CODE128');
      `);
      const pack = "/orders/PACK-PP";
      await pool.query("UPDATE articles SET name='QR Test (5 mg)' WHERE id=120");
      const first = scanQr("cartridge0001");
      const second = scanQr("cartridge0002");
      const third = scanQr("cartridge0003");
      await call(pack+"/cartridge-label", admin, {requestId:first.requestId}, 404);
      assert.deepEqual((await call(pack+"/scan", admin, first)).cartridgeScans, []);
      const { orderRouter } = await import("./orderRouter.js");
      const editor = orderRouter.createCaller({req:{headers:{}},res:{},user:{id:10,username:"test",role:"admin"}} as any);
      const preparation = {
        orderId:"PACK-PP", items:[{id:41, name:"Test P&P", dosage:"5 mg", quantity:4, articleId:120, price:70, type:"peptide", packAsCartridge:true}],
        subtotal:280, discount:0, shipping:0, total:280,
      };
      await assert.rejects(editor.update(preparation), /ORDER_PACK_CARTRIDGE_ADMIN_REQUIRED/);
      assert.equal((await editor.update({...preparation, adminAmendment:true})).unchanged, false);
      assert.equal((await editor.update({...preparation, adminAmendment:true})).unchanged, true);
      const afterEdit = await call(pack, admin);
      assert.equal(afterEdit.lines[0].scanned, 1);
      assert.deepEqual(afterEdit.cartridgeScans, [{
        requestId:first.requestId,productName:"Test P&P",dosage:"5 mg",batchNumber:"TEST-LOT",labelAvailable:true,
      }]);
      await call(pack+"/scan", admin, first);
      await call(pack+"/scan", admin, second);
      await call(pack+"/scan", admin, third);
      assert.equal((await call(pack, a.secret)).cartridgeScans, undefined);
      assert.equal((await call(pack, staff)).cartridgeScans, undefined);
      await call(pack+"/cartridge-label", a.secret, {requestId:first.requestId}, 403);
      await call(pack+"/cartridge-label", staff, {requestId:first.requestId}, 403);
      const a1 = await call(pack+"/cartridge-label", admin, {requestId:first.requestId});
      const a2 = await call(pack+"/cartridge-label", admin, {requestId:second.requestId});
      const b1 = await call(pack+"/cartridge-label", admin, {requestId:third.requestId});
      assert.equal(a1.dynamicUrl, "HTTPS://Q.369RESEARCH.EU/L/ABCDEF0123456789ABCD");
      assert.equal(a1.dynamicUrl, a2.dynamicUrl);
      assert.notEqual(a1.dynamicUrl, b1.dynamicUrl);
      assert.match(b1.pngDataUrl, /^data:image\/png;base64,/);
      const { scannedProductToken, resolveProductQr } = await import("./productQrScan.js");
      const bToken = await scannedProductToken(pool, b1.dynamicUrl);
      assert.ok(bToken);
      assert.equal((await resolveProductQr(pool, bToken))?.batchId, 201);
      assert.equal((await call(pack+"/cartridge-label",admin,{requestId:third.requestId})).dynamicUrl,b1.dynamicUrl);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM product_qr_tokens WHERE article_id=120 AND is_lot_label")).rows[0].n,2);
      await pool.query(`
        INSERT INTO orders(order_id,status,first_name,last_name,email,phone,street,house_number,zip,city,country,shipping_country,payment_method,order_date,shipping,subtotal,total)
          VALUES('PACK-PP-MANUAL','bezahlt','Test','Person','','','Testweg','1','10115','Berlin','DE','DE','SEPA',now(),0,70,70);
        INSERT INTO order_items(id,order_id,name,dosage,quantity,article_id,price,type,is_plug_play)
          VALUES(42,'PACK-PP-MANUAL','Test P&P','5 mg',1,120,70,'peptide',true);
      `);
      const manualPack = "/orders/PACK-PP-MANUAL";
      const chosenBatch = {itemId:42,batchId:200};
      await call(manualPack+"/cartridge-label", a.secret, chosenBatch, 403);
      await call(manualPack+"/cartridge-label", admin, chosenBatch, 409);
      await pool.query("UPDATE batches SET is_active=0 WHERE id=201");
      await call(manualPack+"/cartridge-label", admin, {...chosenBatch,batchId:201}, 409);
      const manualLabel = await call(manualPack+"/cartridge-label", admin, chosenBatch);
      assert.equal(manualLabel.dynamicUrl, a1.dynamicUrl);
      assert.equal(manualLabel.batchNumber, "TEST-LOT");
      assert.equal((await call(manualPack,admin)).lines[0].scanned,0);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM stock_history WHERE order_id='PACK-PP-MANUAL'")).rows[0].n,0);
      await pool.query("UPDATE batches SET is_active=1 WHERE id=201");
      const unbatched = {sku:"23AB5CD",requestId:randomUUID()};
      const complete = await call(pack+"/scan", admin, unbatched);
      assert.equal(complete.lines[0].scanned,4);
      assert.equal(complete.cartridgeScans.find((row:any)=>row.requestId===unbatched.requestId).labelAvailable,false);
      await call(pack+"/cartridge-label",admin,{requestId:unbatched.requestId},409);
      await call("/orders/Q1/cartridge-label",admin,{requestId:single.requestId},404);
      await pool.query("UPDATE order_items SET quantity=5 WHERE id=41");
      await call(pack+"/cartridge-label",admin,{requestId:first.requestId},404);
      assert.equal((await pool.query("SELECT stock FROM articles WHERE id=120")).rows[0].stock,20);
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM stock_history WHERE order_id='PACK-PP'")).rows[0].n,0);

      await pool.query(`
        INSERT INTO orders(order_id,status,paid_at,first_name,last_name,email,phone,street,house_number,zip,city,country,shipping_country,payment_method,order_date,shipping,subtotal,total)
          VALUES('PARTIAL-TEST','bezahlt',now(),'Test','Person','','','Testweg','1','10115','Berlin','DE','DE','SEPA',now(),0,300,300);
        INSERT INTO order_items(id,order_id,name,quantity,article_id,price,type)
          VALUES(43,'PARTIAL-TEST','Testartikel 10 mg',6,120,50,'peptide');
        UPDATE batches SET remaining_qty=8 WHERE id=200;
      `);
      const partialPath = "/orders/PARTIAL-TEST/partial-shipments";
      const photoData = "data:image/jpeg;base64,/9j/2Q==";
      const partRequest = (quantity: number) => ({
        requestId: randomUUID(), lines: [{ itemId: 43, quantity, batchId: 200 }], weightGrams: 250, photoData,
      });
      await call(partialPath, a.secret, undefined, 403);
      await call(partialPath, admin, partRequest(6), 400);
      const priorLabelCount = bookings;
      const partOneRequest = partRequest(2);
      const partOne = await call(partialPath, admin, partOneRequest);
      assert.equal(partOne.status, "label_ready");
      assert.equal((await call(partialPath, admin, partOneRequest)).id, partOne.id);
      assert.equal(bookings, priorLabelCount + 1);
      assert.equal((await call(partialPath + "/" + partOne.id + "/label", admin)).pdf, labelPdf);
      assert.equal((await call(partialPath, admin)).lines[0].remaining, 6);
      await call(partialPath, admin, partRequest(1), 409);
      assert.equal((await call(partialPath + "/" + partOne.id + "/dispatch", admin, {})).complete, false);
      assert.equal((await call(partialPath + "/" + partOne.id + "/dispatch", admin, {})).complete, false);
      assert.equal((await call(partialPath, admin)).lines[0].remaining, 4);
      assert.equal((await pool.query("SELECT status FROM orders WHERE order_id='PARTIAL-TEST'")).rows[0].status, "bezahlt");
      const { drizzle } = await import("drizzle-orm/node-postgres");
      const { partialShipmentProgress } = await import("./orderPartialShipmentState.js");
      const listed = await partialShipmentProgress(drizzle(pool), ["PARTIAL-TEST"]);
      assert.deepEqual(listed.get("PARTIAL-TEST"), { sent: 2, remaining: 4 });
      assert.equal((await pool.query("SELECT remaining_qty FROM batches WHERE id=200")).rows[0].remaining_qty, 6);
      await call(partialPath, admin, partRequest(5), 409);
      const partTwo = await call(partialPath, admin, partRequest(4));
      assert.notEqual(partTwo.tracking_number, partOne.tracking_number);
      assert.deepEqual(references.slice(-2), ["PARTIAL-TEST-T1", "PARTIAL-TEST-T2"]);
      assert.equal((await call(partialPath + "/" + partTwo.id + "/dispatch", admin, {})).complete, true);
      assert.equal((await call(partialPath + "/" + partTwo.id + "/dispatch", admin, {})).complete, true);
      assert.equal((await call(partialPath, admin)).lines[0].remaining, 0);
      assert.deepEqual((await pool.query("SELECT status,total FROM orders WHERE order_id='PARTIAL-TEST'")).rows[0], { status: "versendet", total: "300.00" });
      assert.equal((await pool.query("SELECT remaining_qty FROM batches WHERE id=200")).rows[0].remaining_qty, 2);
      assert.equal((await pool.query("SELECT quantity FROM order_items WHERE id=43")).rows[0].quantity, 6);

      await call("/operators/" + b.id + "/revoke", admin, {});
      await call("/orders", b.secret, undefined, 401);
    } finally {
      globalThis.fetch = network;
      server.closeAllConnections();
      server.close();
      await closeDb();
    }
  },
);
