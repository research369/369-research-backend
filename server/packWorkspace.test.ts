import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";
import type { AddressInfo } from "node:net";

// Run only against an explicitly supplied disposable local PostgreSQL database.
test(
  "assigned packing orders, exact scans, private projection and handoff",
  { skip: !process.env.PACK_TEST_DATABASE_URL },
  async () => {
    const url = new URL(process.env.PACK_TEST_DATABASE_URL!);
    assert(["localhost", "127.0.0.1"].includes(url.hostname));
    assert.equal(url.pathname, "/pack_workspace_test");
    process.env.DATABASE_URL = url.href;
    process.env.JWT_SECRET = randomUUID();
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
      CREATE TABLE users(id int primary key,username text,password_hash text,name text,email text,role text,created_at timestamp,updated_at timestamp,last_signed_in timestamp,totp_secret text,totp_enabled int);
      CREATE TABLE articles(id int primary key,sku text unique);
      CREATE TABLE orders(order_id varchar(32) primary key,first_name text,last_name text,company text,street text,house_number text,zip text,city text,country text,delivery_type text,dhl_post_number text,status text,order_date date,total numeric,
        packing_photo_at timestamptz, packing_photo_url text, packing_photo_data text, updated_at timestamp);
      CREATE TABLE order_items(id int primary key,order_id text,name text,variant text,dosage text,type text,quantity int,article_id int,is_plug_play boolean,is_nasal_diy_set boolean,is_nasal_spray boolean);
      CREATE TABLE goodie_assignments(id int primary key,order_id text,article_id int,quantity int,reversed_at timestamp);
      CREATE TABLE internal_article_barcodes(article_id int,barcode_value text,symbology text);
      CREATE TABLE packing_photo_history(order_id text,photo_data text,photo_at timestamptz,source text,created_at timestamptz);
      INSERT INTO users (id,username,role) VALUES(10,'test','admin'),(11,'internal','packing');
      INSERT INTO orders(order_id,status,first_name,total) VALUES('P1','bezahlt','Empfänger A',99),('P2','bezahlt','Empfänger B',79);
      INSERT INTO articles VALUES(109,'36AB100CD'),(110,'23JK10LM');
      INSERT INTO internal_article_barcodes VALUES(109,'36AB100CD','CODE128'),(110,'23JK10LM','CODE128');
      INSERT INTO order_items(id,order_id,name,quantity,article_id) VALUES(1,'P1','Klarname',3,NULL),(2,'P2','Anderer Klarname',1,110);
      INSERT INTO goodie_assignments VALUES(8,'P1',110,1,NULL);
    `);
      await ensurePackWorkspace();
      await ensurePackWorkspace();
      const admin = createToken(10, "admin"),
        staff = createToken(11, "packing");
      const a = await call("/operators", admin, { label: "A" });
      const b = await call("/operators", admin, { label: "B" });
      await call("/operators", a.secret, undefined, 403);
      await call("/orders/P1/assignment", admin, { operatorId: a.id }, 409);
      await call("/orders/P1/bind", admin, { itemId: 1, sku: "36AB100CD" });
      await call("/orders/P1/assignment", admin, { operatorId: a.id });
      await call("/orders/P2/assignment", admin, { operatorId: b.id });
      assert.deepEqual(await call("/orders", a.secret), [{ order_id: "P1" }]);
      await call("/orders/P2", a.secret, undefined, 404);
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
      await call("/orders/P1/complete", a.secret, {
        photoData: "data:image/jpeg;base64,/9j/2Q==",
      });
      assert.deepEqual(await call("/orders", a.secret), []);
      await call("/orders/P1", a.secret, undefined, 404);
      assert.equal(
        (await pool.query("SELECT status FROM orders WHERE order_id='P1'"))
          .rows[0].status,
        "bezahlt",
      );
      assert.equal(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM packing_photo_history",
          )
        ).rows[0].n,
        1,
      );
      await call("/operators/" + b.id + "/revoke", admin, {});
      await call("/orders", b.secret, undefined, 401);
    } finally {
      server.closeAllConnections();
      server.close();
      await closeDb();
    }
  },
);
