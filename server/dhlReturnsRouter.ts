import { Router, type Request, type Response, type NextFunction, type RequestHandler } from "express";
import { getUserFromRequest } from "./auth.js";
import { requireWawiAdmin } from "./dhlExpressRouter.js";
import { ENV } from "./env.js";
import { DhlReturnsService, DhlReturnsError } from "./dhlReturnsService.js";
import { PgDhlReturnsStore } from "./dhlReturnsStore.js";

/** Injection is only for isolated tests; production always uses the existing admin JWT guard. */
export function createDhlReturnsRouter(service = new DhlReturnsService(new PgDhlReturnsStore()), authorize: RequestHandler = requireWawiAdmin) {
  const router = Router();
  const base = "/api/shipping/dhl/returns";
  router.use(base, (req: Request, res: Response, next: NextFunction) => {
    res.set("Cache-Control", "private, no-store");
    Promise.resolve(authorize(req, res, next)).catch(() => res.status(503).json({ success: false, code: "AUTH_UNAVAILABLE", error: "Sitzung konnte nicht geprüft werden." }));
  });
  const route = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res) => {
    void fn(req, res).catch(error => {
      if (error instanceof DhlReturnsError) {
        res.status(error.status).json({ success: false, code: error.code, error: error.message }); return;
      }
      // Never log raw DB/HTTP errors or return their messages: they can contain credentials.
      res.status(503).json({ success: false, code: "RETURNS_UNAVAILABLE", error: "Retourenvorgang derzeit nicht verfügbar. Gespeicherten Status prüfen; kein zweites Label bestellen." });
    });
  };
  const actor = async (req: Request) => { const user = await getUserFromRequest(req); return String(user?.id ?? "admin"); };
  router.get(`${base}/locations`, route(async (_req, res) => res.json({ success: true, locations: await service.locations(), sandbox: ENV.dhlSandbox })));
  router.get(base, route(async (_req, res) => res.json({ success: true, returns: await service.list() })));
  router.get(`${base}/by-request/:requestId`, route(async (req, res) => res.json({ success: true, return: await service.byRequest(String(req.params.requestId)) })));
  router.get(`${base}/:id`, route(async (req, res) => res.json({ success: true, return: await service.get(String(req.params.id)) })));
  router.post(base, route(async (req, res) => res.json({ success: true, return: await service.draft(req.body, await actor(req)) })));
  router.post(`${base}/:id/label`, route(async (req, res) => { const result = await service.label(String(req.params.id), req.body, await actor(req)); res.status(result.httpStatus).json(result.body); }));
  router.get(`${base}/:id/document`, route(async (req, res) => {
    if (req.query.type !== "pdf" && req.query.type !== "qr") throw new DhlReturnsError(400, "INVALID_INPUT", "Dokumenttyp muss pdf oder qr sein.");
    const type = req.query.type;
    const bytes = await service.document(String(req.params.id), type);
    res.set({ "Content-Type": type === "pdf" ? "application/pdf" : "image/png", "Content-Disposition": `attachment; filename="dhl-retoure.${type === "pdf" ? "pdf" : "png"}"`, "Content-Length": String(bytes.length), "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store" });
    res.send(bytes);
  }));
  return router;
}
export const dhlReturnsRouter = createDhlReturnsRouter();
