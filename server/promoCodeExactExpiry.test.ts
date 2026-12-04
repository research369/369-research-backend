import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";

if (process.env.DATABASE_URL !== "" || process.env.RAILWAY_DB_URL
  || process.env.DOTENV_CONFIG_PATH !== "/dev/null") {
  throw new Error("SANITIZED_DB_FREE_TEST_REQUIRED");
}

const { promoCodeRouter, isPromoCodeExpired } = await import("./promoCodeRouter.js");
const createInput = promoCodeRouter.create._def.inputs[0];
const updateInput = promoCodeRouter.update._def.inputs[0];
assert.ok(createInput instanceof z.ZodObject);
assert.ok(updateInput instanceof z.ZodObject);

const createBase = { code: "XMAS36915%", discountType: "percent", percentage: 15 };
const updateBase = { id: 1 };

for (const { name, schema, base } of [
  { name: "create", schema: createInput, base: createBase },
  { name: "update", schema: updateInput, base: updateBase },
]) {
  test(`${name} native input accepts exact-expiry flags 0 and 1`, () => {
    for (const validUntilExact of [0, 1]) {
      const parsed = schema.parse({ ...base, validUntilExact });
      assert.equal(parsed.validUntilExact, validUntilExact);
    }
  });

  test(`${name} native input rejects invalid exact-expiry flags`, () => {
    for (const validUntilExact of [-1, 2, 0.5, "0", "1", null, true, false, NaN, Infinity, -Infinity, {}, []]) {
      assert.equal(schema.safeParse({ ...base, validUntilExact }).success, false);
    }
  });
}

test("create defaults to legacy expiry and update leaves omitted flag unchanged", () => {
  assert.equal(createInput.parse(createBase).validUntilExact, 0);
  assert.equal(updateInput.parse(updateBase).validUntilExact, undefined);
  assert.equal(Object.hasOwn(updateInput.parse(updateBase), "validUntilExact"), false);
});

test("exact expiry includes Berlin December month-end and expires one millisecond later", () => {
  const validUntil = new Date("2026-12-31T23:59:59.999+01:00");
  assert.equal(validUntil.toISOString(), "2026-12-31T22:59:59.999Z");
  const code = { validUntil, validUntilExact: 1 };
  assert.equal(isPromoCodeExpired(code, new Date("2026-12-31T22:59:59.998Z")), false);
  assert.equal(isPromoCodeExpired(code, new Date("2026-12-31T22:59:59.999Z")), false);
  assert.equal(isPromoCodeExpired(code, new Date("2026-12-31T23:00:00.000Z")), true);
});

test("legacy expiry without exact flag retains local end-of-day behavior", () => {
  const validUntil = new Date(2026, 11, 31, 10);
  for (const code of [{ validUntil }, { validUntil, validUntilExact: 0 }]) {
    assert.equal(isPromoCodeExpired(code, new Date(2026, 11, 31, 23, 59, 59, 999)), false);
    assert.equal(isPromoCodeExpired(code, new Date(2027, 0, 1)), true);
  }
});
