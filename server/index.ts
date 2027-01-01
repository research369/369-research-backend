import {leadCampaignPublicRouter} from './leadCampaignRoutes.js';
import {initialiseLeadCampaigns,startLeadCampaignWorker} from './leadCampaignRuntime.js';
import {ensurePriorityOrderIntegritySchema,isPriorityOrderIntegrityReady} from './priorityOrderIntegrity.js';
import { ensureAccountSecuritySchema, isAccountSecuritySchemaReady } from "./accountSecuritySchema.js";
import { applyManuelPartnerBenefitBlock } from './partnerBenefitBlockMigration.js';
import {customerCreationActivity} from './customerCreationMaintenance.js';
import { allHardeningSchemasReady, releaseHardeningReadiness } from './releaseHardeningReadiness.js';
// Zeitzone auf Deutschland setzen (muss vor allen anderen Imports stehen)
process.env.TZ = "Europe/Berlin";

/**
 * 369 Research Backend – Express + tRPC Server
 * Standalone deployment for Railway
 */
import express from "express";
import cors from "cors";
import { allowedBrowserOrigins, guardCookieOrigin, retiredMailRelay } from "./requestSecurity.js";
import { browserCorsOptions } from "./peptidpenCors.js";
import rateLimit from "express-rate-limit";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { ENV } from "./env.js";
import { appRouter } from "./routers.js";
import { getUserFromRequest, handleLogin, handleLogout, handleMe, seedAdminUser } from "./auth.js";
import { getPool } from "./db.js";
import { checkDatabaseReadiness, softwareReleaseCheck, serverSoftwareReleaseCheck } from "./databaseReadiness.js";
import type { Context } from "./trpc.js";
import { startBackupScheduler } from "./backupService.js";
import { reconcilePaidKwkCredits } from "./kwkCreditReconciliation.js";
import { dhlExpressRouter } from "./dhlExpressRouter.js";
import { dhlReturnsRouter } from "./dhlReturnsRouter.js";
import { startWisePaymentWorker } from './wisePaymentService.js';
import { startWidgetStatusMailJob } from './widgetStatusMailJob.js';
import { trackingRouter } from "./trackingRouter.js";
import { checkoutErrorRouter, ensureCheckoutFailureSchema } from "./checkoutErrorRouter.js";
import { packingPhotoRouter } from "./packingPhotoRouter.js";
import { resendWebhookRouter } from "./resendWebhookRouter.js";
import { wiseWebhookRouter } from "./wiseWebhookRouter.js";
import { ensureCrmCommunicationSchema } from "./crmCommunicationSchema.js";
import { ensureCustomerIntegritySchema } from "./customerIntegritySchema.js";
import { archiveLegacyDuplicateQueue } from "./customerIntegrityService.js";
import { ensureCommunicationTemplateSchema } from "./communicationTemplateSchema.js";
import { ensureNasalDiySetSchema } from "./nasalDiySetSchema.js";
import { ensureAddressValidationSchema } from "./addressValidationSchema.js";
import { ensureCustomerDossierSchema } from "./customerDossierSchema.js";
import { ensureQrCampaignSchema } from "./qrCampaignSchema.js";
import { ensureProductQrSchema } from "./productQrSchema.js";
import { ensurePackWorkspace, packWorkspace } from "./packWorkspace.js";
import { ensureInternalBarcodeSchema } from "./internalBarcodeSchema.js";
import { ensureDiscountProvenanceSchema } from "./discountProvenanceSchema.js";
import { ensureShipmentLabelOverrideConfig } from "./shipmentLabelOverrideConfig.js";
import { ensurePartnerAddressRequestSchema } from "./partnerAddressRequestSchema.js";
import { ensurePartnerProgramSchema } from "./partnerProgramSchema.js";
import { applyDanielShortPartnerCodeMigration } from "./partnerCodeReplacementMigration.js";
import { ensureOrderRecipientCorrectionSchema, repairFinnPickupOrder } from "./orderRecipientCorrectionSchema.js";
import { repairFinnCurrentShippingAddress } from "./finnCurrentShippingAddressRepair.js";
import { ensurePartnerFinancialSchema, isPartnerFinancialSchemaReady } from "./partnerFinancialSchema.js";
import { ensureFollowUpTermsSchema } from "./followUpTermsSchema.js";
import { qrRedirectRouter } from "./qrRedirectRouter.js";
import { productQrPublicRouter } from "./productQrRouter.js";
import { ensurePeps4petsCheckoutSchema, isPeps4petsCheckoutSchemaReady } from "./peps4petsCheckoutSchema.js";
import { ensureGoodieSchema } from "./goodieSchema.js";
import { ensureCustomerOrderBlockSchema } from "./customerOrderBlockService.js";
import { ensureCustomerPromoAssignmentSchema } from "./customerPromoAssignmentService.js";
import { ensurePersonalPromoExpiryReminderSchema, syncPersonalPromoExpiryReminders } from "./personalPromoExpiryReminderService.js";
import { ensureCustomerDataChangeSchema } from "./customerDataChangeService.js";
import { ensureCommunicationLanguageSchema } from "./communicationLanguageService.js";
import { ensureWawiPerformanceIndexes } from "./wawiPerformanceSchema.js";
import { ensureSwissCustomsSchema } from "./swissCustomsSchema.js";
import { ensureDhlRelabelSchema, isDhlRelabelSchemaReady } from "./dhlRelabelSchema.js";
import { ensureOrderCommunicationPhoneSchema } from "./orderCommunicationPhoneService.js";
import { ensureKwkDemoSchema } from "./kwkDemoService.js";
import { ensureAdminChangeLogSchema } from "./adminChangeLogService.js";
import { ensurePermissionsSchema, isPermissionsSchemaReady } from "./permissionsSchema.js";

import {jarvyOrderRouter} from "./jarvyOrderRouter.js";
import { jarvyReadRouter } from "./jarvyReadRouter.js";
import {guardianInventoryRouter} from './guardianInventoryRouter.js';
import {pepgptOffersRouter} from './pepgptOffersRouter.js';
import {operationsRouter} from './operationsRouter.js';
import {rppReadRouter} from './rppReadRouter.js';
import {rppSyncRouter} from './rppSyncRouter.js';
import {rppCreditRouter} from './rppCreditRouter.js';
import {rppPayoutRouter} from './rppPayoutRouter.js';
import { externalAgentRouter } from './externalAgentRouter.js';
import {ensureRppReferralSchema,isRppReferralSchemaReady} from './rppReferralSchema.js';

const app = express();
// Trust only private reverse-proxy peers, not client-supplied first XFF values.
// Express walks the chain from the socket and stops at the first untrusted peer.
app.set("trust proxy", "loopback, linklocal, uniquelocal");
app.get('/_internal/customer-creation-activity',(req,res)=>{
 if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress||'')){res.sendStatus(404);return;}
 res.set('Cache-Control','no-store').json(customerCreationActivity());
});

// Railway must be able to observe a live process while the application performs
// its additive schema checks. Operational routes stay unavailable until the
// initialization sequence has completed successfully.
let startupState: "initializing" | "ready" | "failed" = "initializing";
const startupStartedAt = Date.now();

// CORS – allow frontend domains
const allowedOrigins = allowedBrowserOrigins();

app.use(cors<express.Request>((req, callback) => callback(null, browserCorsOptions(req, allowedOrigins))));
app.use(guardCookieOrigin);

// Resend signs the original raw request body. The webhook must therefore be mounted
// before the global JSON parser, otherwise its signature could not be verified safely.
app.use("/api/webhooks/resend", express.raw({ type: "application/json", limit: "1mb" }));
// Wise is an isolated, signed receive-only journal with lazy bounded persistence.
// Neither its table initialization nor failures participate in business readiness.
app.use("/api/webhooks/wise", wiseWebhookRouter);
// RPP never accepts large or compressed bodies, independently of the global limit.
app.use('/api/rpp-read', express.json({ limit: '6kb', inflate: false }));
app.use('/api/rpp-read', (err: any, _req: any, res: any, _next: any) => {
  res.set('Cache-Control', 'no-store');
  res.status(err.status === 413 ? 413 : 400).json({ error: 'invalid_request' });
});
app.use('/api/rpp-sync', express.json({ limit: '6kb', inflate: false }));
app.use('/api/rpp-sync', (err: any, _req: any, res: any, _next: any) => {
  res.set('Cache-Control', 'no-store');
  res.status(err.status === 413 ? 413 : 400).json({ error: 'invalid_request' });
});
app.use('/api/rpp-credit', express.json({ limit: '6kb', inflate: false }));
app.use('/api/rpp-credit', (err: any, _req: any, res: any, _next: any) => {
  res.set('Cache-Control', 'no-store');res.status(err.status === 413 ? 413 : 400).json({ error: 'invalid_request' });
});
// Enforce the adapter limit before the legacy large upload parser. Its business
// routes remain behind the unchanged readiness gate below.
app.use('/api/agents/v1', express.json({ limit: '2mb', inflate: false }));
app.use('/api/agents/v1', (err: any, _req: any, res: any, _next: any) => {
  res.set('Cache-Control', 'no-store');
  res.status(err.status === 413 ? 413 : 400).json({ ok: false, error: { code: 'BAD_REQUEST', message: 'Ungültige JSON-Anfrage.' } });
});
app.use(express.json({ limit: "50mb" }));

// Liveness: Der Prozess ist erreichbar. Railway uses this lightweight endpoint
// while additive database setup is running. Business routes are still guarded
// below until `/health/ready` returns ready.
app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    startup: startupState,
    uptimeMs: Date.now() - startupStartedAt,
    timestamp: new Date().toISOString(),
    version: "1.2.0-kwk",
    releaseCheck: softwareReleaseCheck,
    serverReleaseCheck: serverSoftwareReleaseCheck,
    fix: "paid-status-filter",
    screenshotOrderApi: "2026-11-23-v2",
    peps4petsCheckoutSchema: isPeps4petsCheckoutSchemaReady() ? "ready" : "pending",
  });
});

// Readiness: keine Fachroute wird freigegeben, bevor die additive
// Initialisierung und die produktive Datenquelle tatsächlich bereit sind.
// Keine Daten werden geschrieben oder verändert.
app.get("/health/ready", async (_req, res) => {
  if (startupState !== "ready") {
    return res.status(503).json({
      status: "unavailable",
      startup: startupState,
      database: "initializing",
      timestamp: new Date().toISOString(),
    });
  }

  const hardening = releaseHardeningReadiness();
  if (!allHardeningSchemasReady(hardening)) return res.status(503).json({status:"unavailable", ...hardening});
  const database = await checkDatabaseReadiness();
  if (!database.ready) {
    return res.status(503).json({
      status: "unavailable",
      database: "unavailable",
      timestamp: new Date().toISOString(),
    });
  }

  return res.json({
    status: "ok",
    database: "ready",
    dhlLabelLedgerReady: isDhlRelabelSchemaReady(),
    orderIntegrityReady: isPriorityOrderIntegrityReady(),
    permissionsSchemaReady: isPermissionsSchemaReady(),
    accountSecurityReady: isAccountSecuritySchemaReady(),
    partnerFinancialLedgerReady: isPartnerFinancialSchemaReady(),
    rppReferralFeedReady: isRppReferralSchemaReady(),
    timestamp: new Date().toISOString(),
  });
});

// All business routes remain unavailable until initialization completes. The
// liveness and readiness routes above deliberately stay reachable for Railway.
app.use((_req, res, next) => {
  if (startupState === "ready" && allHardeningSchemasReady(releaseHardeningReadiness())) {
    next();
    return;
  }

  res.status(503).json({
    error: "Der Server wird vorbereitet. Bitte kurz erneut versuchen.",
    startup: startupState,
  });
});

// The raw body parser above remains before the JSON parser, while handling the
// provider event itself waits for the same ready gate as all other business routes.
app.use(resendWebhookRouter);

// First-party marketing and product QR flows use separate routers and tables.
app.use(qrRedirectRouter);
app.use(productQrPublicRouter);

app.use("/api/jarvy-read", jarvyReadRouter);
app.use('/api/guardian', guardianInventoryRouter);
app.use('/api/pepgpt-read', pepgptOffersRouter);
app.use('/api/operations', operationsRouter);
app.use('/api/lead-campaigns', leadCampaignPublicRouter);
app.use('/api/agents/v1', externalAgentRouter);
app.use("/api/jarvy-orders", jarvyOrderRouter);
app.use('/api/rpp-read', rppReadRouter);
app.use('/api/rpp-sync', rppSyncRouter);
app.use('/api/rpp-credit', rppCreditRouter);
app.use('/api/rpp-payout', rppPayoutRouter);

// Manueller Backup-Trigger (gesichert mit WAWI_INTERNAL_KEY)
app.post("/api/backup/trigger", async (req: any, res: any) => {
  const key = req.headers["x-internal-key"] || req.query.key;
  if (!key || key !== ENV.wawiInternalKey) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  res.json({ status: "started", message: "Backup läuft im Hintergrund – E-Mail kommt an 369rebackup@gmail.com" });
  // Async im Hintergrund ausführen
  const { runDatabaseBackup } = await import("./backupService.js");
  runDatabaseBackup().catch(console.error);
});


// ── Rate Limiting ──────────────────────────────────────────────────
// Strict limiter for login: max 10 attempts per 15 minutes per trusted socket/IP (no bypass)
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: "Zu viele Anmeldeversuche. Bitte versuchen Sie es in 15 Minuten erneut.",
  },
  keyGenerator: (req) => {
    return req.ip || req.socket.remoteAddress || "unknown";
  },
});

// General API limiter: max 300 requests per minute per IP
const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: "Zu viele Anfragen. Bitte versuchen Sie es später erneut.",
  },
  keyGenerator: (req) => {
    return req.ip || req.socket.remoteAddress || "unknown";
  },
});

// Apply general rate limit to all API routes
app.use("/api/", apiLimiter);
app.use("/api/pack", packWorkspace);

// Auth routes (REST, not tRPC)
app.post("/api/auth/login", loginLimiter, handleLogin);
app.post("/api/auth/logout", handleLogout);
app.get("/api/auth/me", handleMe);


// tRPC middleware
app.use(
  "/api/trpc",
  createExpressMiddleware({
    router: appRouter,
    createContext: async ({ req, res }): Promise<Context> => {
      const user = await getUserFromRequest(req);
      return { req, res, user };
    },
    onError: ({ error, path }) => {
      console.error(`[tRPC] Error on ${path}:`, error.message);
    },
  })
);

// ─── DHL Express Router (additiv, Phase 1: DE national, Sandbox) ─────────────
app.use(dhlExpressRouter);

// Isolated returns: lazy schema, no new business-startup readiness dependency.
app.use(dhlReturnsRouter);

// ─── DHL Tracking Router (additiv, Sendungsverfolgung für WaWi) ─────────────
app.use(trackingRouter);

// ─── Checkout-Fehler Backup (additiv, sichert verlorene Bestellungen) ───────
app.use(checkoutErrorRouter);


// ─── TEST: Versandmail senden (nur für interne Tests) ────────────────────────
app.post("/api/test-send-email", retiredMailRelay);

// ─── Packing-Foto Router (additiv, Pflichtfoto beim Packvorgang) ──────────
app.use(packingPhotoRouter);


// Start server
const port = ENV.port;

async function start() {
  console.log("[Server] Starting 369 Research Backend...");
  console.log(`[Server] Frontend URL: ${ENV.frontendUrl}`);
  console.log(`[Server] Database: ${ENV.databaseUrl ? "configured" : "NOT configured"}`);
  console.log(`[Server] Bunq API: ${ENV.bunqApiKey ? "configured" : "NOT configured"}`);
  console.log(`[Server] Resend API: ${ENV.resendApiKey ? "configured" : "NOT configured"}`);

  // Additive CRM migration: communication archive + immutable provider event journal
  try {
    await ensureCrmCommunicationSchema();
  } catch (err) {
    console.warn("[Server] CRM communication schema migration failed:", err);
  }

  // Checkout-Ausfälle werden separat und ohne Änderung operativer Aufträge
  // archiviert. Der Alarmzustand verhindert doppelte Betreibermails bei
  // wiederholten Browserübermittlungen derselben Fehlerreferenz.
  try {
    await ensureCheckoutFailureSchema();
  } catch (err) {
    console.warn("[Server] Checkout failure schema migration failed:", err);
  }

  // Additive customer-integrity migration. Reviews are now event-driven only:
  // newly created or identity-relevant changed records are checked, never the full base each day.
  try {
    await ensureCustomerIntegritySchema();
    const archived = await archiveLegacyDuplicateQueue();
    if (archived > 0) console.log(`[Customer Integrity] ${archived} Altprüffälle aus der aktiven Warteschlange ausgelagert`);
  } catch (err) {
    console.warn("[Server] Customer integrity schema/event queue setup failed:", err);
  }

  // Additive CRM template library: centrally managed DE/EN templates for E-Mail and WhatsApp.
  try {
    await ensureCommunicationTemplateSchema();
  } catch (err) {
    console.warn("[Server] Communication template schema migration failed:", err);
  }

  // Der Administratorverlauf ist rein additiv und protokolliert nie Inhalte
  // oder Kontaktdaten; sein Ausfall darf keinen operativen Prozess blockieren.
  try {
    await ensureAdminChangeLogSchema();
  } catch (err) {
    console.warn("[Server] Admin change-log schema migration failed:", err);
  }

  // DIY-Nasenspray-Set: persistente Bestellkennzeichnung und zentrale Set-Konfiguration.
  try {
    await ensureNasalDiySetSchema();
  } catch (err) {
    console.warn("[Server] DIY-Nasenspray-Set schema migration failed:", err);
  }

  // Deutsche Adressprüfung: konfigurierbarer Quellendienst und revisionssichere Nachweise.
  try {
    await ensureAddressValidationSchema();
  } catch (err) {
    console.warn("[Server] Address-validation schema migration failed:", err);
  }

  // Kundenakte: zentraler Tagkatalog, abgeleiteter Kundenstatus und revisionssichere Problemfälle.
  try {
    await ensureCustomerDossierSchema();
  } catch (err) {
    console.warn("[Server] Customer dossier schema migration failed:", err);
  }

  // Explizite Kundensperren sind strikt kontaktbasiert (E-Mail/Telefon), nie
  // namens- oder tagbasiert. Die Prüfung läuft vor jeder Bestellpersistenz.
  try {
    await ensureCustomerOrderBlockSchema();
  } catch (err) {
    console.warn("[Server] Customer order-block schema migration failed:", err);
  }

  // Bestätigte Checkout-Datenänderungen bleiben als additive, unveränderliche
  // Historie erhalten; weder alte Bestellungen noch fremde Kundenakten werden
  // dadurch überschrieben.
  try {
    await ensureCustomerDataChangeSchema();
  } catch (err) {
    console.warn("[Server] Customer data-change schema migration failed:", err);
  }

  // Automatic customer messages use only the explicitly selected DE/EN language.
  // Historic records remain on the safe German default.
  try {
    await ensureCommunicationLanguageSchema();
  } catch (err) {
    console.warn("[Server] Communication-language schema migration failed:", err);
  }

  // DHL Paket Schweiz: auftragsbezogene Zolldaten bleiben getrennt von
  // Artikelstammdaten, damit kein HS-Code, Ursprung oder Gewicht geraten wird.
  try {
    await ensureSwissCustomsSchema();
    console.log("[Server] Swiss customs declaration schema ready");
  } catch (err) {
    console.warn("[Server] Swiss customs declaration schema migration failed:", err);
  }

  // Durable DHL generations/operations: unavailable ledger fails label mutations closed.
  try {
    await ensureDhlRelabelSchema();
  } catch (err) {
    console.warn("[Server] DHL label-generation schema migration failed:", err);
  }

  // Persönliche Aktionscodes sind separat und nur bei einer bewussten
  // Bestellausgabe aktiv; allgemeine Aktionscodes bleiben unverändert.
  try {
    await ensureCustomerPromoAssignmentSchema();
  } catch (err) {
    console.warn("[Server] Customer promo-assignment schema migration failed:", err);
  }

  // Eine korrigierte WhatsApp-Nummer bleibt ausschließlich am jeweiligen Auftrag
  // und ändert weder Kundenstamm noch Liefer-/Rechnungssnapshot.
  try {
    await ensureOrderCommunicationPhoneSchema();
    console.log("[Server] Order communication phone override schema ready");
  } catch (err) {
    console.warn("[Server] Order communication phone override schema migration failed:", err);
  }

  // KWK-Schauzugang: vollständig getrennte Vorführdaten ohne Zugriff auf
  // Orders, Kunden, Zahlungen, Abrechnung, Versand oder produktives Guthaben.
  try {
    await ensureKwkDemoSchema();
    console.log("[Server] KWK demo schema ready");
  } catch (err) {
    console.warn("[Server] KWK demo schema migration failed:", err);
  }

  // Persönliche Bestellcodes erhalten ausschließlich intern eine Erinnerung,
  // sobald ihre Gültigkeit in zehn Tagen endet. Es wird nichts an Kunden gesendet.
  try {
    await ensurePersonalPromoExpiryReminderSchema();
    const created = await syncPersonalPromoExpiryReminders();
    console.log(`[Server] Personal promo expiry reminders ready${created ? ` (${created} backfilled)` : ""}`);
  } catch (err) {
    console.warn("[Server] Personal promo expiry-reminder schema migration failed:", err);
  }

  // Goodies: additive inventory catalog and immutable packing assignments.
  // Checkout reward selection remains disabled until explicitly configured and tested.
  try {
    await ensureGoodieSchema();
  } catch (err) {
    console.warn("[Server] Goodie schema migration failed:", err);
  }

  // Partnerportal: revisionssichere Adressanträge mit WaWi-Prüfung.
  try {
    await ensurePartnerAddressRequestSchema();
  } catch (err) {
    console.warn("[Server] Partner address request schema migration failed:", err);
  }

  // Creator, Partner und Eigennutzer sind programmorientiert konfiguriert.
  // Jede neue Partnerbestellung speichert ihre Bedingungen als unveränderlichen Snapshot.
  try {
    await ensurePartnerProgramSchema();
    console.log("[Server] Partner program schema ready");
  } catch (err) {
    console.warn("[Server] Partner program schema migration failed:", err);
  }

  // Explicit owner-authorized one-off code replacement; no read API gains write effects.
  // A conflict rolls back only this migration and must not interrupt shop startup.
  try {
    await applyDanielShortPartnerCodeMigration();
  } catch {
    console.warn("[Server] Authorized short partner-code replacement not applied");
  }

  // Separate recipient audit and owner-authorized one-off repair. No historical backfill.
  // On conflict, only this repair rolls back; ordinary shop processing remains available.
  try {
    await ensureOrderRecipientCorrectionSchema();
    await repairFinnPickupOrder();
  } catch {
    console.warn("[Server] Order recipient correction initialization or authorized repair not applied");
  }

  // Latest owner request: the CURRENT CRM recipient replaces stale pending shipping data.
  // Separate from the earlier fixed pickup-only repair, with its own durable receipt.
  try {
    await repairFinnCurrentShippingAddress();
  } catch {
    console.warn("[Server] Current CRM shipping reconciliation not applied");
  }

  // Follow-up-Angebote erhalten vor dem Versand eigene, revisionssichere Konditionen.
  try {
    await ensureFollowUpTermsSchema();
    console.log("[Server] Follow-up offer terms schema ready");
  } catch (err) {
    console.warn("[Server] Follow-up offer terms schema migration failed:", err);
  }

  // Additive first-party QR campaign and order-attribution schema.
  try {
    await ensureQrCampaignSchema();
  } catch (err) {
    console.warn("[Server] QR campaign schema migration failed:", err);
  }

  // Product QR pages use separate tables and the reserved /i/:token namespace.
  // The additive setup is isolated from marketing attribution and inventory writes.
  try {
    await ensureProductQrSchema();
  } catch (err) {
    console.warn("[Server] Product QR schema migration failed:", err);
  }

  // Additive, admin-only registry for reusable internal variant barcodes.
  try {
    await ensureInternalBarcodeSchema();
    await ensurePackWorkspace();
    console.log("[Server] Internal article barcode schema ready");
  } catch (err) {
    console.warn("[Server] Internal article barcode schema migration failed:", err);
  }

  // Additive Rabattprovenienz: Rabattbetrag und bestehende Rabattcodes bleiben unverändert.
  try {
    await ensureDiscountProvenanceSchema();
  } catch (err) {
    console.warn("[Server] Discount provenance schema migration failed:", err);
  }

  // Peps4pets: isolated storefront metadata, a separate visible reference and
  // evidence-bound retry protection. Existing 369 order contracts stay unchanged.
  try {
    await ensureShipmentLabelOverrideConfig();
    console.log("[Packing] Manuelle DHL-Label-Override-Konfiguration bereit");
  } catch (err) {
    console.error("[Packing] Label-Override-Konfiguration fehlgeschlagen:", err);
  }

  try {
    await ensurePeps4petsCheckoutSchema();
    console.log("[Server] Peps4pets checkout schema ready");
  } catch (err) {
    console.warn("[Server] Peps4pets checkout schema migration failed:", err);
  }

  // Additive, lock-bounded indexes speed up dashboard reads without changing
  // stock, order or checkout records. A short lock timeout protects operations.
  try {
    await ensureWawiPerformanceIndexes();
    console.log("[Server] WaWi performance indexes ready");
  } catch (err) {
    console.warn("[Server] WaWi performance indexes skipped:", err);
  }

  // Seed admin user on first start
  try {
    await seedAdminUser();
  } catch (err) {
    console.warn("[Server] Failed to seed admin user:", err);
  }

  // Auto-migrate: add TOTP columns to users table if not exists
  try {
    const pool = await getPool();
    if (pool) {
      await pool.query(`
        ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_enabled INTEGER NOT NULL DEFAULT 0;
      `);
      console.log("[Server] users TOTP columns ready");
    }
  } catch (err) {
    console.warn("[Server] Failed to add TOTP columns:", err);
  }

  // Auto-migrate: create invoices table if not exists
  try {
    const pool = await getPool();
    if (pool) {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS invoices (
          id SERIAL PRIMARY KEY,
          invoice_number VARCHAR(50) NOT NULL UNIQUE,
          order_number VARCHAR(32) NOT NULL,
          date VARCHAR(10) NOT NULL,
          date_iso VARCHAR(10) NOT NULL,
          total_gross DECIMAL(10,2) NOT NULL,
          html TEXT NOT NULL,
          items TEXT NOT NULL DEFAULT '[]',
          split_index INTEGER,
          split_total INTEGER,
          created_at TIMESTAMP DEFAULT NOW() NOT NULL
        );
        CREATE INDEX IF NOT EXISTS invoices_order_number_idx ON invoices(order_number);
        CREATE INDEX IF NOT EXISTS invoices_date_iso_idx ON invoices(date_iso);
      `);
      console.log("[Server] invoices table ready");
    }
  } catch (err) {
    console.warn("[Server] Failed to create invoices table:", err);
  }

  // Auto-migrate: create batch tracking tables if not exists
  try {
    const pool = await getPool();
    if (pool) {
      await pool.query(`
        DO $$ BEGIN
          CREATE TYPE purchase_order_status AS ENUM (
            'bestellt', 'versendet', 'teilweise_eingetroffen', 'vollständig', 'abgeschlossen'
          );
        EXCEPTION WHEN duplicate_object THEN null;
        END $$;

        CREATE TABLE IF NOT EXISTS purchase_orders (
          id SERIAL PRIMARY KEY,
          po_number VARCHAR(50) NOT NULL UNIQUE,
          supplier_name VARCHAR(200) NOT NULL,
          order_date TIMESTAMP NOT NULL,
          shipping_date TIMESTAMP,
          received_date TIMESTAMP,
          tracking_number VARCHAR(100),
          status purchase_order_status NOT NULL DEFAULT 'bestellt',
          shipping_cost_usd DECIMAL(10,2),
          total_usd DECIMAL(10,2),
          usd_to_eur_rate DECIMAL(8,4),
          notes TEXT,
          screenshot_ref TEXT,
          created_at TIMESTAMP DEFAULT NOW() NOT NULL,
          updated_at TIMESTAMP DEFAULT NOW() NOT NULL
        );

        CREATE TABLE IF NOT EXISTS purchase_order_items (
          id SERIAL PRIMARY KEY,
          purchase_order_id INTEGER NOT NULL,
          article_id INTEGER,
          sku VARCHAR(50),
          name VARCHAR(200) NOT NULL,
          dosage VARCHAR(50),
          supplier_code VARCHAR(100),
          ordered_qty INTEGER NOT NULL DEFAULT 0,
          received_qty INTEGER NOT NULL DEFAULT 0,
          pack_quantity INTEGER,
          pack_size INTEGER,
          purchase_price_eur DECIMAL(10,4),
          price_usd DECIMAL(10,2),
          shipping_markup DECIMAL(5,4),
          usd_to_eur_rate DECIMAL(8,4),
          selling_price DECIMAL(10,2),
          batch_number VARCHAR(100),
          received_at TIMESTAMP,
          created_at TIMESTAMP DEFAULT NOW() NOT NULL,
          updated_at TIMESTAMP DEFAULT NOW() NOT NULL
        );

        CREATE TABLE IF NOT EXISTS batches (
          id SERIAL PRIMARY KEY,
          batch_number VARCHAR(100) NOT NULL,
          article_id INTEGER NOT NULL,
          article_name VARCHAR(200) NOT NULL,
          purchase_order_id INTEGER,
          purchase_order_item_id INTEGER,
          supplier_name VARCHAR(200),
          quantity INTEGER NOT NULL DEFAULT 0,
          remaining_qty INTEGER NOT NULL DEFAULT 0,
          received_date TIMESTAMP,
          notes TEXT,
          is_active INTEGER DEFAULT 1 NOT NULL,
          created_at TIMESTAMP DEFAULT NOW() NOT NULL,
          updated_at TIMESTAMP DEFAULT NOW() NOT NULL
        );

        CREATE TABLE IF NOT EXISTS order_item_batches (
          id SERIAL PRIMARY KEY,
          order_id VARCHAR(32) NOT NULL,
          order_item_id INTEGER,
          article_id INTEGER,
          article_name VARCHAR(200) NOT NULL,
          batch_id INTEGER,
          batch_number VARCHAR(100) NOT NULL,
          quantity INTEGER NOT NULL DEFAULT 1,
          assigned_by VARCHAR(100),
          assigned_at TIMESTAMP DEFAULT NOW() NOT NULL,
          created_at TIMESTAMP DEFAULT NOW() NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_po_items_po_id ON purchase_order_items(purchase_order_id);
        CREATE INDEX IF NOT EXISTS idx_batches_article_id ON batches(article_id);
        CREATE INDEX IF NOT EXISTS idx_batches_batch_number ON batches(batch_number);
        CREATE INDEX IF NOT EXISTS idx_order_item_batches_order_id ON order_item_batches(order_id);
        CREATE INDEX IF NOT EXISTS idx_order_item_batches_article_id ON order_item_batches(article_id);
      `);
      console.log("[Server] Batch tracking tables ready");
    }
  } catch (err) {
    console.warn("[Server] Failed to create batch tracking tables:", err);
  }

  // Auto-migrate: performance indexes for orders table
  try {
    const pool = await getPool();
    if (pool) {
      await pool.query(`
        CREATE INDEX IF NOT EXISTS orders_status_idx ON orders(status);
        CREATE INDEX IF NOT EXISTS orders_order_date_idx ON orders(order_date);
        CREATE INDEX IF NOT EXISTS orders_customer_id_idx ON orders(customer_id);
        CREATE INDEX IF NOT EXISTS orders_email_idx ON orders(email);
      `);
      console.log("[Server] orders performance indexes ready");
    }
  } catch (err) {
    console.warn("[Server] Failed to create orders indexes:", err);
  }

  // Auto-migrate: Follow-up Modul Tabellen
  try {
    const pool = await getPool();
    if (pool) {
      await pool.query(`
        DO $$ BEGIN
          CREATE TYPE follow_up_status AS ENUM ('pending', 'done', 'skipped');
        EXCEPTION
          WHEN duplicate_object THEN null;
        END $$;

        CREATE TABLE IF NOT EXISTS sales_followups (
          id SERIAL PRIMARY KEY,
          order_id VARCHAR(32) NOT NULL UNIQUE,
          status follow_up_status NOT NULL DEFAULT 'pending',
          due_at TIMESTAMP NOT NULL,
          completed_at TIMESTAMP,
          skipped_at TIMESTAMP,
          completed_by VARCHAR(100),
          whatsapp_message TEXT,
          email_subject VARCHAR(300),
          email_body TEXT,
          email_sent_at TIMESTAMP,
          email_sent_to VARCHAR(320),
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS sales_followup_products (
          id SERIAL PRIMARY KEY,
          followup_id INTEGER NOT NULL,
          article_id INTEGER NOT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS idx_sales_followups_status ON sales_followups(status);
        CREATE INDEX IF NOT EXISTS idx_sales_followups_due_at ON sales_followups(due_at);
        CREATE INDEX IF NOT EXISTS idx_sales_followup_products_followup_id ON sales_followup_products(followup_id);
      `);
      // Idempotent migration: add code fields + reminder_stage to sales_followups
      await pool.query(`
        ALTER TABLE sales_followups
          ADD COLUMN IF NOT EXISTS promo_code_id INTEGER,
          ADD COLUMN IF NOT EXISTS discount_code VARCHAR(50),
          ADD COLUMN IF NOT EXISTS code_created_at TIMESTAMP,
          ADD COLUMN IF NOT EXISTS code_expires_at TIMESTAMP,
          ADD COLUMN IF NOT EXISTS message_generated_at TIMESTAMP,
          ADD COLUMN IF NOT EXISTS whatsapp_opened_at TIMESTAMP,
          ADD COLUMN IF NOT EXISTS reminder_stage INTEGER NOT NULL DEFAULT 1;

        ALTER TABLE sales_followup_products
          ADD COLUMN IF NOT EXISTS generated_copy TEXT,
          ADD COLUMN IF NOT EXISTS generated_copy_source VARCHAR(20),
          ADD COLUMN IF NOT EXISTS generated_copy_generated_at TIMESTAMP;

        CREATE INDEX IF NOT EXISTS idx_sales_followup_products_generated_copy
          ON sales_followup_products(followup_id)
          WHERE generated_copy IS NOT NULL;
      `);
      console.log("[Server] Follow-up tables ready (incl. code fields v2)");
    }
  } catch (err) {
    console.warn("[Server] Failed to create follow-up tables:", err);
  }

  // Cross-Sell Ranking: followUpCategory Feld in articles
  try {
    const pool = await getPool();
    if (pool) {
      await pool.query(`
        ALTER TABLE articles
          ADD COLUMN IF NOT EXISTS follow_up_category VARCHAR(50);
      `);
      console.log("[Server] articles.follow_up_category migration OK");
    }
  } catch (err) {
    console.warn("[Server] Failed to add follow_up_category to articles:", err);
  }

  // Historical customer backfills are intentionally not run here. They scan the
  // full customer/order history and are available only as an explicit maintenance
  // task in server/maintenance/legacyCustomerBackfill.ts.

  // Auto-migrate: DHL EU – weight_grams column for orders
  try {
    const pool = await getPool();
    if (pool) {
      await pool.query(`
        ALTER TABLE orders
          ADD COLUMN IF NOT EXISTS weight_grams INTEGER;
      `);
      console.log('[Server] orders.weight_grams column ready (DHL EU)');
    }
  } catch (err) {
    console.warn('[Server] Failed to add weight_grams column (non-fatal):', err);
  }

  // Auto-migrate: SNAP-8 neues Vial-Mockup-Bild
  try {
    const pool = await getPool();
    if (pool) {
      const newImage = 'https://d2xsxph8kpxj0f.cloudfront.net/119871539/Pbxbt3ufs2MSgiEmtAeTCd/snap-8-vial-mockup-NPaq4ogk8uuXj3mBWNBGW5.png';
      await pool.query(
        `UPDATE articles SET mockup_image_url = $1 WHERE shop_product_id = 'snap-8' AND (mockup_image_url IS NULL OR mockup_image_url != $1)`,
        [newImage]
      );
      console.log('[Server] SNAP-8 Vial-Mockup aktualisiert');
    }
  } catch (err) {
    console.warn('[Server] SNAP-8 Bild-Update fehlgeschlagen (non-fatal):', err);
  }

  // Auto-migrate: Sprint 1 – Mehrsprachigkeit, SEO, Merchant Center (additiv, idempotent)
  try {
    const pool = await getPool();
    if (pool) {
      // 1. articles: 3 neue Felder
      await pool.query(`ALTER TABLE articles ADD COLUMN IF NOT EXISTS published_at TIMESTAMP`);
      await pool.query(`ALTER TABLE articles ADD COLUMN IF NOT EXISTS nasal_spray_image_url TEXT`);
      await pool.query(`ALTER TABLE articles ADD COLUMN IF NOT EXISTS bundle_deal JSONB`);

      // 2. article_translations
      await pool.query(`
        CREATE TABLE IF NOT EXISTS article_translations (
          id SERIAL PRIMARY KEY,
          article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
          lang VARCHAR(5) NOT NULL,
          name VARCHAR(200),
          short_description TEXT,
          description JSONB,
          seo_title VARCHAR(70),
          seo_description VARCHAR(160),
          merchant_title VARCHAR(150),
          merchant_description TEXT,
          image_alt VARCHAR(200),
          created_at TIMESTAMP DEFAULT NOW() NOT NULL,
          updated_at TIMESTAMP DEFAULT NOW() NOT NULL,
          CONSTRAINT article_translations_article_lang_unique UNIQUE (article_id, lang)
        )
      `);

      // 3. article_seo
      await pool.query(`
        CREATE TABLE IF NOT EXISTS article_seo (
          id SERIAL PRIMARY KEY,
          article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
          slug VARCHAR(200) NOT NULL,
          canonical TEXT,
          robots VARCHAR(50) DEFAULT 'index,follow',
          schema_enabled INTEGER DEFAULT 1,
          faq_enabled INTEGER DEFAULT 0,
          og_image TEXT,
          priority DECIMAL(2,1) DEFAULT 0.8,
          changefreq VARCHAR(20) DEFAULT 'weekly',
          created_at TIMESTAMP DEFAULT NOW() NOT NULL,
          updated_at TIMESTAMP DEFAULT NOW() NOT NULL,
          CONSTRAINT article_seo_article_id_unique UNIQUE (article_id),
          CONSTRAINT article_seo_slug_unique UNIQUE (slug)
        )
      `);

      // 4. article_merchant
      await pool.query(`
        CREATE TABLE IF NOT EXISTS article_merchant (
          id SERIAL PRIMARY KEY,
          article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
          google_product_category VARCHAR(10),
          product_type VARCHAR(200),
          gtin VARCHAR(14),
          mpn VARCHAR(70),
          availability VARCHAR(20) DEFAULT 'in_stock',
          shipping_label VARCHAR(50),
          condition VARCHAR(10) DEFAULT 'new',
          age_group VARCHAR(20) DEFAULT 'adult',
          custom_label_0 VARCHAR(100),
          custom_label_1 VARCHAR(100),
          custom_label_2 VARCHAR(100),
          created_at TIMESTAMP DEFAULT NOW() NOT NULL,
          updated_at TIMESTAMP DEFAULT NOW() NOT NULL,
          CONSTRAINT article_merchant_article_id_unique UNIQUE (article_id)
        )
      `);

      // 5. categories
      await pool.query(`
        CREATE TABLE IF NOT EXISTS categories (
          id SERIAL PRIMARY KEY,
          slug VARCHAR(200) NOT NULL,
          parent_id INTEGER,
          image_url TEXT,
          sort_order INTEGER DEFAULT 0,
          visible INTEGER DEFAULT 1,
          type VARCHAR(50) DEFAULT 'shop',
          created_at TIMESTAMP DEFAULT NOW() NOT NULL,
          updated_at TIMESTAMP DEFAULT NOW() NOT NULL,
          CONSTRAINT categories_slug_unique UNIQUE (slug)
        )
      `);

      // 6. category_translations
      await pool.query(`
        CREATE TABLE IF NOT EXISTS category_translations (
          id SERIAL PRIMARY KEY,
          category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
          lang VARCHAR(5) NOT NULL,
          name VARCHAR(200),
          description TEXT,
          seo_title VARCHAR(70),
          seo_description VARCHAR(160),
          image_alt VARCHAR(200),
          created_at TIMESTAMP DEFAULT NOW() NOT NULL,
          updated_at TIMESTAMP DEFAULT NOW() NOT NULL,
          CONSTRAINT category_translations_category_lang_unique UNIQUE (category_id, lang)
        )
      `);

      // Performance-Indizes
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_article_translations_article_id ON article_translations(article_id)`);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_article_translations_lang ON article_translations(lang)`);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_article_seo_slug ON article_seo(slug)`);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_article_merchant_article_id ON article_merchant(article_id)`);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_category_translations_category_id ON category_translations(category_id)`);

      console.log('[Server] Sprint 1 Migration: alle Tabellen und Felder angelegt (idempotent)');
    }
  } catch (err) {
    console.warn('[Server] Sprint 1 Migration fehlgeschlagen (non-fatal):', err);
  }

  // Auto-migrate: Sprint 2 – article_seo und article_merchant erweitern (additiv, idempotent)
  try {
    const pool2 = await getPool();
    if (pool2) {
      // article_seo: seoTitle, seoDescription, imageAlt, hreflang
      await pool2.query(`ALTER TABLE article_seo ADD COLUMN IF NOT EXISTS seo_title VARCHAR(70)`);
      await pool2.query(`ALTER TABLE article_seo ADD COLUMN IF NOT EXISTS seo_description VARCHAR(160)`);
      await pool2.query(`ALTER TABLE article_seo ADD COLUMN IF NOT EXISTS image_alt VARCHAR(200)`);
      await pool2.query(`ALTER TABLE article_seo ADD COLUMN IF NOT EXISTS hreflang TEXT`);
      // article_merchant: brand
      await pool2.query(`ALTER TABLE article_merchant ADD COLUMN IF NOT EXISTS brand VARCHAR(100) DEFAULT '369 Research'`);
      console.log('[Server] Sprint 2 Migration: article_seo + article_merchant erweitert (idempotent)');
    }
  } catch (err) {
    console.warn('[Server] Sprint 2 Migration fehlgeschlagen (non-fatal):', err);
  }

  // ============================================================
  // MIGRATION SYSTEM – schema_migrations Versionstabelle
  // Jede Migration wird nur EINMAL ausgeführt.
  // KEINE Änderungen an: orders, customers, invoices, stock_history,
  //   checkout, payments, academy, DHL, WaWi Business Logik.
  // Nur: Knowledge Layer, SEO, Merchant, FAQ, Use Cases.
  // ============================================================
  try {
    const pool = await getPool();
    if (pool) {
      // 1. schema_migrations Tabelle erstellen (falls nicht vorhanden)
      await pool.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          id             SERIAL PRIMARY KEY,
          migration_name VARCHAR(200) NOT NULL,
          executed_at    TIMESTAMP NOT NULL DEFAULT NOW(),
          CONSTRAINT schema_migrations_name_unique UNIQUE (migration_name)
        )
      `);
      console.log('[Migrations] schema_migrations table ready');

      // 2. Migration 0012: Knowledge Layer
      const m0012 = await pool.query(
        `SELECT 1 FROM schema_migrations WHERE migration_name = '0012_knowledge_layer' LIMIT 1`
      );
      if ((m0012.rowCount ?? 0) === 0) {
        console.log('[Migrations] Running 0012_knowledge_layer...');
        await pool.query(`
          CREATE TABLE IF NOT EXISTS use_cases (
            id          SERIAL PRIMARY KEY,
            slug        VARCHAR(100) NOT NULL,
            icon        VARCHAR(50),
            is_active   SMALLINT NOT NULL DEFAULT 1,
            sort_order  INTEGER NOT NULL DEFAULT 0,
            created_at  TIMESTAMP NOT NULL DEFAULT NOW(),
            updated_at  TIMESTAMP NOT NULL DEFAULT NOW(),
            CONSTRAINT use_cases_slug_unique UNIQUE (slug)
          )
        `);
        await pool.query(`
          CREATE TABLE IF NOT EXISTS use_case_translations (
            id              SERIAL PRIMARY KEY,
            use_case_id     INTEGER NOT NULL REFERENCES use_cases(id) ON DELETE CASCADE,
            lang            VARCHAR(10) NOT NULL,
            title           VARCHAR(200) NOT NULL,
            hero_text       TEXT,
            seo_title       VARCHAR(70),
            seo_description VARCHAR(160),
            created_at      TIMESTAMP NOT NULL DEFAULT NOW(),
            CONSTRAINT use_case_translations_unique UNIQUE (use_case_id, lang)
          )
        `);
        await pool.query(`
          CREATE TABLE IF NOT EXISTS article_use_cases (
            id          SERIAL PRIMARY KEY,
            article_id  INTEGER NOT NULL,
            use_case_id INTEGER NOT NULL REFERENCES use_cases(id) ON DELETE CASCADE,
            sort_order  INTEGER NOT NULL DEFAULT 0,
            created_at  TIMESTAMP NOT NULL DEFAULT NOW(),
            CONSTRAINT article_use_cases_unique UNIQUE (article_id, use_case_id)
          )
        `);
        await pool.query(`
          CREATE TABLE IF NOT EXISTS article_tags (
            id          SERIAL PRIMARY KEY,
            article_id  INTEGER NOT NULL,
            tag         VARCHAR(100) NOT NULL,
            created_at  TIMESTAMP NOT NULL DEFAULT NOW(),
            CONSTRAINT article_tags_unique UNIQUE (article_id, tag)
          )
        `);
        await pool.query(`
          CREATE TABLE IF NOT EXISTS article_faq (
            id             SERIAL PRIMARY KEY,
            article_id     INTEGER NOT NULL,
            lang           VARCHAR(10) NOT NULL,
            question       TEXT NOT NULL,
            answer         TEXT NOT NULL,
            sort_order     INTEGER NOT NULL DEFAULT 0,
            schema_enabled SMALLINT NOT NULL DEFAULT 1,
            created_at     TIMESTAMP NOT NULL DEFAULT NOW(),
            CONSTRAINT article_faq_unique UNIQUE (article_id, lang, sort_order)
          )
        `);
        await pool.query(`
          CREATE TABLE IF NOT EXISTS article_studies (
            id               SERIAL PRIMARY KEY,
            article_id       INTEGER NOT NULL,
            pubmed_id        VARCHAR(20),
            doi              VARCHAR(200),
            title            TEXT NOT NULL,
            authors          TEXT,
            journal          VARCHAR(200),
            year             SMALLINT,
            study_type       VARCHAR(50),
            population       VARCHAR(100),
            keywords         TEXT,
            summary_de       TEXT,
            summary_en       TEXT,
            url              TEXT,
            created_at       TIMESTAMP NOT NULL DEFAULT NOW()
          )
        `);
        await pool.query(`
          CREATE TABLE IF NOT EXISTS article_bundles (
            id             SERIAL PRIMARY KEY,
            slug           VARCHAR(100) NOT NULL,
            name_de        VARCHAR(200) NOT NULL,
            name_en        VARCHAR(200),
            description_de TEXT,
            description_en TEXT,
            is_active      SMALLINT NOT NULL DEFAULT 1,
            sort_order     INTEGER NOT NULL DEFAULT 0,
            created_at     TIMESTAMP NOT NULL DEFAULT NOW(),
            CONSTRAINT article_bundles_slug_unique UNIQUE (slug)
          )
        `);
        await pool.query(`
          CREATE TABLE IF NOT EXISTS article_bundle_items (
            id          SERIAL PRIMARY KEY,
            bundle_id   INTEGER NOT NULL REFERENCES article_bundles(id) ON DELETE CASCADE,
            article_id  INTEGER NOT NULL,
            quantity    INTEGER NOT NULL DEFAULT 1,
            sort_order  INTEGER NOT NULL DEFAULT 0,
            created_at  TIMESTAMP NOT NULL DEFAULT NOW(),
            CONSTRAINT article_bundle_items_unique UNIQUE (bundle_id, article_id)
          )
        `);
        await pool.query(`
          CREATE TABLE IF NOT EXISTS article_comparisons (
            id             SERIAL PRIMARY KEY,
            article_id_a   INTEGER NOT NULL,
            article_id_b   INTEGER NOT NULL,
            slug           VARCHAR(200) NOT NULL,
            summary_de     TEXT,
            summary_en     TEXT,
            winner_note_de TEXT,
            winner_note_en TEXT,
            created_at     TIMESTAMP NOT NULL DEFAULT NOW(),
            CONSTRAINT article_comparisons_unique UNIQUE (article_id_a, article_id_b)
          )
        `);
        await pool.query(
          `INSERT INTO schema_migrations (migration_name) VALUES ('0012_knowledge_layer')
           ON CONFLICT (migration_name) DO NOTHING`
        );
        console.log('[Migrations] 0012_knowledge_layer: DONE');
      } else {
        console.log('[Migrations] 0012_knowledge_layer: already applied, skipping');
      }

      // 3. Migration 0013: Sprint 5 Extensions
      const m0013 = await pool.query(
        `SELECT 1 FROM schema_migrations WHERE migration_name = '0013_sprint5_extensions' LIMIT 1`
      );
      if ((m0013.rowCount ?? 0) === 0) {
        console.log('[Migrations] Running 0013_sprint5_extensions...');
        await pool.query(`ALTER TABLE use_cases ADD COLUMN IF NOT EXISTS icon VARCHAR(50)`);
        await pool.query(`ALTER TABLE use_cases ADD COLUMN IF NOT EXISTS is_active SMALLINT NOT NULL DEFAULT 1`);
        await pool.query(`ALTER TABLE article_faq ADD COLUMN IF NOT EXISTS schema_enabled SMALLINT NOT NULL DEFAULT 1`);
        await pool.query(`ALTER TABLE article_studies ADD COLUMN IF NOT EXISTS study_type VARCHAR(50)`);
        await pool.query(`ALTER TABLE article_studies ADD COLUMN IF NOT EXISTS population VARCHAR(100)`);
        await pool.query(`ALTER TABLE article_studies ADD COLUMN IF NOT EXISTS keywords TEXT`);
        await pool.query(`
          DO $$ BEGIN
            IF EXISTS (
              SELECT 1 FROM information_schema.tables
              WHERE table_name = 'article_merchant' AND table_schema = 'public'
            ) THEN
              ALTER TABLE article_merchant ADD COLUMN IF NOT EXISTS sale_price DECIMAL(10,2);
              ALTER TABLE article_merchant ADD COLUMN IF NOT EXISTS sale_price_effective_date VARCHAR(50);
              ALTER TABLE article_merchant ADD COLUMN IF NOT EXISTS shipping TEXT;
              ALTER TABLE article_merchant ADD COLUMN IF NOT EXISTS identifier_exists VARCHAR(10);
              ALTER TABLE article_merchant ADD COLUMN IF NOT EXISTS merchant_title VARCHAR(200);
              ALTER TABLE article_merchant ADD COLUMN IF NOT EXISTS merchant_description TEXT;
              ALTER TABLE article_merchant ADD COLUMN IF NOT EXISTS canonical_url TEXT;
              ALTER TABLE article_merchant ADD COLUMN IF NOT EXISTS image_link TEXT;
            END IF;
          END $$
        `);
        await pool.query(
          `INSERT INTO schema_migrations (migration_name) VALUES ('0013_sprint5_extensions')
           ON CONFLICT (migration_name) DO NOTHING`
        );
        console.log('[Migrations] 0013_sprint5_extensions: DONE');
      } else {
        console.log('[Migrations] 0013_sprint5_extensions: already applied, skipping');
      }

      // 4. Migration 0014: Product Manager API
      const m0014 = await pool.query(
        `SELECT 1 FROM schema_migrations WHERE migration_name = '0014_product_manager_api' LIMIT 1`
      );
      if ((m0014.rowCount ?? 0) === 0) {
        console.log('[Migrations] Running 0014_product_manager_api...');

        // 4a. product_manager Rolle zur ENUM hinzufügen (idempotent)
        await pool.query(`
          DO $$ BEGIN
            ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'product_manager';
          EXCEPTION WHEN duplicate_object THEN NULL;
          END $$;
        `);

        // 4b. product_audit_log Tabelle erstellen
        await pool.query(`
          CREATE TABLE IF NOT EXISTS product_audit_log (
            id SERIAL PRIMARY KEY,
            article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
            action VARCHAR(50) NOT NULL,
            field_name VARCHAR(100),
            old_value TEXT,
            new_value TEXT,
            changed_by VARCHAR(100) NOT NULL,
            changed_at TIMESTAMP DEFAULT NOW() NOT NULL,
            rollback_data JSONB
          );
        `);

        // 4c. Indizes für schnelle Abfragen
        await pool.query(`
          CREATE INDEX IF NOT EXISTS idx_product_audit_log_article_id
            ON product_audit_log(article_id);
          CREATE INDEX IF NOT EXISTS idx_product_audit_log_changed_at
            ON product_audit_log(changed_at DESC);
        `);

        // 4d. published_at Spalte zu articles hinzufügen (für Publish-Workflow)
        await pool.query(`
          ALTER TABLE articles ADD COLUMN IF NOT EXISTS published_at TIMESTAMP;
        `);

        await pool.query(
          `INSERT INTO schema_migrations (migration_name) VALUES ('0014_product_manager_api')
           ON CONFLICT (migration_name) DO NOTHING`
        );
        console.log('[Migrations] 0014_product_manager_api: DONE');
      } else {
        console.log('[Migrations] 0014_product_manager_api: already applied, skipping');
      }
    }
  } catch (err) {
    console.warn('[Migrations] Migration system error (non-fatal):', err);
  }
  // ============================================================

  // Auto-migrate: Packstation – dhl_post_number in customers
  try {
    const pool = await getPool();
    if (pool) {
      await pool.query(`
        ALTER TABLE customers
          ADD COLUMN IF NOT EXISTS dhl_post_number VARCHAR(20);
      `);
      console.log('[Server] customers.dhl_post_number column ready (Packstation)');
    }
  } catch (err) {
    console.warn('[Server] Failed to add dhl_post_number to customers (non-fatal):', err);
  }

  // Auto-migrate: Packstation – delivery_type + dhl_post_number in orders
  try {
    const pool = await getPool();
    if (pool) {
      await pool.query(`
        ALTER TABLE orders
          ADD COLUMN IF NOT EXISTS delivery_type VARCHAR(20) NOT NULL DEFAULT 'home',
          ADD COLUMN IF NOT EXISTS dhl_post_number VARCHAR(20);
      `);
      console.log('[Server] orders.delivery_type + dhl_post_number columns ready (Packstation)');
    }
  } catch (err) {
    console.warn('[Server] Failed to add packstation columns (non-fatal):', err);
  }

  // Auto-migrate: Sprint 3 – seoKeywords, merchantTitle, merchantDescription (additiv, idempotent)
  try {
    const pool3 = await getPool();
    if (pool3) {
      await pool3.query(`ALTER TABLE article_seo ADD COLUMN IF NOT EXISTS seo_keywords VARCHAR(500)`);
      await pool3.query(`ALTER TABLE article_merchant ADD COLUMN IF NOT EXISTS merchant_title VARCHAR(150)`);
      await pool3.query(`ALTER TABLE article_merchant ADD COLUMN IF NOT EXISTS merchant_description TEXT`);
      console.log('[Server] Sprint 3 Migration: seoKeywords + merchantTitle + merchantDescription ready (idempotent)');
    }
  } catch (err) {
    console.warn('[Server] Sprint 3 Migration fehlgeschlagen (non-fatal):', err);
  }

  // Auto-migrate: Smart Substitution – substitution_config Tabelle (additiv, idempotent)
  try {
    const poolSub = await getPool();
    if (poolSub) {
      await poolSub.query(`
        CREATE TABLE IF NOT EXISTS substitution_config (
          id          INTEGER PRIMARY KEY DEFAULT 1,
          enabled     BOOLEAN NOT NULL DEFAULT FALSE,
          updated_at  TIMESTAMP NOT NULL DEFAULT NOW(),
          CONSTRAINT substitution_config_single_row CHECK (id = 1)
        )
      `);
      // Standardzeile anlegen falls nicht vorhanden (Feature ist standardmäßig AUS)
      await poolSub.query(`
        INSERT INTO substitution_config (id, enabled, updated_at)
        VALUES (1, FALSE, NOW())
        ON CONFLICT (id) DO NOTHING
      `);
      console.log('[Server] substitution_config table ready (Smart Substitution: default OFF)');
    }
  } catch (err) {
    console.warn('[Server] substitution_config migration fehlgeschlagen (non-fatal):', err);
  }

  // ── KWK-Modul: Auto-Migration (additiv, idempotent) ──────────────────────────────────────────────────────────────────────────────────────
  // Neue Tabellen: kwk_accounts, kwk_ledger, kwk_referrals, kwk_audit_log
  // Keine bestehenden Tabellen werden verändert.
  try {
    const kwkPool = await getPool();
    if (!kwkPool) throw new Error("DB not available");
    // Enums erstellen (IF NOT EXISTS via DO $$ ... $$)
    await kwkPool.query(`
      DO $$ BEGIN
        CREATE TYPE kwk_status AS ENUM ('aktiv', 'gesperrt', 'review', 'deaktiviert');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);
    await kwkPool.query(`
      DO $$ BEGIN
        CREATE TYPE kwk_ledger_type AS ENUM ('pending_credit', 'credit_released', 'redeemed', 'cancelled', 'refund', 'manual_correction');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);
    await kwkPool.query(`
      DO $$ BEGIN
        CREATE TYPE kwk_ledger_status AS ENUM ('pending', 'confirmed', 'cancelled');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);
    await kwkPool.query(`
      DO $$ BEGIN
        CREATE TYPE kwk_referral_status AS ENUM ('pending', 'confirmed', 'cancelled', 'review');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);
    // kwk_accounts
    await kwkPool.query(`
      CREATE TABLE IF NOT EXISTS kwk_accounts (
        id SERIAL PRIMARY KEY,
        kwk_number VARCHAR(20) NOT NULL UNIQUE,
        referral_code VARCHAR(50) NOT NULL UNIQUE,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255) NOT NULL UNIQUE,
        phone VARCHAR(50) NOT NULL,
        password_hash TEXT NOT NULL,
        status kwk_status NOT NULL DEFAULT 'aktiv',
        credit_available NUMERIC(10,2) NOT NULL DEFAULT 0.00,
        credit_pending NUMERIC(10,2) NOT NULL DEFAULT 0.00,
        credit_redeemed NUMERIC(10,2) NOT NULL DEFAULT 0.00,
        company VARCHAR(255),
        whatsapp VARCHAR(50),
        notes TEXT,
        login_attempts INTEGER NOT NULL DEFAULT 0,
        login_locked_until TIMESTAMP,
        last_login TIMESTAMP,
        reset_token VARCHAR(128),
        reset_token_expires_at TIMESTAMP,
        deleted_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    // kwk_ledger
    await kwkPool.query(`
      CREATE TABLE IF NOT EXISTS kwk_ledger (
        id SERIAL PRIMARY KEY,
        kwk_id INTEGER NOT NULL REFERENCES kwk_accounts(id) ON DELETE RESTRICT ON UPDATE CASCADE,
        order_id VARCHAR(50),
        amount NUMERIC(10,2) NOT NULL,
        type kwk_ledger_type NOT NULL,
        status kwk_ledger_status NOT NULL DEFAULT 'pending',
        note TEXT,
        created_by VARCHAR(100) NOT NULL DEFAULT 'system',
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    // kwk_referrals
    await kwkPool.query(`
      CREATE TABLE IF NOT EXISTS kwk_referrals (
        id SERIAL PRIMARY KEY,
        kwk_id INTEGER NOT NULL REFERENCES kwk_accounts(id) ON DELETE RESTRICT ON UPDATE CASCADE,
        order_id VARCHAR(50) NOT NULL UNIQUE,
        customer_email VARCHAR(255),
        customer_phone VARCHAR(50),
        customer_address_hash VARCHAR(64),
        discount_applied NUMERIC(10,2) NOT NULL DEFAULT 0.00,
        commission_base NUMERIC(10,2) NOT NULL DEFAULT 0.00,
        commission_amount NUMERIC(10,2) NOT NULL DEFAULT 0.00,
        fraud_flags TEXT,
        status kwk_referral_status NOT NULL DEFAULT 'pending',
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    // kwk_audit_log
    await kwkPool.query(`
      CREATE TABLE IF NOT EXISTS kwk_audit_log (
        id SERIAL PRIMARY KEY,
        kwk_id INTEGER,
        admin_user VARCHAR(100) NOT NULL,
        action VARCHAR(100) NOT NULL,
        old_value TEXT,
        new_value TEXT,
        note TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    // Indizes
    await kwkPool.query(`CREATE INDEX IF NOT EXISTS kwk_ledger_kwk_id_idx ON kwk_ledger(kwk_id)`);
    await kwkPool.query(`CREATE INDEX IF NOT EXISTS kwk_ledger_order_id_idx ON kwk_ledger(order_id)`);
    await kwkPool.query(`CREATE INDEX IF NOT EXISTS kwk_ledger_type_status_idx ON kwk_ledger(type, status)`);
    await kwkPool.query(`CREATE INDEX IF NOT EXISTS kwk_referrals_kwk_id_idx ON kwk_referrals(kwk_id)`);
    await kwkPool.query(`CREATE INDEX IF NOT EXISTS kwk_referrals_status_idx ON kwk_referrals(status)`);
    await kwkPool.query(`CREATE INDEX IF NOT EXISTS kwk_audit_log_kwk_id_idx ON kwk_audit_log(kwk_id)`);
    // Feature Flag in shop_settings (additiv, idempotent)
    await kwkPool.query(`
      INSERT INTO shop_settings (key, value) VALUES ('kwk_enabled', 'false')
      ON CONFLICT (key) DO NOTHING
    `);
    console.log('[Server] KWK-Modul: Tabellen + Indizes + Feature Flag bereit (FEATURE_KWK_ENABLED=false)');
  } catch (err) {
    console.warn('[Server] KWK-Migration fehlgeschlagen (non-fatal):', err);
  }
  // RPP referral identities, permanent customer assignments and the order-event
  // cursor are additive and isolated from the existing KWK/Creator ledgers.
  // Failure keeps every business route closed; no historical assignment is inferred.
  await ensureRppReferralSchema();
  console.log("[Server] RPP referral/feed schema ready");

  // Required additive schema, no stats/backfill autorun. Failure keeps ready closed.
  await ensurePermissionsSchema();

  // Login/reset schema is required; never mark routes ready after a failed
  // migration. KWK base tables have been created by the existing bootstrap.
  await ensureAccountSecuritySchema();
  // Priority references stock_history; base startup is now complete.
  await ensurePriorityOrderIntegritySchema();

  // Financial invariants are mandatory and run AFTER the existing KWK base tables.
  // Duplicates fail readiness visibly; never repair historical balances automatically.
  await ensurePartnerFinancialSchema();
  // Owner-authorized block of exactly Manuel's partner features; no role grant,
  // financial adjustment, historical order rewrite or notification is performed.
  await applyManuelPartnerBenefitBlock();
  // Disabled by default; enabled releases initialise before readiness to avoid stale campaign pricing.
  await initialiseLeadCampaigns();
}

const server = app.listen(port, "0.0.0.0", () => {
  console.log(`[Server] 369 Research Backend listening on port ${port}; initialization continues in the background`);
});

server.on("error", (err) => {
  startupState = "failed";
  console.error("[Server] HTTP listener failed:", err);
});

start().then(() => {
  startupState = "ready";
  startLeadCampaignWorker();
  console.log(`[Server] 369 Research Backend ready after ${Date.now() - startupStartedAt}ms`);
  // The email archive scheduler is permanently disabled in backupService, so
  // this remains a safe no-op while preserving the platform-snapshot policy.
  startBackupScheduler();
  // Wise schema/API/worker failures are disjoint from core application readiness.
  // Persisted disabled is the default; startup never enables or backfills payments.
  try { startWisePaymentWorker(); } catch { console.warn('[Wise] worker startup unavailable (non-fatal)'); }
  // Separate opt-in status mail; missing configuration never blocks shop readiness.
  void startWidgetStatusMailJob().catch(() => console.warn('[Widget-Statusmail] startup unavailable (disabled or unconfigured)'));
  // Historical KWK positions are reconciled only after the shop is ready, so
  // they never prolong startup. The ledger operation is order-locked and
  // idempotent; it releases only pending credits with a stored paid timestamp.
  void reconcilePaidKwkCredits().then((result) => {
    console.log(`[KWK] Zahlungsabgleich abgeschlossen: ${result.released} freigegeben, ${result.skipped} übersprungen, ${result.failed} Fehler`);
  }).catch((err) => {
    console.error("[KWK] Zahlungsabgleich fehlgeschlagen (non-fatal):", err);
  });
}).catch((err) => {
  startupState = "failed";
  console.error("[Server] Initialization failed; liveness remains available and business routes stay blocked:", err);
});
