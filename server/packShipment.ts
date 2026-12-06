import type { PoolClient } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { orders } from "../drizzle/schema.js";
import {
  DhlRelabelService,
  recipientFromOrder,
  addressFingerprint,
  type LabelOrder,
} from "./dhlRelabelService.js";
import { PgDhlLabelStore } from "./dhlRelabelStore.js";
import {
  buildDhlLabelDocuments,
  prepareDhlLabel,
  requestDhlLabel,
} from "./dhlLabelPreparation.js";
import { cancelDhlShipment } from "./dhlCancellationService.js";
import { normalizeCountryToAlpha3 } from "./dhlService.js";
import {
  validateGermanAddress,
  persistAddressValidation,
} from "./addressValidationService.js";
import { parsePackingAutomationConfig } from "./shopSettingsRouter.js";
import {
  runOrderStatusFinancialTask,
  transitionOrderStatusInTransaction,
} from "./orderStatusService.js";
import { queueOrderTask, runOrderTask } from "./priorityOrderIntegrity.js";
import { sendShippingNotificationEmail } from "./emailService.js";
import { normalizeCommunicationLanguage } from "./communicationLanguageService.js";
import { snapshotFromPersistedOrder } from "./orderDiscountMessageService.js";
import { getDb, getPool } from "./db.js";

export class PackError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export async function packShippingConfig(db: PoolClient) {
  const { rows } = await db.query(
    "SELECT value FROM shop_settings WHERE key='packing_automation_config'",
  );
  const value = parsePackingAutomationConfig(rows[0]?.value);
  if (!value)
    throw new PackError(
      409,
      "Versandkonfiguration fehlt. Bitte intern prüfen.",
    );
  return value;
}

function checkDestination(order: LabelOrder) {
  if (
    /abholung|pickup|selbstabholer/i.test(
      [
        order.internalNote,
        order.paymentMethod,
        order.shippingCountry,
        order.country,
      ].join(" "),
    )
  )
    throw new PackError(409, "Dieser Auftrag ist zur Abholung vorgesehen.");
  if (normalizeCountryToAlpha3(order.country) === "CHE")
    throw new PackError(
      409,
      "Schweizversand benötigt das Zoll-Druckpaket in der internen WaWi.",
    );
}

// Uses the same durable reservation/unknown-outcome handling as the WaWi create route.
// Scope is rechecked during preparation under the carrier service's order lock.
export async function bookPackLabel(
  settings: Awaited<ReturnType<typeof packShippingConfig>>,
  id: string,
  operator: number,
  checkScope: (db: PoolClient) => Promise<void>,
  economyConfirmed: boolean,
) {
  let validatedFor: string | undefined;
  if (settings.requireDhlAddressValidation) {
    const db = await getDb();
    if (!db) throw new PackError(503, "Datenbank derzeit nicht verfügbar.");
    const [order] = await db
      .select()
      .from(orders)
      .where(eq(orders.orderId, id));
    if (!order) throw new PackError(404, "Packauftrag nicht verfügbar.");
    checkDestination(order);
    validatedFor = addressFingerprint(order);
    const input = {
      street: order.street,
      houseNumber: order.houseNumber,
      zip: order.zip,
      city: order.city,
      country: order.country,
      deliveryType:
        order.deliveryType === "packstation"
          ? ("packstation" as const)
          : ("home" as const),
    };
    const result = await validateGermanAddress(input);
    await persistAddressValidation({
      input,
      result,
      context: "shipping_automation",
      customerId: order.customerId,
      orderId: id,
      confirmedBy: "Versand/" + operator,
    });
    if (!["valid", "not_applicable"].includes(result.status))
      throw new PackError(409, "Lieferadresse muss intern geprüft werden.");
  }
  const service = new DhlRelabelService(
    new PgDhlLabelStore(getPool, checkScope),
    {
      prepare: async (order) => {
        checkDestination(order);
        const domestic = normalizeCountryToAlpha3(order.country) === "DEU";
        const station =
          ["packstation", "postfiliale"].includes(order.deliveryType) ||
          /^(packstation|postfiliale)\b/i.test(order.street);
        const profile = domestic
          ? station
            ? settings.packstationProfile
            : settings.domesticProfile
          : settings.internationalProfile;
        if (profile === "DHL_DE_ECONOMY" && !economyConfirmed)
          throw new PackError(
            409,
            "Bitte Maße und Gewicht für das Kleinpaket bestätigen.",
          );
        if (validatedFor && addressFingerprint(order) !== validatedFor)
          throw new PackError(
            409,
            "Lieferadresse wurde geändert. Bitte nochmals prüfen.",
          );
        return prepareDhlLabel(order, { shippingProfile: profile });
      },
      create: requestDhlLabel,
      documents: buildDhlLabelDocuments,
      cancel: cancelDhlShipment,
    },
  );
  try {
    const result = await service.execute(
      "create",
      { orderId: id },
      "Versand/" + operator,
    );
    if (!result.body.success)
      throw new PackError(
        409,
        "Kein bestätigtes DHL-Label verfügbar. Bitte den DHL-Status intern prüfen.",
      );
  } catch (e) {
    if (e instanceof PackError) throw e;
    throw new PackError(
      409,
      "DHL-Label derzeit nicht verfügbar. Bitte Versandprofil, Adresse und DHL-Status prüfen.",
    );
  }
}

export async function currentPackLabel(db: PoolClient, id: string) {
  const [order] = await drizzle(db)
    .select()
    .from(orders)
    .where(eq(orders.orderId, id));
  checkDestination(order);
  const { rows } = await db.query(
    `SELECT g.id,g.state,g.tracking_number,g.shipping_profile,g.recipient_snapshot,
    g.original_label_content AS pdf,EXISTS(SELECT 1 FROM dhl_label_operations x
    WHERE x.order_id=g.order_id AND x.state IN ('pending','unknown')) AS blocked
    FROM dhl_label_generations g WHERE g.order_id=$1 AND g.state<>'create_rejected'
    ORDER BY g.generation DESC LIMIT 1`,
    [id],
  );
  const g = rows[0];
  const recipient = recipientFromOrder(order);
  if (
    !g ||
    g.blocked ||
    !["active", "cancel_rejected", "manifested"].includes(g.state) ||
    !["DHL_DE_STANDARD", "DHL_DE_ECONOMY", "DHL_EU"].includes(
      g.shipping_profile,
    ) ||
    !g.tracking_number ||
    order.trackingCarrier !== "DHL" ||
    order.trackingNumber !== g.tracking_number ||
    !Object.entries(recipient).every(
      ([k, v]) => g.recipient_snapshot?.[k] === v,
    ) ||
    !g.pdf ||
    !Buffer.from(g.pdf, "base64").subarray(0, 5).equals(Buffer.from("%PDF-"))
  )
    throw new PackError(
      409,
      "Kein gültiges Versandlabel für die aktuelle Lieferadresse. Bitte intern prüfen.",
    );
  return {
    generationId: String(g.id),
    trackingNumber: String(g.tracking_number),
    pdf: String(g.pdf),
  };
}

export async function markPackShipped(
  db: PoolClient,
  id: string,
  operator: number,
  tracking: string,
) {
  const settings = await packShippingConfig(db);
  const tx = drizzle(db);
  const actor = "Versand/" + operator;
  const [order] = await tx.select().from(orders).where(eq(orders.orderId, id));
  if (!order.packedAt)
    await transitionOrderStatusInTransaction(tx, {
      orderId: id,
      status: "gepackt",
      actor,
    });
  await transitionOrderStatusInTransaction(tx, {
    orderId: id,
    status: "versendet",
    trackingCarrier: "DHL",
    trackingNumber: tracking,
    actor,
  });
  if (settings.sendShippingEmail && order.email)
    await queueOrderTask(tx, id, "pack_shipping_email");
  return async () => {
    const appDb = await getDb();
    if (!appDb) return;
    if (!order.packedAt)
      await runOrderStatusFinancialTask(appDb, id, "gepackt");
    await runOrderStatusFinancialTask(appDb, id, "versendet");
    if (settings.sendShippingEmail && order.email)
      await runOrderTask(
        appDb,
        id,
        "pack_shipping_email",
        async () => {
          const result = await sendShippingNotificationEmail({
            orderId: id,
            communicationLanguage: normalizeCommunicationLanguage(
              order.communicationLanguage,
            ),
            orderDiscountSnapshot: snapshotFromPersistedOrder(order),
            customerEmail: order.email,
            customerName: order.firstName,
            trackingNumber: tracking,
            trackingCarrier: "DHL",
          });
          if (!result.sent) throw Error("Shipping notification not confirmed");
          return true;
        },
        true,
      );
  };
}
