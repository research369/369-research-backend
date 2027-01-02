import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import jwt from "jsonwebtoken";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import {
  RPP_EVENT_FEED_AUDIENCE,
  RPP_REFERRAL_SYNC_AUDIENCE,
  assertRppNewCustomerPreflight,
  readRppCheckoutEligibility,
  bindRppReferralInTransaction,
  readRppOrderEvents,
  resolveRppPublicPromo,
  resolveRppReferralCode,
  syncRppPartner,
  verifyRppEventFeedAssertion,
  verifyRppReferralSyncAssertion,
  type RppEventFeedClaims,
  type RppReferralSyncClaims,
} from "./rppReferralService.js";

if (!process.env.RPP_REFERRAL_TEST_SOCKET?.startsWith("/tmp/rpp-referral-test-")) {
  throw new Error("Use isolated RPP referral runner");
}
const pool = new pg.Pool({
  host: process.env.RPP_REFERRAL_TEST_SOCKET,
  port: Number(process.env.RPP_REFERRAL_TEST_PORT),
  user: "ubuntu",
  database: "rpp_referral_test",
});
const db = drizzle(pool);
const signing = "b".repeat(64);
const now = () => Math.floor(Date.now() / 1000);
const partnerA = "11111111-1111-4111-8111-111111111111";
const partnerB = "22222222-2222-4222-8222-222222222222";
const codeA = "RPP-AAAA-AAAA-AAAA-AAAA";
const codeB = "RPP-BBBB-BBBB-BBBB-BBBB";
const syncClaims = (partnerContactId: string, referralCode: string, sponsorContactId: string | null): RppReferralSyncClaims => ({
  iss: "369-rpp", aud: RPP_REFERRAL_SYNC_AUDIENCE, sub: "rpp-partner-sync-v1",
  store_key: "369research", partner_contact_id: partnerContactId,
  sponsor_contact_id: sponsorContactId, referral_code: referralCode,
  route_key: "369-research", iat: now(), exp: now() + 60,
});
const feedClaims = (cursor = 0): RppEventFeedClaims => ({
  iss: "369-rpp", aud: RPP_EVENT_FEED_AUDIENCE, sub: "rpp-order-feed-v1",
  store_key: "369research", cursor, limit: 100, iat: now(), exp: now() + 60,
});

before(async () => {
  await pool.query(`
    CREATE TABLE customers(id serial PRIMARY KEY);
    CREATE TABLE orders(
      id serial UNIQUE NOT NULL,
      order_id varchar(32) PRIMARY KEY,
      store_key text NOT NULL,
      customer_id integer REFERENCES customers(id),
      status text NOT NULL,
      paid_at timestamptz,
      shipped_at timestamptz,
      cancelled_at timestamptz,
      subtotal numeric(10,2) NOT NULL,
      discount numeric(10,2) NOT NULL,
      shipping numeric(10,2) NOT NULL,
      total numeric(10,2) NOT NULL,
      credit_used numeric(10,2) NOT NULL DEFAULT 0,
      kwk_credit_used numeric(10,2) NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )
  `);
  await pool.query(await readFile(new URL("../drizzle/migrations/rpp_0042_referral_feed.sql", import.meta.url), "utf8"));
});

beforeEach(async () => {
  await pool.query("TRUNCATE rpp_order_events,rpp_customer_referrals,rpp_partner_codes,orders,customers RESTART IDENTITY CASCADE");
});

after(async () => {
  await pool.end();
});

test("signed partner sync is idempotent and keeps immutable sponsor/code identity", async () => {
  assert.deepEqual(await syncRppPartner(pool as any, syncClaims(partnerA, codeA, null)), {
    v: 1, status: "ready", partnerContactId: partnerA, code: codeA,
  });
  await syncRppPartner(pool as any, syncClaims(partnerA, codeA, null));
  await syncRppPartner(pool as any, syncClaims(partnerB, codeB, partnerA));
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM rpp_partner_codes")).rows[0].n, 2);
  await assert.rejects(
    syncRppPartner(pool as any, syncClaims(partnerB, "RPP-CCCC-CCCC-CCCC-CCCC", partnerA)),
    /RPP_PARTNER_IDENTITY_CONFLICT/,
  );
  await syncRppPartner(pool as any, syncClaims(
    "33333333-3333-4333-8333-333333333333",
    "RPP-DDDD-DDDD-DDDD-DDDD",
    "44444444-4444-4444-8444-444444444444",
  ));
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM rpp_partner_codes")).rows[0].n, 3);
});

test("active RPP identity is exposed to checkout as the fixed 10 percent newcomer promotion only", async () => {
  assert.equal(await resolveRppPublicPromo(db as any, "RPP-ZZZZ-ZZZZ-ZZZZ-ZZZZ"), null);
  await syncRppPartner(pool as any, syncClaims(partnerA, codeA, null));
  assert.deepEqual(await resolveRppPublicPromo(db as any, codeA.toLowerCase()), {
    valid: true,
    reason: null,
    discountPercent: 10,
    fixedAmount: 0,
    discountType: "percent",
    description: "RPP Neukundenempfehlung",
    isOrderIssuedCode: false,
  });
  await pool.query("UPDATE rpp_partner_codes SET active=false WHERE partner_contact_id=$1", [partnerA]);
  assert.equal(await resolveRppPublicPromo(db as any, codeA), null);
});

test("first order binds permanently, emits idempotent cursor events and refuses a second bonus", async () => {
  await syncRppPartner(pool as any, syncClaims(partnerA, codeA, null));
  await syncRppPartner(pool as any, syncClaims(partnerB, codeB, partnerA));
  const customer = (await pool.query("INSERT INTO customers DEFAULT VALUES RETURNING id")).rows[0];
  await pool.query(
    `INSERT INTO orders(order_id,store_key,customer_id,status,subtotal,discount,shipping,total)
     VALUES('369-RPP-1','369research',$1,'offen',300,30,8,278)`,
    [customer.id],
  );
  const referral = await resolveRppReferralCode(db as any, codeA);
  assert.equal(referral?.partnerContactId, partnerA);
  assert.equal(await readRppCheckoutEligibility(db as any,null),"new");
  await db.transaction(async tx => bindRppReferralInTransaction(tx as any, {
    customerId: customer.id, orderId: "369-RPP-1", referral: referral!,
  }));
  await db.transaction(async tx => bindRppReferralInTransaction(tx as any, {
    customerId: customer.id, orderId: "369-RPP-1", referral: referral!,
  }));
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM rpp_customer_referrals")).rows[0].n, 1);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM rpp_order_events")).rows[0].n, 1);
  await pool.query("UPDATE orders SET status='bezahlt',paid_at=clock_timestamp(),updated_at=clock_timestamp() WHERE order_id='369-RPP-1'");
  const feed = await readRppOrderEvents(pool as any, feedClaims());
  assert.equal(feed.events.length, 2);
  assert.equal(feed.events[0].partnerContactId, partnerA);
  assert.equal(feed.nextCursor, feed.events[1].eventId);
  assert.equal(await readRppCheckoutEligibility(db as any,customer.id),"assigned");
  await assert.rejects(assertRppNewCustomerPreflight(db as any, customer.id), /RPP_ZUORDNUNG_BESTEHT/);
  const other = await resolveRppReferralCode(db as any, codeB);
  await assert.rejects(db.transaction(async tx => bindRppReferralInTransaction(tx as any, {
    customerId: customer.id, orderId: "369-RPP-1", referral: other!,
  })), /RPP_ZUORDNUNG_BESTEHT/);
  await assert.rejects(pool.query("UPDATE rpp_customer_referrals SET partner_contact_id=$1", [partnerB]), /immutable/);
});

test("assertions are audience-bound, short-lived and strict", () => {
  const sync = syncClaims(partnerA, codeA, null);
  const syncToken = jwt.sign(sync, signing, { algorithm: "HS256" });
  assert.equal(verifyRppReferralSyncAssertion(syncToken, signing)?.partner_contact_id, partnerA);
  assert.equal(verifyRppEventFeedAssertion(syncToken, signing), null);
  const feed = feedClaims();
  const feedToken = jwt.sign(feed, signing, { algorithm: "HS256" });
  assert.equal(verifyRppEventFeedAssertion(feedToken, signing)?.cursor, 0);
  assert.equal(verifyRppReferralSyncAssertion(feedToken, signing), null);
  const expired = jwt.sign({ ...feed, iat: now() - 61, exp: now() - 1 }, signing, { algorithm: "HS256" });
  assert.equal(verifyRppEventFeedAssertion(expired, signing), null);
});
