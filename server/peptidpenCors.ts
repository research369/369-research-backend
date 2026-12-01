import type { Request } from "express";
import type { CorsOptions } from "cors";

/** Owner-approved exact origins. No wildcard previews, cookies or admin trust. */
export const PEPTIDPEN_PUBLIC_ORIGINS: ReadonlySet<string> = new Set([
  "https://peptidpen.de",
  "https://peptidpen-staging--peptidpen.netlify.app",
]);

const PUBLIC_METHODS = new Map<string, string>([
  ["/api/trpc/article.shopProducts", "GET"],
  ["/api/trpc/article.shopArticle", "GET"],
  ["/api/trpc/shopSettings.getShopStatus", "GET"],
  ["/api/trpc/shopSettings.getBankTransferPresentation", "GET"],
  ["/api/trpc/order.checkoutStatus", "GET"],
  ["/api/trpc/order.create", "POST"],
  ["/api/trpc/order.peptidpenPreview", "POST"],
]);
type BrowserRequest = Pick<Request, "headers" | "method" | "path">;

export function isPeptidpenPublicRequest(req: BrowserRequest): boolean {
  if (!req.headers.origin || !PEPTIDPEN_PUBLIC_ORIGINS.has(req.headers.origin)) return false;
  // Browser calls must be anonymous. Do not widen WaWi/session authorization.
  if (req.headers.authorization) return false;
  const method = req.method === "OPTIONS"
    ? req.headers["access-control-request-method"] : req.method;
  if (typeof method !== "string" || PUBLIC_METHODS.get(req.path) !== method) return false;
  if (req.method === "OPTIONS") {
    const headers = req.headers["access-control-request-headers"];
    if (headers !== undefined && (typeof headers !== "string" || headers.split(",").some(header => header.trim().toLowerCase() !== "content-type"))) return false;
  }
  return true;
}

/** Existing first-party policy is unchanged. Peptidpen only receives the
 * separately scoped anonymous public API; guardCookieOrigin remains unchanged.
 */
export function browserCorsOptions(req: BrowserRequest, trustedOrigins: ReadonlySet<string>): CorsOptions {
  if (req.headers.origin && trustedOrigins.has(req.headers.origin)) return {
    origin: true, credentials: true,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  };
  if (isPeptidpenPublicRequest(req)) return {
    origin: true, credentials: false,
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type"],
  };
  return { origin: false };
}
