import assert from "node:assert/strict";
import test, { after, before, beforeEach, mock } from "node:test";
import { readFileSync } from "node:fs";
import pg from "pg";
import { ENV } from "./env.js";
import { closeDb } from "./db.js";
import { orderRouter } from "./orderRouter.js";
import { kwkRouter } from "./kwkRouter.js";
import { redeemCreditInTransaction } from "./kwkService.js";
import {
  assertCustomerPartnerBenefitsAllowed,
  isCustomerPartnerBenefitBlocked,
  type PartnerBenefitBlockQuery,
} from "./customerPartnerBenefitBlock.js";

const blocked = { email: "restricted@example.invalid", phone: "+41 79 123 45 67" };
const other = { email: "ordinary@example.invalid", phone: "+49 1234567890" };
const benefits = [
  { partnerCode: "OTHER-CREATOR" }, { partnerNumber: "OWN-9" },
  { creditUsed: 1 }, { partnerDiscount: 1 }, { kwkCode: "KWK-OTHER" },
  { kwkCreditUsed: 1 }, { kwkDiscount: 1 },
];
const matches = (values: unknown[] = []) => values[0] === blocked.email || values[1] === "41791234567";
const executor: PartnerBenefitBlockQuery = {
  async query(text, values) {
    assert.match(text, /FROM partner_benefit_blocks/);
    assert.match(text, /LOWER\(TRIM\(customer_email\)\)/);
    assert.match(text, /regexp_replace\(COALESCE\(customer_phone/);
    assert.match(text, /\$1::text <> ''/);
    assert.match(text, /\$2::text <> ''/);
    return { rows: matches(values) ? [{ partner_id: 9 }] : [] };
  },
};

test("exact normalized email or nonempty phone matches; unrelated and absent contacts do not", async () => {
  assert.equal(await isCustomerPartnerBenefitBlocked({ email: "  RESTRICTED@EXAMPLE.INVALID ", phone: "" }, executor), true);
  assert.equal(await isCustomerPartnerBenefitBlocked({ email: other.email, phone: "+41 (79) 123-45-67" }, executor), true);
  assert.equal(await isCustomerPartnerBenefitBlocked(other, executor), false);
  assert.equal(await isCustomerPartnerBenefitBlocked({ email: "notrestricted@example.invalid", phone: "" }, executor), false);
  assert.equal(await isCustomerPartnerBenefitBlocked({ email: "", phone: "---" }, executor), false);
});

test("every derived benefit is rejected for restricted identities but allowed for others", async () => {
  for (const benefit of benefits) {
    await assert.rejects(assertCustomerPartnerBenefitsAllowed({ customer: blocked, ...benefit }, executor), /PARTNER_VORTEILE_GESPERRT/);
    await assert.doesNotReject(assertCustomerPartnerBenefitsAllowed({ customer: other, ...benefit }, executor));
  }
});

test("ordinary orders, general promos, global offers and zero/blank benefit fields never query restrictions", async () => {
  const noQuery: PartnerBenefitBlockQuery = { async query() { throw Error("UNNECESSARY_QUERY"); } };
  await assert.doesNotReject(assertCustomerPartnerBenefitsAllowed({ customer: blocked }, noQuery));
  const general = { customer: blocked, discountCode: "GENERAL", discount: 10, subtotal: 100,
    partnerCode: " ", partnerNumber: null, creditUsed: 0, partnerDiscount: 0,
    kwkCode: null, kwkCreditUsed: 0, kwkDiscount: 0 };
  await assert.doesNotReject(assertCustomerPartnerBenefitsAllowed(general, noQuery));
});

test("restriction DB failure fails closed only for attempted derived benefits", async () => {
  const unavailable: PartnerBenefitBlockQuery = { async query() { throw Error("DB_UNAVAILABLE"); } };
  await assert.rejects(assertCustomerPartnerBenefitsAllowed({ customer: blocked, partnerCode: "OTHER" }, unavailable), /DB_UNAVAILABLE/);
  await assert.doesNotReject(assertCustomerPartnerBenefitsAllowed({ customer: blocked }, unavailable));
});

const originalDatabaseUrl = ENV.databaseUrl;
const originalKwkFlag = process.env.FEATURE_KWK_ENABLED;
let calls: string[] = [];
let writes = 0;
let externalCalls = 0;
let successfulPreview = false;
function drizzleRow(text: string, values: Record<string, unknown>) {
  return [...text.slice(0, text.toLowerCase().indexOf(" from ")).matchAll(/"([^"]+)"/g)].map(match => values[match[1]] ?? null);
}
before(async () => {
  // Mock every driver operation before initializing a pool: no network or writes.
  mock.method(pg.Pool.prototype as any, "query", async (query: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
    const text = typeof query === "string" ? query : query.text;
    calls.push(text);
    if (!/^\s*select\b/i.test(text)) { writes++; throw Error("WRITE_FORBIDDEN"); }
    if (/FROM partner_benefit_blocks/i.test(text)) return { rows: matches(values || (typeof query === "string" ? undefined : query.values)) ? [{ partner_id: 9 }] : [] };
    if (successfulPreview) {
      if (/from "articles"/i.test(text)) return { rows: [drizzleRow(text, {
        id: 1, sku: "SYNTHETIC", shop_product_id: "synthetic", name: "Synthetic cosmetic", category: "Kosmetik",
        categories: ["Kosmetik"], shop_visible: 1, is_active: 1, stock: 20, selling_price: "100.00", variants: [],
      })] };
      if (/from "promo_codes"/i.test(text)) return { rows: [drizzleRow(text, {
        id: 1, code: "GENERAL", discount_type: "percent", percentage: "10.00", fixed_amount: "0.00",
        min_order: "0.00", max_uses: 0, current_uses: 0, is_active: 1,
      })] };
      if (/from "shop_settings"/i.test(text)) return { rows: [drizzleRow(text, { key: "address_validation_enabled", value: "false" })] };
      if (/FROM customer_order_blocks/i.test(text)) return { rows: [] };
    }
    if (/from "customers"|from "shop_settings"|FROM shop_settings/i.test(text)) return { rows: [] };
    if (/from "articles"/i.test(text)) throw Error("REGULAR_PRICING_REACHED_NO_WRITES");
    if (/from "promo_codes"/i.test(text)) throw Error("GENERAL_PROMO_VALIDATION_REACHED_NO_WRITES");
    if (/FROM partner_codes|from "partners"/i.test(text)) throw Error("OTHER_CUSTOMER_BENEFIT_VALIDATION_REACHED_NO_WRITES");
    throw Error(`UNEXPECTED_QUERY: ${text}`);
  });
  mock.method(pg.Pool.prototype as any, "connect", async () => { writes++; throw Error("TRANSACTION_FORBIDDEN"); });
  mock.method(pg.Pool.prototype as any, "end", async () => {});
  mock.method(globalThis, "fetch", async () => { externalCalls++; throw Error("HTTP_FORBIDDEN"); });
  await closeDb();
  ENV.databaseUrl = "postgresql://mock:mock@127.0.0.1:1/mock_no_network";
  process.env.FEATURE_KWK_ENABLED = "true";
});
beforeEach(() => { calls = []; writes = 0; externalCalls = 0; successfulPreview = false; });
after(async () => {
  await closeDb(); ENV.databaseUrl = originalDatabaseUrl;
  if (originalKwkFlag === undefined) delete process.env.FEATURE_KWK_ENABLED;
  else process.env.FEATURE_KWK_ENABLED = originalKwkFlag;
  mock.restoreAll();
});
function checkout(preview: boolean, customer: typeof blocked, extra: Record<string, unknown> = {}) {
  const caller = orderRouter.createCaller({ req: { headers: {} }, res: {}, user: null,
    ...(preview ? { operationsPreview: {} } : {}) } as any);
  return caller.create({
    orderSource: "shop", items: [{ name: "Synthetic", price: 100, quantity: 1, type: "vial", shopProductId: "synthetic" }],
    customer: { firstName: "Synthetic", lastName: "Customer", ...customer,
      street: "Test", houseNumber: "1", zip: "10115", city: "Berlin", country: "Deutschland" },
    subtotal: 100, discount: 0, discountCode: null, shipping: 8, shippingCountry: "de",
    total: 108, paymentMethod: "SEPA", date: "2026-11-30", ...extra,
  } as any);
}
function noWrites() { assert.equal(writes, 0); assert.equal(externalCalls, 0); }
function causedBy(message: string) {
  return (error: any) => {
    for (let cause = error; cause; cause = cause.cause) if (cause.message === message) return true;
    return false;
  };
}
for (const preview of [false, true]) {
  test(`${preview ? "preview" : "real create"}: all benefits reject before validation, pricing, stock, orders or communications`, async () => {
    for (const benefit of benefits) await assert.rejects(checkout(preview, blocked, benefit), /PARTNER_VORTEILE_GESPERRT/);
    assert.equal(calls.length, benefits.length);
    assert(calls.every(text => /FROM partner_benefit_blocks/.test(text)));
    noWrites();
  });
  test(`${preview ? "preview" : "real create"}: phone-only identity still blocks benefits`, async () => {
    await assert.rejects(checkout(preview, { email: "", phone: "+41 (79) 123-45-67" }, { partnerCode: "OTHER" }), /PARTNER_VORTEILE_GESPERRT/);
    noWrites();
  });
  test(`${preview ? "preview" : "real create"}: regular and general-promo orders retain their normal paths`, async () => {
    await assert.rejects(checkout(preview, blocked), causedBy("REGULAR_PRICING_REACHED_NO_WRITES"));
    await assert.rejects(checkout(preview, blocked, { discountCode: "GENERAL" }), causedBy("GENERAL_PROMO_VALIDATION_REACHED_NO_WRITES"));
    assert(!calls.some(text => /FROM partner_benefit_blocks/.test(text)));
    noWrites();
  });
  test(`${preview ? "preview" : "real create"}: other customers retain partner-code validation`, async () => {
    await assert.rejects(checkout(preview, other, { partnerCode: "OTHER" }), /OTHER_CUSTOMER_BENEFIT_VALIDATION_REACHED_NO_WRITES/);
    noWrites();
  });
}

test("productive KWK re-registration rejects the restricted email or phone before hashing/transaction writes", async () => {
  const caller = kwkRouter.createCaller({ req: { headers: {} }, res: {}, user: null } as any);
  for (const customer of [blocked, { email: other.email, phone: blocked.phone }]) {
    await assert.rejects(caller.register({ name: "Synthetic Customer", ...customer,
      password: "synthetic-password", passwordConfirm: "synthetic-password", agreeToTerms: true }), /PARTNER_VORTEILE_GESPERRT/);
  }
  assert(calls.every(text => /FROM partner_benefit_blocks/.test(text)));
  noWrites();
});

test("trusted real checkout preview succeeds at regular catalogue price and with general promo for the restricted customer", async () => {
  successfulPreview = true;
  const regular: any = await checkout(true, blocked);
  assert.equal(regular.operationsPreview.subtotal, 100);
  assert.equal(regular.operationsPreview.discount, 0);
  assert.equal(regular.operationsPreview.total, 108);
  const promo: any = await checkout(true, blocked, { discountCode: "GENERAL" });
  assert.equal(promo.operationsPreview.subtotal, 100);
  assert.equal(promo.operationsPreview.discount, 10);
  assert.equal(promo.operationsPreview.total, 98);
  assert.deepEqual(promo.operationsPreview.discountBreakdown.map((entry: any) => entry.source), ["promotion_code"]);
  assert(!calls.some(text => /FROM partner_benefit_blocks/.test(text)));
  noWrites();
});

test("direct KWK redemption also rejects a restricted wallet owner before any financial write", async () => {
  const queries: string[] = [];
  const client = { async query(text: string, values?: unknown[]) {
    queries.push(text);
    if (/FROM orders/i.test(text)) return { rows: [{ status: "offen", kwk_credit_owner_id: 7, kwk_credit_requested: "1.00" }] };
    if (/pg_advisory_xact_lock/i.test(text)) return { rows: [] };
    if (/FROM kwk_accounts/i.test(text)) return { rows: [{ id: 7, ...blocked }] };
    if (/FROM partner_benefit_blocks/i.test(text)) return executor.query(text, values);
    throw Error("FINANCIAL_WRITE_OR_BALANCE_ACCESS_FORBIDDEN");
  } };
  await assert.rejects(redeemCreditInTransaction(7, "synthetic", 1, client as any), /PARTNER_VORTEILE_GESPERRT/);
  assert(queries.every(text => /^\s*SELECT/i.test(text)));
  noWrites();
});

test("canonical checkout and all its previews run the restriction before code lookup or any order transaction", () => {
  const source = readFileSync(new URL("./orderRouter.ts", import.meta.url), "utf8");
  const guard = source.indexOf("await assertCustomerPartnerBenefitsAllowed(input)");
  assert(guard > 0);
  for (const marker of ["await resolveActivePartnerCode(input.partnerCode)", "await checkCustomerCreationMaintenance", "if(ctx.operationsPreview){", "await db.transaction("]) {
    assert(guard < source.indexOf(marker), marker);
  }
});
