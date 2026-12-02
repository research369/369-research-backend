import { Router } from "express";
import rateLimit from "express-rate-limit";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { getPool } from "./db.js";
import { syncRppPartner, verifyRppReferralSyncAssertion } from "./rppReferralService.js";

const bodySchema = z.object({ assertion: z.string().min(1).max(4096) }).strict();

function configuredSecrets(env: NodeJS.ProcessEnv) {
  const bearer = env.RPP_WAWI_READ_SECRET;
  const signing = env.RPP_WAWI_ASSERTION_SECRET;
  if (!bearer || !signing || !/^[a-f0-9]{64}$/i.test(bearer) || !/^[a-f0-9]{64}$/i.test(signing) || bearer === signing) return null;
  return { bearer, signing };
}

function equal(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function createRppSyncRouter(options: {
  env?: NodeJS.ProcessEnv;
  getPool?: typeof getPool;
  limit?: number;
} = {}) {
  const env = options.env ?? process.env;
  const poolProvider = options.getPool ?? getPool;
  const router = Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    res.set("Pragma", "no-cache");
    next();
  });
  router.use(rateLimit({
    windowMs: 60_000,
    limit: options.limit ?? 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: () => "rpp-sync",
    message: { error: "rate_limited" },
  }));
  router.use((req, res, next) => {
    const secrets = configuredSecrets(env);
    if (!secrets) return void res.status(503).json({ error: "rpp_not_configured" });
    if (req.get("origin")) return void res.status(403).json({ error: "server_to_server_only" });
    const auth = req.get("authorization");
    if (!auth?.startsWith("Bearer ") || !equal(auth.slice(7), secrets.bearer)) {
      return void res.status(401).json({ error: "unauthorized" });
    }
    if (req.method !== "POST" || req.path !== "/partner") {
      return void res.status(405).json({ error: "partner_sync_only" });
    }
    if (Object.keys(req.query).length) return void res.status(400).json({ error: "invalid_request" });
    next();
  });
  router.post("/partner", async (req, res) => {
    const body = bodySchema.safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: "invalid_request" });
    const assertion = verifyRppReferralSyncAssertion(
      body.data.assertion,
      configuredSecrets(env)!.signing,
    );
    if (!assertion) return void res.status(401).json({ error: "invalid_assertion" });
    try {
      const pool = await poolProvider();
      if (!pool) return void res.status(503).json({ error: "wawi_unavailable" });
      res.status(200).json(await syncRppPartner(pool as any, assertion));
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (["RPP_PARTNER_IDENTITY_CONFLICT", "RPP_SPONSOR_NOT_READY", "RPP_PARTNER_INACTIVE"].includes(code)) {
        return void res.status(409).json({ error: code });
      }
      res.status(503).json({ error: "wawi_unavailable" });
    }
  });
  return router;
}

export const rppSyncRouter = createRppSyncRouter();
