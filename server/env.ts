import "dotenv/config";

export const ENV = {
  databaseUrl: process.env.DATABASE_URL || "",
  jwtSecret: process.env.JWT_SECRET || "dev-secret-change-me",
  port: parseInt(process.env.PORT || "4000", 10),

  // CORS - Frontend URL(s)
  frontendUrl: process.env.FRONTEND_URL || "https://www.369research.eu",

  // Bunq
  bunqApiKey: process.env.BUNQ_API_KEY || "",

  // Resend (E-Mail)
  resendApiKey: process.env.RESEND_API_KEY || "",
  // Signatur-Secret für eingehende Resend-Statuswebhooks (nie im Frontend verwenden)
  resendWebhookSecret: process.env.RESEND_WEBHOOK_SECRET || "",
  // Zentraler Empfänger für operative Fehleralarme. Die bestehende Adresse ist
  // nur der migrationssichere Fallback, bis die Variable in Railway gesetzt ist.
  operatorAlertEmail: process.env.OPERATOR_ALERT_EMAIL || "369rebackup@gmail.com",

  // Forge LLM API (for KI-Bestellerfassung)
  forgeApiKey: process.env.FORGE_API_KEY || "",
  forgeApiUrl: process.env.FORGE_API_URL || "https://forge.manus.ai",

  // Admin credentials (set via env vars)
  adminUsername: process.env.ADMIN_USERNAME || "admin",
  adminPassword: process.env.ADMIN_PASSWORD || "",

  // Internal API key for WaWi frontend calls (no user login required)
  wawiInternalKey: process.env.WAWI_INTERNAL_KEY || "",

  // DHL Geschäftskunden API
  dhlApiKey:           process.env.DHL_API_KEY || "",
  // Optionaler Key einer für DHL Retoure freigeschalteten App
  dhlReturnsApiKey:    process.env.DHL_RETURNS_API_KEY || "",
  // DHL Shipment Tracking API (separater Key für Sendungsverfolgung)
  // Key aus DHL Developer Portal – App: STATUS TRACKING
  dhlTrackingApiKey:   process.env.DHL_TRACKING_API_KEY || "p9PmYhTufwlGbgW9EYueyFQSEuQu2EUc",
  dhlBusinessUsername: process.env.DHL_BUSINESS_USERNAME || "",
  dhlBusinessPassword: process.env.DHL_BUSINESS_PASSWORD || "",
  dhlEkp:              process.env.DHL_EKP || "",
  // DE national (V01PAK)
  dhlBillingNumber:    process.env.DHL_BILLING_NUMBER || "",
  dhlProductCodeDe:    process.env.DHL_PRODUCT_CODE_DE || "V01PAK",
  // EU International (V53WPAK) – Phase 2
  dhlBillingNumberEu:  process.env.DHL_BILLING_NUMBER_EU || "",
  // Legacy-Override für Schweiz. Standard ist DHL Paket International (V53WPAK).
  dhlBillingNumberCh:  process.env.DHL_BILLING_NUMBER_CH || "",
  // DE Kleinpaket (V62KP) – eigene Abrechnungsnummer 63979135286201
  dhlBillingNumberKleinpaket: process.env.DHL_BILLING_NUMBER_KLEINPAKET || "",
  // true = Sandbox (Default), false = Production (nur nach expliziter Freigabe)
  dhlSandbox:          process.env.DHL_SANDBOX !== "false",

  // Sender address for labels (Core Versand & Logistik)
  senderName: process.env.SENDER_NAME || "Core Versand & Logistik",
  senderStreet: process.env.SENDER_STREET || "",
  senderHouseNumber: process.env.SENDER_HOUSE_NUMBER || "",
  senderCity: process.env.SENDER_CITY || "",
  senderZip: process.env.SENDER_ZIP || "",
  senderCountry: process.env.SENDER_COUNTRY || "DE",
};
