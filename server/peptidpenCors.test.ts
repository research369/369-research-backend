import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import express, { type Request } from "express";
import cors from "cors";
import { browserCorsOptions, isPeptidpenPublicRequest, PEPTIDPEN_PUBLIC_ORIGINS } from "./peptidpenCors.js";
import { allowedBrowserOrigins, cookieRequestIsTrusted, guardCookieOrigin } from "./requestSecurity.js";

const mainshop = "https://www.369research.eu";
const shop = "https://peptidpen.de";
const staging = "https://peptidpen-staging--peptidpen.netlify.app";
const trusted = allowedBrowserOrigins(mainshop, true);
const request = (origin: string, path = "/api/trpc/article.shopProducts", method = "GET", headers: Record<string, string> = {}) => ({ headers: { origin, ...headers }, path, method });

test("exactly the approved production and stable staging origins are added", () => {
  assert.deepEqual([...PEPTIDPEN_PUBLIC_ORIGINS], [shop, staging]);
  for (const origin of [shop, staging]) {
    assert.equal(isPeptidpenPublicRequest(request(origin)), true);
    assert.equal(browserCorsOptions(request(origin), trusted).credentials, false);
  }
});
test("foreign domains, random previews, suffix attacks and ports stay denied", () => {
  for (const origin of ["https://evil.example", "https://peptidpen.de.evil.example", "https://www.peptidpen.de", "https://peptidpen.de:444", "http://peptidpen.de", "https://123456789012345678901234--peptidpen.netlify.app", "https://other--peptidpen.netlify.app", `${staging}.evil.example`, "null"]) {
    assert.equal(browserCorsOptions(request(origin), trusted).origin, false, origin);
  }
});
test("only exact public routes/methods pass, including preflight", () => {
  for (const [path, method] of [["article.shopProducts", "GET"], ["article.shopArticle", "GET"], ["shopSettings.getShopStatus", "GET"], ["shopSettings.getBankTransferPresentation", "GET"], ["order.checkoutStatus", "GET"], ["order.create", "POST"], ["order.peptidpenPreview", "POST"]]) {
    const route = `/api/trpc/${path}`;
    assert.equal(isPeptidpenPublicRequest(request(shop, route, method)), true);
    assert.equal(isPeptidpenPublicRequest(request(staging, route, "OPTIONS", {"access-control-request-method":method,"access-control-request-headers":"content-type"})), true);
  }
  for (const path of ["/api/trpc/article.list", "/api/trpc/article.update", "/api/trpc/order.list", "/api/trpc/order.get", "/api/trpc/order.cancel", "/api/trpc/order.matchBunqPayments", "/api/trpc/shopSettings.getBankTransferPaymentInstructions", "/api/auth/login", "/api/trpc/article.shopProducts,order.list", "/api/trpc/article.shopProducts/extra"]) {
    assert.equal(isPeptidpenPublicRequest(request(shop, path)), false, path);
  }
  for (const method of ["POST", "PUT", "DELETE", "HEAD"]) assert.equal(isPeptidpenPublicRequest(request(shop, undefined, method)), false);
  assert.equal(isPeptidpenPublicRequest(request(shop, "/api/trpc/order.create", "GET")), false);
  assert.equal(isPeptidpenPublicRequest(request(shop, "/api/trpc/order.peptidpenPreview", "GET")), false);
});
test("authorization/internal headers and unapproved preflights stay denied", () => {
  assert.equal(isPeptidpenPublicRequest(request(shop, undefined, "GET", {authorization:"Bearer synthetic-test"})), false);
  for (const header of ["authorization", "x-wawi-key", "content-type, authorization"]) {
    assert.equal(isPeptidpenPublicRequest(request(shop, undefined, "OPTIONS", {"access-control-request-method":"GET","access-control-request-headers":header})), false);
  }
  assert.equal(isPeptidpenPublicRequest(request(shop, undefined, "OPTIONS")), false);
});
test("existing mainshop CORS and cookie trust are unchanged", () => {
  const options = browserCorsOptions(request(mainshop, "/api/trpc/article.list", "POST", {authorization:"Bearer synthetic-test"}), trusted);
  assert.equal(options.origin, true);
  assert.equal(options.credentials, true);
  assert.deepEqual(options.allowedHeaders, ["Content-Type", "Authorization"]);
  for (const origin of [shop, staging]) {
    assert.equal(trusted.has(origin), false);
    assert.equal(cookieRequestIsTrusted(request(origin), trusted), false);
  }
  assert.equal(cookieRequestIsTrusted(request(mainshop), trusted), true);
});
test("HTTP preview: public data allowed without cookies; internal routes and sessions stay blocked", async () => {
  // Only a synthetic local fixture server. No production imports, DB or provider calls.
  const app = express();
  app.use(cors<Request>((req, done) => done(null, browserCorsOptions(req, trusted))));
  app.use(guardCookieOrigin);
  app.get("/api/trpc/article.shopProducts", (_req, res) => res.json({ fixture:true }));
  app.get("/api/trpc/order.list", (_req, res) => res.status(401).json({fixture:"auth-required"}));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const publicResponse = await fetch(`${base}/api/trpc/article.shopProducts`, {headers:{Origin:staging}});
    assert.equal(publicResponse.status, 200);
    assert.equal(publicResponse.headers.get("access-control-allow-origin"), staging);
    assert.equal(publicResponse.headers.get("access-control-allow-credentials"), null);
    const blocked = await fetch(`${base}/api/trpc/order.list`, {headers:{Origin:staging}});
    assert.equal(blocked.headers.get("access-control-allow-origin"), null);
    const cookieResponse = await fetch(`${base}/api/trpc/article.shopProducts`, {headers:{Origin:shop,Cookie:"369_session=synthetic-test"}});
    assert.equal(cookieResponse.status, 403);
    const preflight = await fetch(`${base}/api/trpc/order.create`, {method:"OPTIONS",headers:{Origin:shop,"Access-Control-Request-Method":"POST","Access-Control-Request-Headers":"content-type"}});
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), shop);
    assert.equal(preflight.headers.get("access-control-allow-credentials"), null);
    const original = await fetch(`${base}/api/trpc/article.shopProducts`, {headers:{Origin:mainshop}});
    assert.equal(original.headers.get("access-control-allow-origin"), mainshop);
    assert.equal(original.headers.get("access-control-allow-credentials"), "true");
  } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});
