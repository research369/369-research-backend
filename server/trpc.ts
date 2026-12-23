import {trackCustomerCreation} from './customerCreationMaintenance.js';
import { recordAdminMutation } from "./adminChangeLogService.js";
import { initTRPC, TRPCError } from "@trpc/server";
import { assertContactEmailCorrectionCapability } from "./contactEmailCorrectionService.js";
import { assertOperationsAccountCapability, OPERATIONS_CAPABILITIES, type OperationsCapability } from "./operationsAccountPermissions.js";
import superjson from "superjson";
import type { Request, Response } from "express";

export interface Context {
  /** Scope-bound agent requests cannot use interactive owner amendment privileges. */
  externalAgent?: true;
  /** Internal diagnostic principal only. Never accepted in a public request. */
  operationsPreview?: {partnerId?:number;kwkCreditAccountId?:number};
  jarvyOrder?: import('./jarvyOrderContract.js').JarvyOrderContext;
  screenshotOrder?: import('./screenshotOrderContract.js').ScreenshotOrderContext;
  req: Request;
  res: Response;
  user: {
    id: number;
    username: string;
    name: string | null;
    email: string | null;
    role: string;
  } | null;
}

const t = initTRPC.context<Context>().create({
  transformer: superjson,
});

export const router = t.router;
const tracked=t.procedure.use(t.middleware(({path,type,next})=>trackCustomerCreation(path,type,next)));
export const publicProcedure = tracked;
export const middleware = t.middleware;

const isAuthed = middleware(({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Bitte anmelden" });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

const isAdmin = middleware(({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Bitte anmelden" });
  }
  if (ctx.user.role !== "admin") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Keine Berechtigung" });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

const auditAdminMutation = middleware(async ({ ctx, path, type, input, next }) => {
  const result = await next();
  const unchangedOrderEdit = result.ok && ['order.update','update'].includes(path) && (result.data as any)?.unchanged === true;
  const screenshotReadOnly = ['screenshotOrder.customers','screenshotOrder.quote','screenshotOrder.extract'].includes(path)
    || (ctx.screenshotOrder?.mode === 'preview');
  if (type === "mutation" && result.ok && ctx.user?.role === "admin" && !unchangedOrderEdit && !screenshotReadOnly) {
    // Storage problems must never turn a successful business action into a failed one.
    // The journal stores procedure paths and safe field names, never submitted values.
    void recordAdminMutation({
      path,
      actor: ctx.user.username || ctx.user.email || "admin",
      input,
    });
  }
  return result;
});

export const protectedProcedure = tracked.use(isAuthed).use(auditAdminMutation);
export const adminProcedure = tracked.use(isAdmin).use(auditAdminMutation);

// Owner-authorized email corrections only. No role-wide customer/order write access.
// The correction service owns its atomic before/after and idempotency journal.
export const contactEmailCorrectionProcedure = tracked.use(isAuthed).use(middleware(async ({ ctx, next }) => {
  await assertContactEmailCorrectionCapability(ctx.user);
  return next({ ctx: { ...ctx, user: ctx.user! } });
})).use(auditAdminMutation);

// Only these narrowly scoped operations use Pakko's account-specific DB grants.
// No change to adminProcedure, productManagerProcedure or unrelated mutations.
function scopedOperationsProcedure(capability: OperationsCapability) {
  return tracked.use(isAuthed).use(middleware(async ({ ctx, path, type, input, next }) => {
    await assertOperationsAccountCapability(ctx.user, capability);
    const result = await next();
    if (type === "mutation" && result.ok) {
      // Includes granted non-admin operations; safe field names only, no values.
      await recordAdminMutation({ path, actor: ctx.user!.username, input });
    }
    return result;
  }));
}
export const scopedOperationsReadProcedure = scopedOperationsProcedure(OPERATIONS_CAPABILITIES.read);
export const scopedPartnerCreditProcedure = scopedOperationsProcedure(OPERATIONS_CAPABILITIES.partnerCredit);
export const scopedOrderCleanupProcedure = scopedOperationsProcedure(OPERATIONS_CAPABILITIES.orderCleanup);
export const scopedCampaignProcedure = scopedOperationsProcedure(OPERATIONS_CAPABILITIES.campaignSettings);

// Normal order.update; admin unchanged, non-admin only a DB-bound explicit order grant.
// Service owns an atomic before/after audit for every real change, including PM.
export const scopedOrderEditProcedure = tracked.use(isAuthed).use(middleware(async ({ctx,getRawInput,next}) => {
  const input=await getRawInput() as {orderId?:unknown} | null;
  await assertOperationsAccountCapability(ctx.user,OPERATIONS_CAPABILITIES.orderEdit,typeof input?.orderId==='string' ? input.orderId : undefined);
  return next({ctx:{...ctx,user:ctx.user!}});
})).use(auditAdminMutation);

// Product Manager: role = "admin" OR role = "product_manager"
// Kein Zugriff auf orders, customers, invoices, payments, checkout, users, migrations
const isProductManager = middleware(({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Bitte anmelden" });
  }
  if (ctx.user.role !== "admin" && ctx.user.role !== "product_manager") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Keine Berechtigung – product_manager oder admin erforderlich" });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

export const productManagerProcedure = t.procedure.use(isProductManager).use(auditAdminMutation);

// Goodies: product managers maintain the catalog while packing users assign
// items to orders. Neither role receives unrelated financial or user access.
const isGoodieOperator = middleware(({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Bitte anmelden" });
  }
  if (!["admin", "product_manager", "packing"].includes(ctx.user.role)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Keine Berechtigung für Goodies" });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

export const goodieProcedure = t.procedure.use(isGoodieOperator).use(auditAdminMutation);

// Packing: role = "admin" OR role = "packing"
// Zugriff auf: Bestellungen, Labels, Kunden, Artikel (lesen+Bestand), Rechnungen, Eingang
// KEIN Zugriff auf: Artikel anlegen, Partner anlegen, Benutzer anlegen
const isPacking = middleware(({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Bitte anmelden" });
  }
  if (ctx.user.role !== "admin" && ctx.user.role !== "packing") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Keine Berechtigung" });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

export const packingProcedure = t.procedure.use(isPacking).use(auditAdminMutation);

// Inventory-only access. Never use this for orders, customers or payments.
const isStockOperator = middleware(({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Bitte anmelden" });
  }
  if (!["admin", "packing", "product_manager"].includes(ctx.user.role)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Keine Berechtigung für Bestandskorrekturen" });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

export const stockProcedure = t.procedure.use(isStockOperator).use(auditAdminMutation);
