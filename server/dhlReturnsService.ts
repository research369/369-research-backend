import { createHash } from "node:crypto";
import { z } from "zod";
import { ENV } from "./env.js";

export class DhlReturnsError extends Error {
  constructor(public status: number, public code: string, message: string, public upstreamStatus: number | null = null) { super(message); }
}
const countries: Record<string, string> = {
  DE: "DEU", AT: "AUT", BE: "BEL", BG: "BGR", HR: "HRV", CY: "CYP", CZ: "CZE",
  DK: "DNK", EE: "EST", FI: "FIN", FR: "FRA", GR: "GRC", HU: "HUN", IE: "IRL",
  IT: "ITA", LV: "LVA", LT: "LTU", LU: "LUX", MT: "MLT", NL: "NLD", PL: "POL",
  PT: "PRT", RO: "ROU", SK: "SVK", SI: "SVN", ES: "ESP", SE: "SWE", NO: "NOR",
  CH: "CHE", GB: "GBR",
};
export function returnsCountry(raw: string): string {
  const code = raw.trim().toUpperCase();
  return countries[code] ?? code;
}
const supported = new Set(Object.values(countries));
const customsCountries = new Set(["NOR", "CHE", "GBR"]);
const text = (max: number) => z.string().trim().max(max).regex(/^[^\x00-\x1f\x7f]*$/);
export const returnSenderSchema = z.object({
  name1: text(50).min(1), name2: text(50).optional(), addressStreet: text(50).min(1),
  addressHouse: text(10).min(1), postalCode: text(10).min(3).regex(/^[0-9A-Za-z]+([ -]?[0-9A-Za-z]+)*$/), city: text(40).min(1),
  country: text(3).min(2).transform(returnsCountry).refine(v => supported.has(v)),
  email: z.union([z.literal(""), text(70).email()]).optional(), phone: text(20).optional(),
}).strict();
export type ReturnSender = z.infer<typeof returnSenderSchema>;
const draftSchema = z.object({
  requestId: z.string().uuid().transform(v => v.toLowerCase()), customerId: z.number().int().positive().max(2147483647),
  orderId: text(32).min(1).nullable().optional().transform(v => v ?? null),
  receiverId: text(50).min(1), sender: returnSenderSchema,
  note: z.string().trim().max(2000).optional().transform(v => v ?? ""),
}).strict();
export type ReturnDraft = z.infer<typeof draftSchema>;
const labelSchema = z.object({ requestId: z.string().uuid().transform(v => v.toLowerCase()) }).strict();
export interface ReturnRecord {
  id: string; customerId: number; customerName: string; orderId: string | null; receiverId: string;
  sender: ReturnSender; note: string; status: "draft" | "creating" | "created" | "rejected" | "unknown";
  trackingNumber: string | null; retoureId: string | null; hasPdf: boolean; hasQr: boolean;
  error: string | null; createdAt: string; updatedAt: string;
}
export interface ReturnLocation { receiverId: string; senderCountry: string; name: string; billingNumber: string; }
export interface ReturnOperation {
  requestId: string; returnId: string; payloadHash: string; requestPayload: Record<string, unknown>;
  receiverSnapshot: ReturnLocation; state: "pending" | "succeeded" | "rejected" | "unknown";
  result: ReturnResult | null; actor: string;
}
export interface ReturnResult { httpStatus: number; body: { success: boolean; return?: ReturnRecord; error?: string; code?: string }; }
export interface ReturnOutcome {
  outcome: "created" | "rejected" | "unknown"; trackingNumber: string | null; retoureId: string | null;
  internationalShipmentNo: string | null; pdf: Buffer | null; qr: Buffer | null; error: string | null;
}
export interface ReturnSession {
  record: ReturnRecord; operations: ReturnOperation[];
  saveRecord(record: ReturnRecord, outcome?: ReturnOutcome): Promise<void>;
  saveOperation(operation: ReturnOperation): Promise<void>;
}
export interface ReturnsStore {
  draft(input: ReturnDraft, hash: string, actor: string): Promise<ReturnRecord>;
  list(): Promise<ReturnRecord[]>;
  byRequest(requestId: string): Promise<ReturnRecord | null>;
  withReturn<T>(id: string, work: (session: ReturnSession) => Promise<T>): Promise<T>;
  document(id: string, type: "pdf" | "qr"): Promise<Buffer>;
}
export function returnsPayloadHash(value: unknown): string {
  function canonical(v: any): any {
    if (Array.isArray(v)) return v.map(canonical);
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])]));
    return v;
  }
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}
function invalidInput(): never { throw new DhlReturnsError(400, "INVALID_INPUT", "Retourendaten unvollständig oder ungültig. Hausadresse und Request-UUID prüfen."); }
export function validateReturnId(id: string): string { const parsed = z.string().uuid().safeParse(id); if (!parsed.success) invalidInput(); return parsed.data.toLowerCase(); }
export function buildReturnRequest(record: ReturnRecord): Record<string, unknown> {
  const sender = returnSenderSchema.safeParse(record.sender);
  if (!sender.success) invalidInput();
  if (customsCountries.has(sender.data.country)) throw new DhlReturnsError(422, "CUSTOMS_REQUIRED", "Dieses Absenderland benötigt bestätigte Zolldaten. Die einfache Retoure erfasst keine Zolldaten; es wurde kein DHL-Label bestellt.");
  if (/^(packstation|postfiliale|postfach)\b/i.test(sender.data.addressStreet)) throw new DhlReturnsError(422, "HOME_ADDRESS_REQUIRED", "Bitte eine vollständige Haus-Absenderadresse bestätigen, keine Packstation, Postfiliale oder Postfach.");
  // DHL derives shipper country from the selected contractual receiver, not shipper.country.
  // Preserve email internally, but never ask DHL to email a customer automatically.
  const { country: _country, email: _email, ...fields } = sender.data;
  const shipper = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== ""));
  return { receiverId: record.receiverId, shipper };
}
interface ReturnApi { locations(): Promise<ReturnLocation[]>; create(payload: Record<string, unknown>, country: string): Promise<ReturnOutcome>; }
function unknownResult(record: ReturnRecord): ReturnResult {
  return { httpStatus: 409, body: { success: false, code: "OUTCOME_UNKNOWN", error: "DHL-Ergebnis nicht sicher bestätigt. Nicht erneut bestellen; Retoure im DHL-Geschäftskundenportal prüfen.", return: record } };
}
export class DhlReturnsService {
  constructor(private store: ReturnsStore, private api: ReturnApi = new DhlReturnsApi()) {}
  async locations() { return this.api.locations(); }
  async draft(raw: unknown, actor: string) {
    const parsed = draftSchema.safeParse(raw); if (!parsed.success) invalidInput();
    const { requestId: _id, ...payload } = parsed.data;
    return this.store.draft(parsed.data, returnsPayloadHash(payload), actor);
  }
  async list() { return this.store.list(); }
  async byRequest(requestId: string) { return this.store.byRequest(validateReturnId(requestId)); }
  async get(id: string) { return this.store.withReturn(validateReturnId(id), async s => s.record); }
  async document(id: string, type: "pdf" | "qr") { return this.store.document(validateReturnId(id), type); }
  async label(id: string, raw: unknown, actor: string): Promise<ReturnResult> {
    id = validateReturnId(id);
    const parsed = labelSchema.safeParse(raw); if (!parsed.success) invalidInput();
    const key = parsed.data.requestId;
    const reservation = await this.store.withReturn(id, async s => {
      const payload = buildReturnRequest(s.record);
      const hash = returnsPayloadHash({ returnId: id, senderCountry: s.record.sender.country, payload });
      const prior = s.operations.find(o => o.requestId === key);
      if (prior) {
        if (prior.payloadHash !== hash) throw new DhlReturnsError(409, "IDEMPOTENCY_CONFLICT", "Request-UUID gehört zu anderen Retourendaten.");
        return { result: prior.result ?? unknownResult(s.record) };
      }
      const blocking = s.operations.find(o => ["pending", "unknown", "succeeded"].includes(o.state));
      if (blocking || ["creating", "unknown", "created"].includes(s.record.status)) {
        if (s.record.status === "created") return { result: { httpStatus: 200, body: { success: true, return: s.record } } as ReturnResult };
        return { result: unknownResult(s.record) };
      }
      // Read live before reserving. No regular shipping billing number can enter this path.
      const locations = await this.api.locations();
      const receiver = locations.find(l => l.receiverId === s.record.receiverId && l.senderCountry === s.record.sender.country && /^\d{12}[A-Za-z0-9_]{2}$/.test(l.billingNumber));
      if (!receiver) throw new DhlReturnsError(422, "RECEIVER_NOT_USABLE", "Retourenempfänger nicht abrechenbar oder nicht für dieses Absenderland freigeschaltet. Empfänger neu laden.");
      const op: ReturnOperation = { requestId: key, returnId: id, payloadHash: hash, requestPayload: payload, receiverSnapshot: receiver, state: "pending", result: null, actor };
      s.record.status = "creating"; s.record.error = null; s.record.updatedAt = new Date().toISOString();
      await s.saveRecord(s.record); await s.saveOperation(op);
      return { operation: op, country: s.record.sender.country };
    });
    if ("result" in reservation) return reservation.result!;
    // Reservation is COMMITTED before POST. A lost response, process crash or DB failure
    // leaves a durable pending/unknown guard. It is never timed out or blindly retried.
    let outcome: ReturnOutcome;
    try { outcome = await this.api.create(reservation.operation.requestPayload, reservation.country); }
    catch { outcome = { outcome: "unknown", trackingNumber: null, retoureId: null, internationalShipmentNo: null, pdf: null, qr: null, error: "DHL-Ergebnis unbekannt; kein zweites Label bestellen." }; }
    try {
      return await this.store.withReturn(id, async s => {
        const op = s.operations.find(o => o.requestId === key);
        if (!op || op.state !== "pending") throw new Error("Retourenreservierung nicht verfügbar");
        Object.assign(s.record, { status: outcome.outcome, trackingNumber: outcome.trackingNumber, retoureId: outcome.retoureId, hasPdf: Boolean(outcome.pdf), hasQr: Boolean(outcome.qr), error: outcome.error, updatedAt: new Date().toISOString() });
        await s.saveRecord(s.record, outcome);
        const result: ReturnResult = outcome.outcome === "created" ? { httpStatus: 200, body: { success: true, return: s.record } }
          : outcome.outcome === "rejected" ? { httpStatus: 422, body: { success: false, code: "DHL_REJECTED", error: outcome.error ?? "DHL hat die Retoure abgelehnt.", return: s.record } } : unknownResult(s.record);
        op.state = outcome.outcome === "created" ? "succeeded" : outcome.outcome; op.result = result;
        await s.saveOperation(op); return result;
      });
    } catch { throw new DhlReturnsError(503, "OUTCOME_UNKNOWN", "DHL-Ergebnis konnte nicht sicher gespeichert werden. Keine erneute Bestellung auslösen; Retoure im DHL-Portal prüfen."); }
  }
}

/** Never echo upstream text, exceptions, authorization or credential-bearing response data. */
export class DhlReturnsApi implements ReturnApi {
  constructor(private config = { apiKey: ENV.dhlReturnsApiKey || ENV.dhlApiKey, username: ENV.dhlBusinessUsername, password: ENV.dhlBusinessPassword, sandbox: ENV.dhlSandbox }, private fetcher: typeof fetch = fetch) {}
  private headers() {
    if (!this.config.apiKey || !this.config.username || !this.config.password) throw new DhlReturnsError(503, "DHL_NOT_CONFIGURED", "DHL-Retourenzugang ist nicht konfiguriert.");
    return { "dhl-api-key": this.config.apiKey, Authorization: `Basic ${Buffer.from(`${this.config.username}:${this.config.password}`).toString("base64")}`, Accept: "application/json", "Content-Type": "application/json" };
  }
  private base() { return `https://${this.config.sandbox ? "api-sandbox" : "api-eu"}.dhl.com/parcel/de/shipping/returns/v1`; }
  async locations(): Promise<ReturnLocation[]> {
    const headers = this.headers();
    try {
      const response = await this.fetcher(`${this.base()}/locations`, { headers, signal: AbortSignal.timeout(15000), redirect: "error" });
      if (!response.ok) {
        if (response.status === 401) throw new DhlReturnsError(503, "DHL_RETURNS_AUTH_FAILED", "DHL lehnt die Retourenanmeldung ab (HTTP 401). API-Key und Geschäftskunden-Zugang für die Retouren-API prüfen.", 401);
        if (response.status === 403) throw new DhlReturnsError(503, "DHL_RETURNS_ACCESS_DENIED", "DHL verweigert den Retourenzugriff (HTTP 403). Retouren-API-Freigabe der App, GKP-Berechtigung „Retoure“ und Retourenvertrag prüfen.", 403);
        if (response.status === 404) throw new DhlReturnsError(503, "DHL_RETURNS_ENDPOINT_NOT_FOUND", "DHL-Retourenendpunkt meldet HTTP 404. Endpunkt und Umgebung prüfen.", 404);
        if (response.status === 429) throw new DhlReturnsError(503, "DHL_RETURNS_RATE_LIMITED", "DHL begrenzt die Empfängerabfrage (HTTP 429). Bitte später erneut laden.", 429);
        if (response.status >= 500) throw new DhlReturnsError(503, "DHL_RETURNS_UPSTREAM_UNAVAILABLE", `DHL-Empfängerabfrage meldet einen Dienstfehler (HTTP ${response.status}). Bitte später erneut laden.`, response.status);
        throw new DhlReturnsError(503, "DHL_LOCATIONS_UNAVAILABLE", `DHL-Retourenempfänger konnten nicht geladen werden (HTTP ${response.status}). Retourenzugang prüfen.`, response.status);
      }
      return parseReturnLocations(await response.json());
    } catch (error) {
      if (error instanceof DhlReturnsError) throw error;
      throw new DhlReturnsError(503, "DHL_LOCATIONS_UNAVAILABLE", "DHL-Retourenempfänger vorübergehend nicht verfügbar.");
    }
  }
  /** Read-only operator diagnosis: no labels, DB/DDL, credentials or receiver addresses. */
  async checkAccess() {
    try {
      const locations = await this.locations();
      return { success: true, upstreamStatus: 200, code: "DHL_RETURNS_ACCESS_OK", sandbox: this.config.sandbox,
        receiverCount: locations.length, senderCountries: [...new Set(locations.map(location => location.senderCountry))].sort() };
    } catch (error) {
      return { success: false, upstreamStatus: error instanceof DhlReturnsError ? error.upstreamStatus : null,
        code: error instanceof DhlReturnsError ? error.code : "DHL_LOCATIONS_UNAVAILABLE", sandbox: this.config.sandbox,
        error: error instanceof DhlReturnsError ? error.message : "DHL-Retourenempfänger vorübergehend nicht verfügbar." };
    }
  }
  async create(payload: Record<string, unknown>, country: string): Promise<ReturnOutcome> {
    const headers = this.headers();
    try {
      const type = country === "DEU" ? "BOTH" : "SHIPMENT_LABEL";
      const response = await this.fetcher(`${this.base()}/orders?labelType=${type}`, { method: "POST", headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(30000), redirect: "error" });
      let body: unknown;
      try { body = await response.json(); } catch { body = null; }
      return parseReturnOutcome(response.status, body, country);
    } catch { return parseReturnOutcome(0, null, country); }
  }
}
export function parseReturnLocations(raw: unknown): ReturnLocation[] {
  // Official /locations response parser; malformed data fails closed.
  if (!Array.isArray(raw)) throw new DhlReturnsError(503, "DHL_LOCATIONS_INVALID", "DHL-Retourenempfängerantwort ist ungültig.");
  return raw.flatMap((r: any) => {
    // Original OAS 1.1.0: Receiver.shipperCountry, never receiverAddress.country.
    const country = typeof r?.shipperCountry === "string" ? returnsCountry(r.shipperCountry) : "";
    if (typeof r?.receiverId !== "string" || !r.receiverId.trim() || r.receiverId.length > 50 || !supported.has(country) || typeof r?.billingNumber !== "string" || !/^\d{12}[A-Za-z0-9_]{2}$/.test(r.billingNumber)) return [];
    const name = typeof r?.receiverAddress?.name1 === "string" && r.receiverAddress.name1.trim() ? r.receiverAddress.name1 : typeof r?.companyName === "string" && r.companyName.trim() ? r.companyName : r.receiverId;
    return [{ receiverId: r.receiverId, senderCountry: country, billingNumber: r.billingNumber, name }];
  });
}
function documentBytes(raw: unknown, type: "pdf" | "qr"): Buffer | null {
  if (typeof raw !== "string" || !raw.length || raw.length > 16 * 1024 * 1024 || raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return null;
  const bytes = Buffer.from(raw, "base64");
  if (bytes.toString("base64") !== raw) return null;
  if (type === "pdf") return bytes.subarray(0, 5).equals(Buffer.from("%PDF-")) && bytes.subarray(-1024).includes(Buffer.from("%%EOF")) ? bytes : null;
  return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && bytes.includes(Buffer.from("IEND")) ? bytes : null;
}
export function parseReturnOutcome(httpStatus: number, raw: unknown, country: string): ReturnOutcome {
  const r = raw as any;
  const string = (v: unknown): string | null => typeof v === "string" && /^[A-Za-z0-9-]{1,100}$/.test(v) ? v : null;
  const trackingNumber = string(r?.shipmentNo);
  const internationalShipmentNo = string(r?.internationalShipmentNo);
  // Official RET identifier is RET + shipmentNo, never a fabricated QR/document.
  const retoureId = trackingNumber && country === "DEU" ? `RET${trackingNumber}` : null;
  const pdf = documentBytes(r?.label?.b64, "pdf");
  const qr = country === "DEU" ? documentBytes(r?.qrLabel?.b64, "qr") : null;
  const evidence = Boolean(r?.shipmentNo || r?.internationalShipmentNo || r?.label?.b64 || r?.qrLabel?.b64);
  const complete = httpStatus >= 200 && httpStatus < 300 && r?.sstatus?.status === 201 && Boolean(trackingNumber && pdf && (country !== "DEU" || qr));
  // Only a documented, structured client rejection without booking evidence is safe.
  const rejected = [400, 401, 403, 422, 429].includes(httpStatus) && r?.status === httpStatus && typeof r?.title === "string" && !evidence;
  return { outcome: complete ? "created" : rejected ? "rejected" : "unknown", trackingNumber, retoureId, internationalShipmentNo, pdf, qr,
    error: complete ? null : rejected ? "DHL hat die Retoure abgelehnt. Adresse und Retourenvertragszugang prüfen." : "DHL-Ergebnis unvollständig oder unbekannt. Keine erneute Labelbestellung; im DHL-Portal prüfen." };
}
