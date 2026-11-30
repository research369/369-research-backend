/**
 * KWK Router – Kunden-werben-Kunden API
 *
 * ISOLIERTES MODUL: Alle Endpunkte unter /api/v1/kwk
 * Keine bestehenden Router werden verändert.
 *
 * Endpunkte:
 *   PUBLIC:
 *     kwk.register        – Registrierung
 *     kwk.login           – Login
 *     kwk.validateCode    – KWK-Code im Checkout prüfen
 *     kwk.requestReset    – Passwort-Reset anfordern
 *     kwk.resetPassword   – Passwort zurücksetzen
 *
 *   KWK-AUTH (JWT):
 *     kwk.getProfile      – Dashboard-Daten
 *     kwk.getLedger       – Guthaben-Verlauf
 *     kwk.getReferrals    – Geworbene Bestellungen
 *     kwk.redeemCredit    – Guthaben einlösen (Checkout)
 *
 *   ADMIN (WaWi-Auth):
 *     kwk.adminList       – Alle KWK-Accounts
 *     kwk.adminGet        – Einzelner Account
 *     kwk.adminUpdate     – Status ändern, Notiz
 *     kwk.adminLedger     – Ledger eines Accounts
 *     kwk.adminManualCredit – Manuelle Gutschrift/Korrektur
 */

import { confirmAccountReset, enforceAuthRateLimit, findKwkResetAccount, invalidateAccountReset, issueAccountReset } from "./accountSecurityService.js";
import { z } from "zod";
import { assertNoExclusiveCampaignBenefitFromDb } from "./exclusiveCampaignPolicy.js";
import bcrypt from "bcryptjs";
import { router, publicProcedure, adminProcedure, middleware } from "./trpc.js";
import { getPool } from "./db.js";
import { isCustomerPartnerBenefitBlocked, PARTNER_BENEFITS_BLOCKED } from "./customerPartnerBenefitBlock.js";
import { ENV } from "./env.js";
import {
  isKwkEnabled,
  generateReferralCode,
  computeBalanceFromLedger,
  detectFraudFlags,
  hashAddress,
  auditLog,
  checkLoginRateLimit,
  recordFailedLogin,
  resetLoginAttempts,
  calculateKwkDiscount,
  KWK_DISCOUNT_PERCENT,
  KWK_COMMISSION_PERCENT,
  syncKwkAccountCache,
} from "./kwkService.js";
import type { Request } from "express";
import { createKwkDemoToken, createKwkToken, verifyKwkDemoToken, getAuthenticatedKwkFromToken } from "./kwkAuth.js";
import {
  getKwkDemoAccountByEmail,
  getKwkDemoAccountById,
  getKwkDemoBalance,
  listKwkDemoLedger,
  listKwkDemoReferrals,
  normalizeKwkDemoEmail,
  recordKwkDemoLogin,
} from "./kwkDemoService.js";

// ── KWK Auth Helpers ──────────────────────────────────────────────────────

async function getKwkFromRequest(req: Request): Promise<{ kwkId: number; sessionVersion: number } | null> {
  const authHeader = req.headers.authorization;
  let token: string | undefined;
  if (authHeader?.startsWith("Bearer ")) {
    token = authHeader.slice(7);
  }
  if (!token) return null;
  return getAuthenticatedKwkFromToken(token);
}

// Middleware: KWK-Auth prüfen
const kwkAuthMiddleware = middleware(async ({ ctx, next }) => {
  const kwkAuth = await getKwkFromRequest(ctx.req as Request);
  if (!kwkAuth) {
    throw new Error("KWK-Authentifizierung erforderlich");
  }
  return next({ ctx: { ...ctx, kwkId: kwkAuth.kwkId, kwkSessionVersion: kwkAuth.sessionVersion } });
});

const kwkProcedure = publicProcedure.use(kwkAuthMiddleware);

async function getKwkDemoFromRequest(req: Request): Promise<{ demoAccountId: number } | null> {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
  if (!token) return null;
  return verifyKwkDemoToken(token);
}

// The demo middleware intentionally only accepts `kwk_demo` tokens. It never
// reads productive KWK accounts or accepts productive KWK tokens.
const kwkDemoAuthMiddleware = middleware(async ({ ctx, next }) => {
  const demoAuth = await getKwkDemoFromRequest(ctx.req as Request);
  if (!demoAuth) throw new Error("Demo-Authentifizierung erforderlich");
  const account = await getKwkDemoAccountById(demoAuth.demoAccountId);
  if (!account) throw new Error("Demo-Schauaccount ist nicht aktiv");
  return next({ ctx: { ...ctx, kwkDemoAccountId: account.id } });
});

const kwkDemoProcedure = publicProcedure.use(kwkDemoAuthMiddleware);

function requireKwkDemoAccountId(context: unknown): number {
  const value = (context as { kwkDemoAccountId?: unknown }).kwkDemoAccountId;
  if (!Number.isInteger(value)) throw new Error("Demo-Authentifizierung erforderlich");
  return value as number;
}

// Middleware: Feature Flag prüfen
const kwkEnabledMiddleware = middleware(async ({ next }) => {
  const enabled = await isKwkEnabled();
  if (!enabled) {
    throw new Error("KWK-Programm ist derzeit nicht aktiv");
  }
  return next();
});

const kwkPublicProcedure = publicProcedure.use(kwkEnabledMiddleware);
const kwkAuthProcedure = kwkProcedure.use(kwkEnabledMiddleware);

// ── Router ────────────────────────────────────────────────────────────────

export const kwkRouter = router({

  // ── DEMO: ausschließlich getrennte, lesende Schau-Daten ─────────────────
  // These endpoints never consult kwk_accounts, kwk_ledger, kwk_referrals,
  // orders, customers, checkout or any payment/fulfilment operation.
  demoLogin: publicProcedure
    .input(z.object({
      email: z.string().email().max(320),
      password: z.string().min(1).max(100),
    }))
    .mutation(async ({ input }) => {
      const account = await getKwkDemoAccountByEmail(normalizeKwkDemoEmail(input.email));
      if (!account || !(await bcrypt.compare(input.password, account.password_hash))) {
        throw new Error("Ungültige Demo-Anmeldedaten");
      }

      await recordKwkDemoLogin(account.id);
      const balance = await getKwkDemoBalance(account.id);
      return {
        success: true,
        token: createKwkDemoToken(account.id),
        demo: true,
        name: account.name,
        email: account.email,
        demoNumber: account.demo_number,
        creditAvailable: balance.available,
        creditPending: balance.pending,
        creditRedeemed: balance.redeemed,
      };
    }),

  demoGetProfile: kwkDemoProcedure
    .query(async ({ ctx }) => {
      const account = await getKwkDemoAccountById(requireKwkDemoAccountId(ctx));
      if (!account) throw new Error("Demo-Schauaccount nicht gefunden");
      const balance = await getKwkDemoBalance(account.id);
      return {
        id: account.id,
        demo: true,
        name: account.name,
        email: account.email,
        demoNumber: account.demo_number,
        createdAt: account.created_at,
        creditAvailable: balance.available,
        creditPending: balance.pending,
        creditRedeemed: balance.redeemed,
      };
    }),

  demoGetLedger: kwkDemoProcedure
    .input(z.object({
      limit: z.number().min(1).max(100).default(50),
      offset: z.number().min(0).default(0),
    }).optional())
    .query(async ({ ctx, input }) => {
      const demoAccountId = requireKwkDemoAccountId(ctx);
      const limit = input?.limit ?? 50;
      const offset = input?.offset ?? 0;
      const [entries, balance] = await Promise.all([
        listKwkDemoLedger(demoAccountId, limit, offset),
        getKwkDemoBalance(demoAccountId),
      ]);
      return { entries, balance, demo: true };
    }),

  demoGetReferrals: kwkDemoProcedure
    .input(z.object({
      limit: z.number().min(1).max(100).default(50),
      offset: z.number().min(0).default(0),
    }).optional())
    .query(async ({ ctx, input }) => {
      const demoAccountId = requireKwkDemoAccountId(ctx);
      const limit = input?.limit ?? 50;
      const offset = input?.offset ?? 0;
      return { ...(await listKwkDemoReferrals(demoAccountId, limit, offset)), demo: true };
    }),

  // ── PUBLIC: Registrierung ──────────────────────────────────────────────
  register: kwkPublicProcedure
    .input(z.object({
      name: z.string().min(2).max(255),
      email: z.string().email().max(255),
      phone: z.string().min(5).max(50),
      password: z.string().min(8).max(100),
      passwordConfirm: z.string(),
      company: z.string().max(255).optional(),
      whatsapp: z.string().max(50).optional(),
      notes: z.string().max(1000).optional(),
      agreeToTerms: z.boolean(),
    }))
    .mutation(async ({ input }) => {
      if (input.password !== input.passwordConfirm) {
        throw new Error("Passwörter stimmen nicht überein");
      }
      if (!input.agreeToTerms) {
        throw new Error("Bitte stimme den KWK-Bedingungen zu");
      }

      const pool = await getPool();
      if (!pool) throw new Error("Database not available");

      if (await isCustomerPartnerBenefitBlocked(input, pool)) {
        throw new Error(PARTNER_BENEFITS_BLOCKED);
      }
      // Passwort hashen (bcrypt, gleiche Methode wie Partner-Auth)
      const passwordHash = await bcrypt.hash(input.password, 12);
      const client = await pool.connect();
      let account: { id: number; kwk_number: string; referral_code: string };
      try {
        await client.query("BEGIN");
        // Nummernvergabe und E-Mail-Prüfung werden serialisiert, damit auch zwei
        // gleichzeitige Registrierungen niemals dieselbe KWK-Nummer erhalten.
        await client.query("SELECT pg_advisory_xact_lock(hashtext('kwk-account-registration'))");
        const existing = await client.query(
          "SELECT id FROM kwk_accounts WHERE LOWER(TRIM(email)) = $1 LIMIT 1",
          [input.email.trim().toLowerCase()],
        );
        if (existing.rows.length > 0) {
          throw new Error("Diese E-Mail-Adresse ist bereits registriert");
        }

        const lastNumber = await client.query(
          `SELECT COALESCE(MAX(CAST(SUBSTRING(kwk_number FROM 5) AS INTEGER)), 100000) AS max_number
           FROM kwk_accounts WHERE kwk_number ~ '^KWK-[0-9]+$'`,
        );
        const kwkNumber = `KWK-${String(Number(lastNumber.rows[0].max_number) + 1).padStart(6, "0")}`;
        const referralCode = generateReferralCode(kwkNumber);
        const result = await client.query(
          `INSERT INTO kwk_accounts
             (kwk_number, referral_code, name, email, phone, password_hash, company, whatsapp, notes)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           RETURNING id, kwk_number, referral_code`,
          [
            kwkNumber,
            referralCode,
            input.name,
            input.email.trim().toLowerCase(),
            input.phone,
            passwordHash,
            input.company || null,
            input.whatsapp || null,
            input.notes || null,
          ],
        );
        account = result.rows[0];
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      const token = createKwkToken(account.id, 0);

      console.log(`[KWK] New account registered: ${account.kwk_number} (${input.email})`);

      return {
        success: true,
        id: account.id,
        token,
        kwkNumber: account.kwk_number,
        referralCode: account.referral_code,
        referralLink: `${ENV.frontendUrl}/r/${account.referral_code}`,
      };
    }),

  // ── PUBLIC: Login ──────────────────────────────────────────────────────
  login: kwkPublicProcedure
    .input(z.object({
      emailOrKwkNumber: z.string().trim().min(1).max(255),
      password: z.string().max(100),
    }))
    .mutation(async ({ input, ctx }) => {
      await enforceAuthRateLimit(ctx.req, "kwk.login", input.emailOrKwkNumber);
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");

      // Account suchen (E-Mail oder KWK-Nummer)
      const isKwkNumber = input.emailOrKwkNumber.toUpperCase().startsWith("KWK-");
      const result = await pool.query(
        isKwkNumber
          ? "SELECT * FROM kwk_accounts WHERE kwk_number = $1 AND deleted_at IS NULL LIMIT 1"
          : "SELECT * FROM kwk_accounts WHERE email = $1 AND deleted_at IS NULL LIMIT 1",
        [isKwkNumber ? input.emailOrKwkNumber.toUpperCase() : input.emailOrKwkNumber.toLowerCase()]
      );

      if (result.rows.length === 0) {
        throw new Error("Ungültige Anmeldedaten");
      }

      const account = result.rows[0];

      // Rate Limiting prüfen
      const rateLimit = await checkLoginRateLimit(account.id);
      if (rateLimit.locked) {
        throw new Error(`Account temporär gesperrt. Bitte versuche es nach ${rateLimit.lockedUntil?.toLocaleTimeString("de-DE")} erneut.`);
      }

      // Status prüfen
      if (account.status !== "aktiv") {
        throw new Error("Dieser Account ist nicht aktiv. Bitte kontaktiere den Support.");
      }

      // Passwort prüfen
      const valid = await bcrypt.compare(input.password, account.password_hash);
      if (!valid) {
        await recordFailedLogin(account.id);
        throw new Error("Ungültige Anmeldedaten");
      }

      // Login erfolgreich
      await resetLoginAttempts(account.id);

      const token = createKwkToken(account.id, Number(account.session_version || 0));
      const balance = await computeBalanceFromLedger(account.id);

      return {
        success: true,
        token,
        kwkNumber: account.kwk_number,
        referralCode: account.referral_code,
        referralLink: `${ENV.frontendUrl}/r/${account.referral_code}`,
        name: account.name,
        email: account.email,
        status: account.status,
        creditAvailable: balance.available,
        creditPending: balance.pending,
        creditRedeemed: balance.redeemed,
      };
    }),

  // ── PUBLIC: KWK-Code validieren (Checkout) ─────────────────────────────
  validateCode: kwkPublicProcedure
    .input(z.object({
      code: z.string(),
    }))
    .query(async ({ input }) => {
      await assertNoExclusiveCampaignBenefitFromDb();
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");

      const result = await pool.query(
        "SELECT id, kwk_number, name, status FROM kwk_accounts WHERE referral_code = $1 AND deleted_at IS NULL LIMIT 1",
        [input.code.toUpperCase()]
      );

      if (result.rows.length === 0) {
        return { valid: false, reason: "Ungültiger KWK-Code" };
      }

      const account = result.rows[0];

      if (account.status !== "aktiv") {
        return { valid: false, reason: "Dieser KWK-Code ist nicht aktiv" };
      }

      return {
        valid: true,
        kwkId: account.id,
        kwkNumber: account.kwk_number,
        discountPercent: KWK_DISCOUNT_PERCENT,
      };
    }),

  // ── KWK-AUTH: Profil abrufen ───────────────────────────────────────────
  getProfile: kwkAuthProcedure
    .query(async ({ ctx }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const { kwkId } = ctx as any;

      const result = await pool.query(
        "SELECT id, kwk_number, referral_code, name, email, phone, company, whatsapp, status, created_at FROM kwk_accounts WHERE id = $1",
        [kwkId]
      );

      if (result.rows.length === 0) throw new Error("Account nicht gefunden");

      const account = result.rows[0];
      const balance = await computeBalanceFromLedger(kwkId);

      return {
        id: account.id,
        kwkNumber: account.kwk_number,
        referralCode: account.referral_code,
        name: account.name,
        email: account.email,
        phone: account.phone,
        company: account.company,
        whatsapp: account.whatsapp,
        status: account.status,
        createdAt: account.created_at,
        referralLink: `${ENV.frontendUrl}/r/${account.referral_code}`,
        creditAvailable: balance.available,
        creditPending: balance.pending,
        creditRedeemed: balance.redeemed,
      };
    }),

  // ── KWK-AUTH: Ledger abrufen ───────────────────────────────────────────
  getLedger: kwkAuthProcedure
    .input(z.object({
      limit: z.number().min(1).max(100).default(50),
      offset: z.number().min(0).default(0),
    }).optional())
    .query(async ({ ctx, input }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const { kwkId } = ctx as any;
      const limit = input?.limit ?? 50;
      const offset = input?.offset ?? 0;

      const result = await pool.query(
        `SELECT id, order_id, amount, type, status, note, created_at
         FROM kwk_ledger
         WHERE kwk_id = $1
         ORDER BY created_at DESC
         LIMIT $2 OFFSET $3`,
        [kwkId, limit, offset]
      );

      const balance = await computeBalanceFromLedger(kwkId);

      return {
        entries: result.rows,
        balance,
      };
    }),

  // ── KWK-AUTH: Geworbene Bestellungen ──────────────────────────────────
  getReferrals: kwkAuthProcedure
    .input(z.object({
      limit: z.number().min(1).max(100).default(50),
      offset: z.number().min(0).default(0),
    }).optional())
    .query(async ({ ctx, input }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const { kwkId } = ctx as any;
      const limit = input?.limit ?? 50;
      const offset = input?.offset ?? 0;

      const result = await pool.query(
        `SELECT id, order_id, discount_applied, commission_base, commission_amount, status, created_at
         FROM kwk_referrals
         WHERE kwk_id = $1
         ORDER BY created_at DESC
         LIMIT $2 OFFSET $3`,
        [kwkId, limit, offset]
      );

      const total = await pool.query(
        "SELECT COUNT(*) FROM kwk_referrals WHERE kwk_id = $1",
        [kwkId]
      );

      return {
        referrals: result.rows,
        total: parseInt(total.rows[0].count),
      };
    }),

  // ── KWK-AUTH: Guthaben einlösen ────────────────────────────────────────
  redeemCredit: kwkAuthProcedure
    .input(z.object({
      orderId: z.string(),
      amount: z.number().positive(),
    }))
    .mutation(async ({ ctx, input }) => {
      await assertNoExclusiveCampaignBenefitFromDb();
      const { kwkId } = ctx as any;

      // Guthaben einlösen (Service-Funktion, atomar)
      const { redeemCredit } = await import("./kwkService.js");
      await redeemCredit(kwkId, input.orderId, input.amount);

      const balance = await computeBalanceFromLedger(kwkId);

      return {
        success: true,
        amountRedeemed: input.amount,
        newBalance: balance.available,
      };
    }),

  // ── ADMIN: Alle KWK-Accounts ───────────────────────────────────────────
  adminList: adminProcedure
    .input(z.object({
      search: z.string().optional(),
      status: z.enum(["aktiv", "gesperrt", "review", "deaktiviert"]).optional(),
      limit: z.number().min(1).max(200).default(50),
      offset: z.number().min(0).default(0),
    }).optional())
    .query(async ({ input }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const limit = input?.limit ?? 50;
      const offset = input?.offset ?? 0;

      let query = `
        SELECT id, kwk_number, referral_code, name, email, phone, company, status,
               credit_available, credit_pending, credit_redeemed, created_at, last_login
        FROM kwk_accounts
        WHERE deleted_at IS NULL
      `;
      const params: any[] = [];

      if (input?.search) {
        params.push(`%${input.search}%`);
        query += ` AND (name ILIKE $${params.length} OR email ILIKE $${params.length} OR kwk_number ILIKE $${params.length})`;
      }
      if (input?.status) {
        params.push(input.status);
        query += ` AND status = $${params.length}`;
      }

      query += ` ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
      params.push(limit, offset);

      const result = await pool.query(query, params);
      const countResult = await pool.query(
        "SELECT COUNT(*) FROM kwk_accounts WHERE deleted_at IS NULL",
        []
      );

      return {
        accounts: result.rows,
        total: parseInt(countResult.rows[0].count),
      };
    }),

  // ── ADMIN: Account aktualisieren ──────────────────────────────────────
  adminUpdate: adminProcedure
    .input(z.object({
      kwkId: z.number(),
      status: z.enum(["aktiv", "gesperrt", "review", "deaktiviert"]).optional(),
      notes: z.string().optional(),
      adminNote: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const adminUser = (ctx as any).user?.username || "admin";

      // Alten Wert lesen
      const old = await pool.query(
        "SELECT status, notes FROM kwk_accounts WHERE id = $1",
        [input.kwkId]
      );
      if (old.rows.length === 0) throw new Error("Account nicht gefunden");

      const updates: string[] = [];
      const params: any[] = [];

      if (input.status !== undefined) {
        params.push(input.status);
        updates.push(`status = $${params.length}`);
      }
      if (input.notes !== undefined) {
        params.push(input.notes);
        updates.push(`notes = $${params.length}`);
      }

      if (updates.length > 0) {
        updates.push("updated_at = NOW()");
        params.push(input.kwkId);
        await pool.query(
          `UPDATE kwk_accounts SET ${updates.join(", ")} WHERE id = $${params.length}`,
          params
        );
      }

      // Audit-Log
      await auditLog(
        input.kwkId,
        adminUser,
        "account_update",
        JSON.stringify({ status: old.rows[0].status }),
        JSON.stringify({ status: input.status }),
        input.adminNote
      );

      return { success: true };
    }),

  // ── ADMIN: Ledger eines Accounts ──────────────────────────────────────
  adminLedger: adminProcedure
    .input(z.object({
      kwkId: z.number(),
      limit: z.number().min(1).max(200).default(100),
    }))
    .query(async ({ input }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");

      const result = await pool.query(
        `SELECT id, order_id, amount, type, status, note, created_by, created_at
         FROM kwk_ledger
         WHERE kwk_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [input.kwkId, input.limit]
      );

      const balance = await computeBalanceFromLedger(input.kwkId);

      return {
        entries: result.rows,
        balance,
      };
    }),

  // ── ADMIN: Manuelle Gutschrift/Korrektur ───────────────────────────────
  adminManualCredit: adminProcedure
    .input(z.object({
      kwkId: z.number(),
      amount: z.number(), // positiv = Gutschrift, negativ = Korrektur
      note: z.string().min(3),
    }))
    .mutation(async ({ input, ctx }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const adminUser = (ctx as any).user?.username || "admin";

      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        await client.query(
          `INSERT INTO kwk_ledger (kwk_id, amount, type, status, note, created_by)
           VALUES ($1, $2, 'manual_correction', 'confirmed', $3, $4)`,
          [input.kwkId, input.amount.toFixed(2), input.note, adminUser]
        );

        // Der Ledger ist die führende Quelle; Anzeige-Caches werden innerhalb
        // derselben Transaktion mit exakt derselben Berechnung synchronisiert.
        await syncKwkAccountCache(input.kwkId, client);

        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }

      await auditLog(
        input.kwkId,
        adminUser,
        "manual_credit",
        null,
        input.amount.toFixed(2),
        input.note
      );

      return { success: true };
    }),

  // ── ADMIN: Feature Flag umschalten ────────────────────────────────────
  adminToggleFeature: adminProcedure
    .input(z.object({
      enabled: z.boolean(),
    }))
    .mutation(async ({ input, ctx }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const adminUser = (ctx as any).user?.username || "admin";

      await pool.query(
        `INSERT INTO shop_settings (key, value) VALUES ('kwk_enabled', $1)
         ON CONFLICT (key) DO UPDATE SET value = $1`,
        [input.enabled ? "true" : "false"]
      );

      await auditLog(
        null,
        adminUser,
        "feature_flag_toggle",
        (!input.enabled).toString(),
        input.enabled.toString(),
        `KWK-Modul ${input.enabled ? "aktiviert" : "deaktiviert"}`
      );

            console.log(`[KWK] Feature flag set to: ${input.enabled} by ${adminUser}`);
      return { success: true, enabled: input.enabled };
    }),


  // ── PUBLIC: Passwort-Reset anfordern ─────────────────────────────────────────
  // Sendet eine Reset-E-Mail mit einem 1-Stunde gültigen Token
  requestPasswordReset: publicProcedure
    .input(z.object({ email: z.string().email() }))
    .mutation(async ({ input, ctx }) => {
      await enforceAuthRateLimit(ctx.req, "kwk.reset.request", input.email);
      const RESEND_KEY = process.env.RESEND_API_KEY;
      if (!RESEND_KEY) return { success: false, message: "E-Mail-Service nicht verfügbar. Bitte später erneut versuchen." };
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");

      // Prüfen ob E-Mail existiert (kein Fehler wenn nicht – Security)
      const { rows } = await pool.query(
        "SELECT id, name FROM kwk_accounts WHERE email = $1 AND status = 'aktiv' AND deleted_at IS NULL LIMIT 1",
        [input.email.toLowerCase()]
      );

      if (rows.length > 0) {
        const account = rows[0];
        const token = await issueAccountReset("kwk", account.id);
        if (!token) return { success: true, message: "Falls diese E-Mail registriert ist, erhältst du in Kürze eine Nachricht." };

        // Reset-E-Mail senden via Resend
        const resetUrl = `https://www.369research.eu/kwk/reset-password?token=${token}`;
        try {
          const response = await fetch("https://api.resend.com/emails", {
            method: "POST",
            signal: AbortSignal.timeout(15_000),
            headers: { "Authorization": `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              from: "369 Research <noreply@mail.369research.eu>",
              to: [input.email.toLowerCase()],
              subject: "Dein KWK-Passwort zurücksetzen – 369 Research",
              html: `
                <div style="font-family:Arial,sans-serif;max-width:500px;margin:0 auto;background:#f9fafb;padding:24px;border-radius:12px;">
                  <h2 style="color:#0040C1;margin:0 0 16px;">Passwort zurücksetzen</h2>
                  <p style="color:#374151;font-size:14px;">Hallo ${account.name},</p>
                  <p style="color:#374151;font-size:14px;">du hast einen Passwort-Reset für dein KWK-Konto angefordert. Klicke auf den Button, um ein neues Passwort zu setzen:</p>
                  <div style="text-align:center;margin:24px 0;">
                    <a href="${resetUrl}" style="background:#0040C1;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:14px;">
                      Passwort zurücksetzen
                    </a>
                  </div>
                  <p style="color:#6b7280;font-size:12px;">Dieser Link ist 1 Stunde gültig. Falls du keinen Reset angefordert hast, ignoriere diese E-Mail.</p>
                  <p style="color:#9ca3af;font-size:11px;margin-top:16px;">369 Research · KWK-Programm · Research Use Only</p>
                </div>
              `,
            }),
          });
          if (!response.ok) {
            await invalidateAccountReset("kwk", account.id, token);
            return { success: false, message: "E-Mail-Service hat den Resetversand abgelehnt." };
          }
        } catch {
          await invalidateAccountReset("kwk", account.id, token);
          return { success: false, message: "Resetversand konnte nicht bestätigt werden. Bitte später erneut versuchen." };
        }
      }

      // Immer gleiche Antwort (Security: kein Hinweis ob E-Mail existiert)
      return { success: true, message: "Falls diese E-Mail registriert ist, erhältst du in Kürze eine Nachricht." };
    }),

  // ── PUBLIC: Passwort zurücksetzen ─────────────────────────────────────────────
  // Setzt das Passwort mit einem gültigen Token zurück
  confirmPasswordReset: publicProcedure
    .input(z.object({
      token: z.string().regex(/^[a-f0-9]{64}$/),
      newPassword: z.string().min(8).max(100),
    }))
    .mutation(async ({ input, ctx }) => {
      await enforceAuthRateLimit(ctx.req, "kwk.reset.confirm", input.token);
      const id = await findKwkResetAccount(input.token);
      if (!id) throw new Error("Ungültiger oder abgelaufener Reset-Link.");
      const passwordHash = await bcrypt.hash(input.newPassword, 12);
      if (!await confirmAccountReset("kwk", id, input.token, passwordHash)) {
        throw new Error("Ungültiger oder bereits verwendeter Reset-Link.");
      }
      return { success: true, message: "Passwort erfolgreich zurückgesetzt. Du kannst dich jetzt einloggen." };
    }),

  // ── ADMIN: Feature Flag Status lesen ──────────────────────────────────────────────────────────────────────────────────────
  getFeatureStatus: adminProcedure
    .query(async () => {
      const enabled = await isKwkEnabled();
      return { enabled };
    }),
});
