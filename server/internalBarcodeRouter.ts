import { z } from "zod";
import { router, adminProcedure } from "./trpc.js";
import { getPool } from "./db.js";
import { renderInternalBarcodeLabelSvg } from "./internalBarcodeLabel.js";
import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import type { PoolClient } from "pg";

const BARCODE_FAMILY_NUMBERS: Array<{ match: RegExp; number: string }> = [
  { match: /(?:^|[^a-z])reta(?:trutide)?(?:$|[^a-z])/i, number: "23" },
  { match: /ghk\s*[- ]?\s*cu/i, number: "36" },
];

function getFamilyNumber(currentSku: string): string | undefined {
  // Use only the previous SKU as an identity clue. Product names can mention
  // ingredients that do not define the code family (for example a blend/serum).
  return BARCODE_FAMILY_NUMBERS.find(({ match }) => match.test(currentSku))?.number;
}

function getStrength(name: string, sku: string): string {
  const explicit = `${name} ${sku}`.match(/(\d+(?:\.\d+)?)\s*(?:mg|mcg|iu|ml)\b/i);
  if (explicit) return explicit[1];
  const encoded = sku.match(/^\d{2}[A-Z]{2}(\d+(?:\.\d+)?)[A-Z]{2}$/);
  if (encoded) return encoded[1];
  throw new Error("Dosierung/Stärke fehlt oder ist nicht eindeutig; Barcode wurde nicht angelegt");
}

const SKU_BARCODE_PATTERN = /^(\d{2})[A-Z]{2}(\d+(?:\.\d+)?)[A-Z]{2}$/;

function assertSkuBarcodeMatchesArticle(code: string, name: string, currentSku: string): void {
  const parsed = code.match(SKU_BARCODE_PATTERN);
  if (!parsed) throw new Error("Code muss dem Format Familienzahl + 2 Buchstaben + Stärke + 2 Buchstaben entsprechen");
  const strength = getStrength(name, currentSku);
  const family = getFamilyNumber(currentSku);
  if ((family && parsed[1] !== family) || Number(parsed[2]) !== Number(strength)) {
    throw new Error("Code-Familie oder Stärke passt nicht zum Artikel");
  }
}

/** Private V2/V4.1 mapping stays outside this public repository. The digest pins
 * all 99 exact IDs, old SKUs, families, letters and target strengths, not names.
 * This is a prepared contract, NOT an executed or tested production migration.
 */
const BULK_APPROVAL = "42c9e22050a74a083aa0b71a87f4fd5fc5dceb650a6dc0baf2724e45f8d0abc9";
const OPS_GUARD_BODY = "19bb80cf14670b31a5fde7c473791ae4cf65268e9ec3875a881996a3274a06ad";
const bulkRowSchema = z.object({
  articleId: z.number().int().positive(),
  expectedSku: z.string().min(1).max(50),
  nextSku: z.string().regex(/^\d{2}[A-Z]{2}\d+(?:\.\d+)?[A-Z]{2}$/).max(40),
}).strict();
const bulkMappingSchema = z.object({ mapping99: z.array(bulkRowSchema).length(99) }).strict();
type BulkMapping = z.infer<typeof bulkRowSchema>;
type BulkRaw = Record<string, any>;
// rowText is a PostgreSQL-generated {row,sql_nulls,json_text} envelope, never parsed in JS.
// The other fields are deliberately small identity projections, NOT raw rows.
type BulkRow = BulkRaw & { rowText: string };
type BulkDelta = { id: string; before: BulkRow; after: BulkRow };
const BULK_RECEIPT_FORMAT = "pg-row-text-null-flags-v2";
type BulkReferences = {
  variants: Array<{ ownerId: string; slot: string; articleId: string; beforeSku: string; afterSku: string; self: boolean }>;
  compositions: Array<{ ownerId: string; oldKey: string; nextKey: string; articleId: string }>;
  bundles: Array<{ id: string; beforeSku: string; afterSku: string; change: boolean }>;
  idBundles: Array<{ id: string; articleId: string }>;
  registry: Array<{ articleId: string; id: string | null; beforeCode: string | null; afterCode: string }>;
};
type BulkCounts = {
  oldArticles: number; targetArticles: number; boundVariants: number;
  oldBoundVariants: number; targetBoundVariants: number; self187: number;
  compositionKeys: number; oldBundles: number; targetBundles: number;
};
type BulkSnapshot = {
  articles: BulkRow[]; registry: BulkRow[]; bundles: BulkRow[];
  idBundles: BulkRow[]; schemaHash: string;
  operations: BulkRaw[][]; purchases: BulkRaw[]; nullOrderItems: BulkRaw[];
};
type BulkPlan = {
  format: typeof BULK_RECEIPT_FORMAT;
  references: BulkReferences; referenceHash: string;
  approval: string; snapshotHash: string; schemaHash: string; nullOrderItemsHash: string;
  counts: BulkCounts; articles: BulkDelta[]; bundles: BulkDelta[];
  registry: BulkDelta[]; insertArticleIds: number[]; mapping: BulkMapping[];
  articleSnapshot: BulkRow[]; registrySnapshot: BulkRow[]; bundleSnapshot: BulkRow[];
  idBundleSnapshot: BulkRow[];
};
function bulkFail(gate: string, ids: Array<number | string> = []): never {
  throw new TRPCError({ code: "CONFLICT", message: `SKU_BULK_GATE:${gate}${ids.length ? `:${ids.join(",")}` : ""}` });
}
const bulkNorm = (s: string) => s.trim().toLowerCase();
function bulkCanonical(value: unknown): string {
  if (value instanceof Date || typeof value === "bigint") bulkFail("NON_TEXT_DATABASE_VALUE");
  if (Array.isArray(value)) return `[${value.map(bulkCanonical).join(",")}]`;
  if (value && typeof value === "object") {
    const v = value as BulkRaw;
    return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${bulkCanonical(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
const bulkHash = (v: unknown) => createHash("sha256").update(bulkCanonical(v)).digest("hex");
const bulkSame = (a: unknown, b: unknown) => bulkCanonical(a) === bulkCanonical(b);
const bulkObject = (v: unknown): v is BulkRaw => !!v && typeof v === "object" && !Array.isArray(v);
function bulkReferenceSet(references: BulkReferences): BulkReferences {
  const sorted = <T>(rows: T[]) => [...rows].sort((a, b) => {
    const x = bulkCanonical(a), y = bulkCanonical(b); return x < y ? -1 : x > y ? 1 : 0;
  });
  return { variants: sorted(references.variants), compositions: sorted(references.compositions),
    bundles: sorted(references.bundles), idBundles: sorted(references.idBundles), registry: sorted(references.registry) };
}
function bulkOwnerIds(plan: BulkPlan): number[] {
  return [...new Set([...plan.references.variants, ...plan.references.compositions].map(r => {
    const id = bulkId(r.ownerId); if (id == null) bulkFail("REFERENCE_OWNER_ID_INVALID"); return id;
  }))];
}
function bulkArticleLockIds(plan: BulkPlan): string[] {
  return [...new Set([...plan.mapping.map(m => String(m.articleId)), ...plan.articles.map(d => d.id),
    ...plan.references.variants.map(r => r.ownerId), ...plan.references.compositions.map(r => r.ownerId)])]
    .sort((a, b) => Number(a) - Number(b)); // Physical article PKs are verified int4, not bigint.
}
async function bulkRowText(client: PoolClient, table: string, alias: string): Promise<string> {
  // JSON SQL-NULL and JSON literal null collapse in to_jsonb(row). Capture the
  // physical column nullness BEFORE conversion, including unknown JSON columns.
  const columns = (await client.query(`SELECT a.attname,
      (a.atttypid='json'::regtype OR t.typbasetype='json'::regtype) AS lexical_json FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid=a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_catalog.pg_type t ON t.oid=a.atttypid
    WHERE n.nspname='public' AND c.relname=$1 AND a.attnum>0 AND NOT a.attisdropped
      AND (a.atttypid IN ('json'::regtype,'jsonb'::regtype)
        OR t.typbasetype IN ('json'::regtype,'jsonb'::regtype)) ORDER BY a.attnum`, [table])).rows;
  const flags = columns.flatMap(r => {
    const name = String(r.attname);
    return [`'${name.replace(/'/g, "''")}'`, `${alias}."${name.replace(/"/g, '""')}" IS NULL`];
  }).join(",");
  const lexical = columns.filter(r => r.lexical_json).flatMap(r => {
    const name = String(r.attname);
    return [`'${name.replace(/'/g, "''")}'`, `${alias}."${name.replace(/"/g, '""')}"::text`];
  }).join(",");
  return `jsonb_build_object('row',to_jsonb(${alias}),'sql_nulls',jsonb_build_object(${flags}),
    'json_text',jsonb_build_object(${lexical}))::text`;
}
function approvedMapping(rows: BulkMapping[]): BulkMapping[] {
  const mapping = [...rows].sort((a, b) => a.articleId - b.articleId)
    .map(r => ({ articleId: r.articleId, expectedSku: r.expectedSku, nextSku: r.nextSku }));
  // This digest uses fixed insertion order, identical to the approved CSV projection.
  if (mapping.length !== 99 || new Set(mapping.map(r => r.articleId)).size !== 99
    || createHash("sha256").update(JSON.stringify(mapping)).digest("hex") !== BULK_APPROVAL)
    bulkFail("EXACT_V41_MAPPING_REQUIRED");
  if (new Set(mapping.map(r => bulkNorm(r.nextSku))).size !== 99
    || new Set(mapping.map(r => bulkNorm(r.expectedSku))).size !== 99) bulkFail("CODE_NOT_UNIQUE");
  return mapping;
}
function bulkId(value: unknown): number | null {
  if ((typeof value !== "number" && typeof value !== "string") || !/^\d+$/.test(String(value))) return null;
  const n = Number(value); return Number.isSafeInteger(n) && n > 0 ? n : null;
}
function touchesBulk(value: unknown, ids: Set<number>, codes: Set<string>, families: Set<string>): boolean {
  if (Array.isArray(value)) return value.some(v => touchesBulk(v, ids, codes, families));
  if (!bulkObject(value)) return false;
  return Object.entries(value).some(([k, v]) =>
    (/^(articleId|inventoryArticleId|article_id|target_id|masterArticleId|master_article_id)$/.test(k) && ids.has(bulkId(v) ?? -1))
    || (typeof v === "string" && /sku|shopProductId|shop_product_id/i.test(k) && (codes.has(bulkNorm(v)) || families.has(v)))
    || touchesBulk(v, ids, codes, families));
}
async function bulkSchema(client: PoolClient): Promise<{ hash: string }> {
  const columns = (await client.query(`SELECT table_name,column_name,data_type,udt_name,
    datetime_precision::text,character_maximum_length::text,column_default,is_nullable
    FROM information_schema.columns
    WHERE table_schema='public' ORDER BY table_name, ordinal_position`)).rows;
  const tables = [...new Set<string>(columns.map(r => r.table_name))].sort();
  for (const t of ["articles", "internal_article_barcodes", "bundle_items", "article_bundle_items", "product_audit_log",
    "ops_console_previews", "ops_console_drafts", "ops_console_receipts", "ops_console_fences", "orders", "order_items",
    "purchase_orders", "purchase_order_items", "stock_history", "batches", "order_item_batches", "invoices"])
    if (!tables.includes(t)) bulkFail(`SCHEMA_TABLE_MISSING:${t}`);
  for (const c of ["description", "variants"])
    if (!columns.some(r => r.table_name === "articles" && r.column_name === c && r.data_type === "jsonb")) bulkFail(`JSONB_REQUIRED:${c}`);
  // Validate physical types on the connected schema, not on JS parser settings.
  for (const [table, column, type] of [
    ["articles", "id", "int4"], ["articles", "ops_version", "int8"],
    ["internal_article_barcodes", "id", "int8"], ["internal_article_barcodes", "article_id", "int4"],
    ["bundle_items", "id", "int4"], ["article_bundle_items", "id", "int4"],
    ["product_audit_log", "id", "int4"], ["product_audit_log", "rollback_data", "jsonb"],
  ]) if (!columns.some(r => r.table_name === table && r.column_name === column && r.udt_name === type))
    bulkFail(`PHYSICAL_TYPE_REQUIRES_REVIEW:${table}.${column}`);
  for (const c of columns.filter(r => ["articles", "internal_article_barcodes", "bundle_items", "product_audit_log"].includes(r.table_name)
    && ["timestamp", "timestamptz"].includes(r.udt_name)))
    if (c.datetime_precision !== "6") bulkFail(`TIMESTAMP_PRECISION_REQUIRES_REVIEW:${c.table_name}.${c.column_name}`);
  const triggers = (await client.query(`SELECT c.relname AS table_name,t.tgname,t.tgenabled,
    pg_get_triggerdef(t.oid) AS definition,p.prosrc AS body FROM pg_trigger t
    JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_proc p ON p.oid=t.tgfoid WHERE n.nspname='public' AND NOT t.tgisinternal
    AND c.relname IN ('articles','internal_article_barcodes','bundle_items','product_audit_log') ORDER BY c.relname,t.tgname`)).rows;
  for (const t of triggers) {
    const bodyHash = createHash("sha256").update(t.body.replace(/\s+/g, " ").trim()).digest("hex");
    const expectedEvents = /BEFORE (?:UPDATE OR DELETE|DELETE OR UPDATE) ON/.test(t.definition);
    const rowLevel = /FOR EACH ROW/.test(t.definition);
    const known = t.table_name === "articles" && t.tgname === "ops_console_article_guard"
      && expectedEvents && rowLevel
      && t.tgenabled === "O" && bodyHash === OPS_GUARD_BODY;
    if (!known) bulkFail(`UNREVIEWED_TRIGGER:${t.table_name}:${t.tgname}`,
      [`${t.tgenabled}:${expectedEvents ? 1 : 0}:${rowLevel ? 1 : 0}:${bodyHash}`]);
  }
  if (!triggers.some(t => t.table_name === "articles" && t.tgname === "ops_console_article_guard"))
    bulkFail("REVIEWED_OPS_VERSION_GUARD_REQUIRED");
  const constraints = (await client.query(`SELECT c.relname AS table_name,con.conname,pg_get_constraintdef(con.oid) AS definition
    FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' ORDER BY c.relname,con.conname`)).rows;
  const indexes = (await client.query(`SELECT tablename,indexname,indexdef FROM pg_indexes WHERE schemaname='public'
    AND tablename IN ('articles','internal_article_barcodes','bundle_items') ORDER BY tablename,indexname`)).rows;
  const policies = (await client.query(`SELECT * FROM pg_policies WHERE schemaname='public' ORDER BY tablename,policyname`)).rows;
  const rules = (await client.query(`SELECT c.relname AS table_name,r.rulename,pg_get_ruledef(r.oid) AS definition
    FROM pg_rewrite r JOIN pg_class c ON c.oid=r.ev_class JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND r.rulename <> '_RETURN' ORDER BY c.relname,r.rulename`)).rows;
  if (rules.some(r => ["articles", "internal_article_barcodes", "bundle_items", "product_audit_log"].includes(r.table_name))) bulkFail("WRITE_RULE_REQUIRES_REVIEW");
  if (policies.some(r => ["articles", "internal_article_barcodes", "bundle_items", "product_audit_log"].includes(r.tablename))) bulkFail("WRITE_RLS_REQUIRES_REVIEW");
  // Alias/old-code storage must not be silently invented or overlooked.
  const alias = columns.filter(r => /alias|altcode|old_sku|legacy_sku|previous_sku/i.test(`${r.table_name} ${r.column_name}`));
  if (alias.length) bulkFail(`ALIAS_STORAGE_REQUIRES_REVIEW:${[...new Set(alias.map(r => r.table_name))].join(",")}`);
  return { hash: bulkHash({ columns, triggers, constraints, indexes, policies, rules }) };
}
// Project nested operation identities as STRINGS inside PostgreSQL. Unrelated
// JSON numbers/timestamps never pass through a JS JSON/Date/Number round trip.
function bulkOperationIdentities(source: string): string {
  return `(WITH RECURSIVE walk(k,v) AS (
    SELECT ''::text,${source} UNION ALL
    SELECT child.key,child.value FROM walk w CROSS JOIN LATERAL (
      SELECT key,value FROM jsonb_each(CASE WHEN jsonb_typeof(w.v)='object' THEN w.v ELSE '{}'::jsonb END)
      UNION ALL SELECT ''::text,value FROM jsonb_array_elements(CASE WHEN jsonb_typeof(w.v)='array' THEN w.v ELSE '[]'::jsonb END)
    ) child
  ) SELECT coalesce(jsonb_agg(jsonb_build_object(k,v#>>'{}') ORDER BY k,v::text),'[]'::jsonb) FROM walk
    WHERE k ~ '^(articleId|inventoryArticleId|article_id|target_id|masterArticleId|master_article_id)$'
      OR k ~* 'sku|shopProductId|shop_product_id')`;
}
async function bulkSnapshot(client: PoolClient): Promise<BulkSnapshot> {
  const schema = await bulkSchema(client);
  // Snapshot full raw rows only for the affected identity/reference tables and
  // targeted open operations, purchases and orders. Unrelated archive tables
  // are intentionally not rescanned: the transaction writes only the tables
  // covered by these row-level CAS/readback checks.
  const articles = (await client.query(`SELECT a.id,a.name,a.sku,a.shop_product_id,
    a.stock::text,a.selling_price::text,a.sale_price::text,a.is_active::text,a.shop_visible::text,
    ${await bulkRowText(client, "articles", "a")} AS "rowText",
    CASE WHEN a.variants IS NULL OR a.variants='null'::jsonb THEN NULL WHEN jsonb_typeof(a.variants)='array' THEN
      (SELECT coalesce(jsonb_agg(CASE WHEN jsonb_typeof(v.value)='object' THEN
        jsonb_build_object('sku',v.value->>'sku','label',v.value->>'label','dosage',v.value->>'dosage')
        || CASE WHEN v.value ? 'inventoryArticleId' THEN jsonb_build_object('inventoryArticleId',v.value->>'inventoryArticleId') ELSE '{}'::jsonb END
        ELSE 'null'::jsonb END ORDER BY v.ordinality),'[]'::jsonb)
       FROM jsonb_array_elements(a.variants) WITH ORDINALITY v(value,ordinality))
      ELSE '{}'::jsonb END AS variants,
    CASE WHEN a.description ? 'compositionVariants' THEN jsonb_build_object('compositionVariants',
      CASE WHEN jsonb_typeof(a.description->'compositionVariants')='object' THEN
        (SELECT coalesce(jsonb_object_agg(key,'null'::jsonb),'{}'::jsonb) FROM jsonb_object_keys(a.description->'compositionVariants') AS keys(key))
      ELSE 'null'::jsonb END) ELSE '{}'::jsonb END AS description
    FROM public.articles a ORDER BY a.id`)).rows as BulkRow[];
  const registry = (await client.query(`SELECT b.id::text,b.article_id,b.barcode_value,b.symbology,
    ${await bulkRowText(client, "internal_article_barcodes", "b")} AS "rowText" FROM public.internal_article_barcodes b ORDER BY b.article_id,b.id`)).rows as BulkRow[];
  const bundles = (await client.query(`SELECT b.id::text,b.article_sku,${await bulkRowText(client, "bundle_items", "b")} AS "rowText"
    FROM public.bundle_items b ORDER BY b.id`)).rows as BulkRow[];
  const idBundles = (await client.query(`SELECT b.id::text,b.article_id,${await bulkRowText(client, "article_bundle_items", "b")} AS "rowText"
    FROM public.article_bundle_items b ORDER BY b.id`)).rows as BulkRow[];
  const operations = [
    (await client.query(`SELECT o.id::text,o.expires_at>now() AS unexpired,${bulkOperationIdentities("to_jsonb(o)")} AS identities,
      ${await bulkRowText(client, "ops_console_previews", "o")} AS "rowText" FROM public.ops_console_previews o WHERE o.status='ready_for_confirmation' ORDER BY o.id`)).rows,
    (await client.query(`SELECT o.id::text,${bulkOperationIdentities("to_jsonb(o)")} AS identities,
      ${await bulkRowText(client, "ops_console_drafts", "o")} AS "rowText" FROM public.ops_console_drafts o WHERE o.status <> 'published' ORDER BY o.id`)).rows,
    (await client.query(`SELECT o.id::text,${bulkOperationIdentities("to_jsonb(o)")} AS identities,
      ${await bulkRowText(client, "ops_console_receipts", "o")} AS "rowText" FROM public.ops_console_receipts o WHERE o.state NOT IN ('completed','failed','succeeded') ORDER BY o.id`)).rows,
    (await client.query(`SELECT o.target_id::text,o.receipt_id::text,${await bulkRowText(client, "ops_console_fences", "o")} AS "rowText"
      FROM public.ops_console_fences o ORDER BY o.target_id`)).rows,
  ];
  const purchases = (await client.query(`SELECT i.id::text,i.article_id::text,i.sku,p.status,
    ${await bulkRowText(client, "purchase_order_items", "i")} AS "rowText" FROM public.purchase_order_items i
    JOIN public.purchase_orders p ON p.id=i.purchase_order_id WHERE p.status IN ('bestellt','versendet','teilweise_eingetroffen')
    OR i.received_qty<i.ordered_qty ORDER BY i.id`)).rows;
  const nullOrderItems = (await client.query(`SELECT i.id::text,i.name,i.dosage,o.status,${await bulkRowText(client, "order_items", "i")} AS "rowText" FROM public.order_items i
    JOIN public.orders o ON o.order_id=i.order_id WHERE i.article_id IS NULL AND o.status IN ('offen','bezahlt','gepackt') ORDER BY i.id`)).rows;
  return { articles, registry, bundles, idBundles, operations, purchases, nullOrderItems,
    schemaHash: schema.hash };
}
function assertBulkSelf187(article: BulkRaw | undefined, expectedSku: string, reference?: BulkRaw): void {
  const variant = Array.isArray(article?.variants) ? article.variants[0] : undefined;
  if (!article || article.id !== 187 || article.sku !== expectedSku || !bulkObject(variant)
    || variant.sku !== expectedSku || Object.prototype.hasOwnProperty.call(variant, "inventoryArticleId")
    || variant.dosage !== "50 ml" || variant.label !== "50 ml") bulkFail("187_SELF_STATE_MISMATCH", [187]);
  if (reference) {
    const prior = Array.isArray(reference.variants) ? reference.variants[0] : undefined;
    if (!bulkObject(prior) || !bulkSame(variant, { ...prior, sku: expectedSku })) bulkFail("187_SELF_PROTECTED_FIELDS_DRIFT", [187]);
  }
}
function buildBulkPlan(snapshot: BulkSnapshot, mapping: BulkMapping[], rollback = false, extraOwnerIds: number[] = []): BulkPlan {
  const byId = new Map(mapping.map(m => [m.articleId, m]));
  const old = new Map(mapping.map(m => [m.expectedSku, m]));
  const target = new Map(mapping.map(m => [m.nextSku, m]));
  const normalized = new Map(mapping.flatMap(m => [[bulkNorm(m.expectedSku), m], [bulkNorm(m.nextSku), m]] as Array<[string, BulkMapping]>));
  const rows = new Map(snapshot.articles.map(a => [a.id, a]));
  const registry = new Map<number, BulkRow>();
  const references: BulkReferences = { variants: [], compositions: [], bundles: [], idBundles: [], registry: [] };
  const c: BulkCounts = { oldArticles: 0, targetArticles: 0, boundVariants: 0, oldBoundVariants: 0,
    targetBoundVariants: 0, self187: 0, compositionKeys: 0, oldBundles: 0, targetBundles: 0 };
  for (const b of snapshot.registry) {
    if (registry.has(b.article_id) || !rows.has(b.article_id)) bulkFail("REGISTRY_ORPHAN_OR_DUPLICATE", [b.article_id]);
    registry.set(b.article_id, b);
    const m = normalized.get(bulkNorm(String(b.barcode_value)));
    if (m && m.articleId !== b.article_id) bulkFail("BARCODE_COLLISION", [b.article_id, m.articleId]);
  }
  for (const a of snapshot.articles) {
    const m = normalized.get(bulkNorm(String(a.sku)));
    if (m && m.articleId !== a.id) bulkFail("ARTICLE_CODE_COLLISION", [a.id, m.articleId]);
  }
  for (const m of mapping) {
    const a = rows.get(m.articleId); if (!a) bulkFail("MAPPED_ARTICLE_MISSING", [m.articleId]);
    if (a.sku === m.expectedSku) c.oldArticles++;
    else if (a.sku === m.nextSku) c.targetArticles++;
    else bulkFail("ARTICLE_EXPECTED_SKU_DRIFT", [m.articleId]);
    const b = registry.get(m.articleId);
    if (m.articleId === 109 && (a.sku !== m.nextSku || !b || b.barcode_value !== m.nextSku || b.symbology !== "CODE128")) bulkFail("109_NOT_ALREADY_COMPLETE", [109]);
    if (b && (b.symbology !== "CODE128" || (b.barcode_value !== m.expectedSku && b.barcode_value !== m.nextSku))) bulkFail("REGISTRY_EXPECTED_VALUE_DRIFT", [m.articleId]);
    if (rollback && (!b || b.barcode_value !== m.nextSku || b.symbology !== "CODE128")) bulkFail("ROLLBACK_REGISTRY_POSTSTATE_DRIFT", [m.articleId]);
    references.registry.push({ articleId: String(m.articleId), id: b?.id ?? null, beforeCode: b?.barcode_value ?? null, afterCode: m.nextSku });
  }
  const deltas: BulkDelta[] = [];
  for (const a of snapshot.articles) {
    const after = structuredClone(a); const own = byId.get(a.id);
    if (own && a.id !== 109) after.sku = own.nextSku;
    if (a.variants != null && !Array.isArray(a.variants)) bulkFail("VARIANTS_NOT_ARRAY", [a.id]);
    for (const [index, v] of (after.variants ?? []).entries()) {
      if (!bulkObject(v)) bulkFail(`VARIANT_NOT_OBJECT:${index}`, [a.id]);
      const id = bulkId(v.inventoryArticleId); const m = id ? byId.get(id) : undefined;
      const sku = typeof v.sku === "string" ? old.get(v.sku) ?? target.get(v.sku) : undefined;
      if (!m && !sku) {
        if (typeof v.sku === "string" && normalized.has(bulkNorm(v.sku))) bulkFail(`NORMALIZED_VARIANT_ALIAS:${index}`, [a.id]);
        continue;
      }
      if (!m) {
        // Article 187 has one self-variant with no inventoryArticleId. Accept
        // only an exact old/target parent+variant pair for Apply; Rollback must
        // see the target pair. Never infer an ID for this SKU-only row.
        const self = a.id === 187 && index === 0 && v.inventoryArticleId === undefined && sku?.articleId === 187
          && (rollback ? a.sku === sku.nextSku : (a.sku === sku.expectedSku || a.sku === sku.nextSku))
          && v.sku === a.sku && v.dosage === "50 ml" && v.label === "50 ml"
          && snapshot.articles.filter(r => r.shop_product_id && r.shop_product_id === a.shop_product_id).length === 1;
        if (!self) bulkFail(`SKU_ONLY_OR_FOREIGN_VARIANT:${index}`, [a.id]);
        assertBulkSelf187(a, a.sku);
        references.variants.push({ ownerId: String(a.id), slot: String(index), articleId: "187",
          beforeSku: v.sku, afterSku: sku!.nextSku, self: true });
        c.self187++; v.sku = sku!.nextSku; // Preserve absence of inventoryArticleId; no new ID is inferred.
        continue;
      }
      if (!a.shop_product_id || a.shop_product_id !== rows.get(m.articleId)?.shop_product_id || (sku && sku.articleId !== m.articleId)) bulkFail(`VARIANT_FAMILY_OR_ID_MISMATCH:${index}`, [a.id, m.articleId]);
      c.boundVariants++;
      if (v.sku === m.expectedSku) c.oldBoundVariants++;
      else if (v.sku === m.nextSku) c.targetBoundVariants++;
      else bulkFail(`VARIANT_SKU_DRIFT:${index}`, [a.id, m.articleId]);
      if (m.articleId === 109 && v.sku !== m.nextSku) bulkFail("109_STALE_VARIANT", [a.id]);
      references.variants.push({ ownerId: String(a.id), slot: String(index), articleId: String(m.articleId),
        beforeSku: v.sku, afterSku: m.nextSku, self: false });
      v.sku = m.nextSku;
    }
    if (bulkObject(after.description) && Object.prototype.hasOwnProperty.call(after.description, "compositionVariants")) {
      const compositions = after.description.compositionVariants;
      if (!bulkObject(compositions)) bulkFail("COMPOSITION_NOT_OBJECT", [a.id]);
      const entries: Array<[string, unknown]> = [];
      for (const [key, value] of Object.entries(compositions)) {
        const m = old.get(key); const alias = normalized.get(bulkNorm(key));
        if (alias && !m && !target.has(key)) bulkFail("COMPOSITION_ALIAS", [a.id]);
        const identity = m ?? target.get(key);
        if (identity) {
          if (!a.shop_product_id || a.shop_product_id !== rows.get(identity.articleId)?.shop_product_id)
            bulkFail("COMPOSITION_IDENTITY", [a.id, identity.articleId]);
          references.compositions.push({ ownerId: String(a.id), oldKey: key, nextKey: identity.nextSku, articleId: String(identity.articleId) });
        }
        if (m) {
          if (m.articleId === 109 || !a.shop_product_id || a.shop_product_id !== rows.get(m.articleId)?.shop_product_id) bulkFail("COMPOSITION_IDENTITY", [a.id, m.articleId]);
          if (Object.keys(compositions).some(k => k !== key && bulkNorm(k) === bulkNorm(m.nextSku))) bulkFail("COMPOSITION_TARGET_EXISTS", [a.id]);
          c.compositionKeys++; entries.push([m.nextSku, value]);
        } else entries.push([key, value]);
      }
      after.description.compositionVariants = Object.fromEntries(entries);
    }
    if (a.id === 109 && !bulkSame(a, after)) bulkFail("109_WRITE_FORBIDDEN", [109]);
    if (!bulkSame(a, after)) deltas.push({ id: String(a.id), before: a, after });
  }
  const bundles: BulkDelta[] = [];
  for (const b of snapshot.bundles) {
    const m = old.get(b.article_sku); const t = target.get(b.article_sku);
    if (m || t) references.bundles.push({ id: b.id, beforeSku: b.article_sku, afterSku: (m ?? t)!.nextSku, change: !!m });
    if (m) { c.oldBundles++; bundles.push({ id: b.id, before: b, after: { ...b, article_sku: m.nextSku } }); }
    else if (t) c.targetBundles++;
    else if (normalized.has(bulkNorm(String(b.article_sku)))) bulkFail("BUNDLE_NORMALIZED_ALIAS", [b.id]);
  }
  for (const b of snapshot.idBundles) {
    if (!rows.has(b.article_id)) bulkFail("ID_BUNDLE_ORPHAN", [b.id]);
    if (byId.has(b.article_id)) references.idBundles.push({ id: b.id, articleId: String(b.article_id) });
  }
  const closure = new Set([...byId.keys(), ...deltas.map(d => d.before.id as number), ...extraOwnerIds,
    ...references.variants.map(r => bulkId(r.ownerId)!), ...references.compositions.map(r => bulkId(r.ownerId)!)]);
  const codes = new Set(mapping.flatMap(m => [bulkNorm(m.expectedSku), bulkNorm(m.nextSku)]));
  const families = new Set<string>(mapping.map(m => rows.get(m.articleId)?.shop_product_id).filter(Boolean));
  for (const [index, set] of snapshot.operations.entries()) for (const op of set) {
    if (index === 0 && !op.unexpired) continue;
    if (touchesBulk(op, closure, codes, families)) bulkFail("OPEN_OPERATION_OR_FENCE", [op.id ?? op.target_id]);
  }
  for (const p of snapshot.purchases) if (closure.has(bulkId(p.article_id) ?? -1) || codes.has(bulkNorm(String(p.sku)))) bulkFail("OPEN_PURCHASE_REQUIRES_CLOSURE", [p.id]);
  // Legacy open order lines with no article_id have no SKU field to migrate.
  // Keep them byte-for-byte unchanged and bind their digest into preview/apply/rollback.
  const nullOrderItemsHash = bulkHash(snapshot.nullOrderItems);
  // The SKU column can already be at its exact target before registry/reference
  // migration. Gate total identities and enumerated references, not one assumed
  // split between old and target values.
  if (!rollback && (c.oldArticles + c.targetArticles !== 99 || c.boundVariants !== 71
    || c.oldBoundVariants + c.targetBoundVariants !== 71 || c.self187 !== 1 || references.variants.length !== 72
    || references.compositions.length !== 14 || c.oldBundles + c.targetBundles !== 103 || references.bundles.length !== 103))
    bulkFail("PREFLIGHT_COUNTS_DRIFT");
  if (rollback && (c.oldArticles !== 0 || c.targetArticles !== 99 || c.boundVariants !== 71 || c.oldBoundVariants !== 0
    || c.targetBoundVariants !== 71 || c.self187 !== 1 || references.variants.length !== 72
    || c.compositionKeys !== 0 || references.compositions.length !== 14 || c.oldBundles !== 0 || c.targetBundles !== 103
    || references.bundles.length !== 103)) bulkFail("ROLLBACK_POSTSTATE_COUNTS_DRIFT");
  const regDelta: BulkDelta[] = []; const insertArticleIds: number[] = [];
  for (const m of mapping.filter(m => m.articleId !== 109)) {
    const b = registry.get(m.articleId);
    if (!b) insertArticleIds.push(m.articleId);
    else if (b.barcode_value !== m.nextSku) regDelta.push({ id: b.id, before: b, after: { ...b, barcode_value: m.nextSku } });
  }
  const referenceSet = bulkReferenceSet(references);
  const referenceHash = bulkHash(referenceSet);
  // Counts remain an additional expected-shape gate; approval/CAS binds the exact
  // enumerated owner IDs, JSON slots/keys, bundle IDs and registry IDs instead.
  return { format: BULK_RECEIPT_FORMAT, references: referenceSet, referenceHash, approval: BULK_APPROVAL,
    snapshotHash: bulkHash({ snapshot, references: referenceSet, referenceHash }), schemaHash: snapshot.schemaHash, nullOrderItemsHash,
    counts: c, articles: deltas, bundles, registry: regDelta, insertArticleIds, mapping,
    articleSnapshot: snapshot.articles, registrySnapshot: snapshot.registry, bundleSnapshot: snapshot.bundles, idBundleSnapshot: snapshot.idBundles };
}
async function bulkBegin(client: PoolClient, write: boolean): Promise<void> {
  await client.query(write ? "BEGIN ISOLATION LEVEL SERIALIZABLE" : "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  await client.query("SET LOCAL lock_timeout='2s'");
  await client.query(write ? "SET LOCAL statement_timeout='8s'" : "SET LOCAL statement_timeout='45s'");
  await client.query("SET LOCAL idle_in_transaction_session_timeout='15s'");
  // Fix every PostgreSQL textual temporal representation for snapshot/CAS/receipt.
  await client.query("SET LOCAL TIME ZONE 'UTC'");
  await client.query("SET LOCAL DateStyle='ISO, YMD'");
  await client.query("SET LOCAL IntervalStyle='iso_8601'");
  await client.query("SET LOCAL extra_float_digits=3");
}
async function bulkCoordinate(client: PoolClient, key: string): Promise<void> {
  // Cooperative coordination only: no claim that legacy writers use these keys.
  // Approval first, request second, identical order for Apply and Rollback.
  for (const resource of [`sku-bulk:${BULK_APPROVAL}`, `sku-bulk-request:${key}`])
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [resource]);
}
async function skuLockIds(client: PoolClient, table: "articles" | "internal_article_barcodes" | "bundle_items", ids: string[]): Promise<BulkRow[]> {
  const unique = [...new Set(ids)];
  if (unique.some(id => !/^[1-9]\d*$/.test(id))) bulkFail("LOCK_ID_INVALID");
  const text = await bulkRowText(client, table, "t");
  const locked = await client.query(`SELECT t.id::text AS id,${text} AS "rowText" FROM public.${table} t
    WHERE t.id=ANY($1::${table === "internal_article_barcodes" ? "bigint" : "int"}[]) ORDER BY t.id FOR UPDATE`, [unique]);
  if (locked.rowCount !== unique.length) bulkFail(`LOCKED_ID_SET_CHANGED:${table}`);
  return locked.rows as BulkRow[];
}
async function bulkLockArticles(client: PoolClient, plan: BulkPlan, snapshot: BulkSnapshot): Promise<string[]> {
  const articleIds = bulkArticleLockIds(plan);
  const locked = await skuLockIds(client, "articles", articleIds);
  bulkRowsEqual(snapshot.articles.filter(r => articleIds.includes(String(r.id))), locked, "LOCKED_ARTICLE_DRIFT");
  return articleIds;
}
async function bulkLockReferences(client: PoolClient, plan: BulkPlan, snapshot: BulkSnapshot, articleIds: string[]): Promise<void> {
  const mapped = new Set(plan.mapping.map(m => m.articleId));
  const registryIds = snapshot.registry.filter(r => mapped.has(r.article_id)).map(r => r.id as string);
  // Shared with singleton/getOrCreate: ALL article owners first, revalidate,
  // THEN registry PKs, THEN SKU-backed bundle PKs; never acquire another article.
  for (const [table, ids] of [
    ["internal_article_barcodes", registryIds],
    ["bundle_items", plan.references.bundles.map(r => r.id)],
  ] as const) {
    const locked = await skuLockIds(client, table, [...ids]);
    const source = table === "bundle_items" ? snapshot.bundles : snapshot.registry;
    bulkRowsEqual(source.filter(r => ids.includes(String(r.id))), locked, `LOCKED_REFERENCE_DRIFT:${table}`);
  }
  const fences = await client.query(`SELECT target_id::text AS id FROM public.ops_console_fences
    WHERE target_id=ANY($1::int[]) ORDER BY target_id FOR UPDATE`, [articleIds]);
  if (fences.rowCount) bulkFail("OPEN_OPERATION_OR_FENCE", fences.rows.map(r => r.id));
  // Relevant active previews/drafts/ops receipts are rejected by the preflight.
  // ID-based bundles remain read-only; their exact reference IDs are in the manifest.
  // SERIALIZABLE can abort conflicting transactions, but cannot prevent a legacy
  // READ COMMITTED writer from creating an old-code reference AFTER this commit.
  // Production cutover therefore still needs enforceable writer coordination.
}
async function skuPrepareArticleTexts(client: PoolClient, deltas: BulkDelta[], mapping: BulkMapping[], withOpsVersion: boolean): Promise<void> {
  // Pass only raw text + identity instructions. Protected JSON values stay in PG.
  const payload = deltas.map(d => ({ id: d.id, before_text: d.before.rowText, sku: d.after.sku,
    variant_skus: (d.after.variants ?? []).flatMap((v: BulkRaw, index: number) =>
      v.sku !== d.before.variants[index]?.sku ? [{ index: String(index), sku: v.sku }] : []),
    composition_renames: Object.keys(d.before.description?.compositionVariants ?? {}).flatMap(key => {
      const m = mapping.find(m => m.expectedSku === key);
      return m ? [{ old_key: key, next_key: m.nextSku }] : [];
    }) }));
  const expected = await client.query(`WITH p AS (
      SELECT *,before_text::jsonb AS envelope,before_text::jsonb->'row' AS j FROM jsonb_to_recordset($1::jsonb)
      AS p(id text,before_text text,sku text,variant_skus jsonb,composition_renames jsonb)
    ) SELECT p.id,jsonb_set(p.envelope,'{row}',p.j || jsonb_build_object('sku',p.sku,
      'variants',CASE WHEN jsonb_array_length(p.variant_skus)=0 THEN p.j->'variants' ELSE
        (SELECT jsonb_agg(CASE WHEN patch.index IS NULL THEN v.value
           ELSE jsonb_set(v.value,'{sku}',to_jsonb(patch.sku),false) END ORDER BY v.ordinality)
         FROM jsonb_array_elements(p.j->'variants') WITH ORDINALITY v(value,ordinality)
         LEFT JOIN jsonb_to_recordset(p.variant_skus) patch(index text,sku text)
           ON patch.index=(v.ordinality-1)::text) END,
      'description',CASE WHEN jsonb_array_length(p.composition_renames)=0 THEN p.j->'description' ELSE
        jsonb_set(p.j->'description','{compositionVariants}',
          (SELECT jsonb_object_agg(coalesce(rename.next_key,c.key),c.value)
           FROM jsonb_each(p.j->'description'->'compositionVariants') c
           LEFT JOIN jsonb_to_recordset(p.composition_renames) rename(old_key text,next_key text) ON rename.old_key=c.key),false) END)
      || CASE WHEN $2::boolean THEN jsonb_build_object('ops_version',(p.j->>'ops_version')::bigint+1)
           ELSE '{}'::jsonb END,false)::text AS "rowText" FROM p`, [JSON.stringify(payload), withOpsVersion]);
  const articleTexts = new Map(expected.rows.map(r => [r.id, r.rowText as string]));
  if (expected.rowCount !== deltas.length) bulkFail("ARTICLE_TEXT_PLAN_ROWCOUNT");
  for (const d of deltas) {
    const text = articleTexts.get(d.id); if (!text) bulkFail("ARTICLE_TEXT_PLAN_MISSING", [d.id]);
    d.after.rowText = text;
  }
}
async function bulkPrepareTexts(client: PoolClient, plan: BulkPlan): Promise<void> {
  await skuPrepareArticleTexts(client, plan.articles, plan.mapping, true);
  for (const [deltas, field] of [[plan.bundles, "article_sku"], [plan.registry, "barcode_value"]] as const) {
    const r = await client.query(`SELECT id,jsonb_set(before_text::jsonb,ARRAY['row',$2::text],to_jsonb(sku),false)::text AS "rowText"
      FROM jsonb_to_recordset($1::jsonb) p(id text,before_text text,sku text)`,
      [JSON.stringify(deltas.map(d => ({ id: d.id, before_text: d.before.rowText, sku: d.after[field] }))), field]);
    const texts = new Map(r.rows.map(row => [row.id, row.rowText as string]));
    if (r.rowCount !== deltas.length) bulkFail("IDENTITY_TEXT_PLAN_ROWCOUNT");
    for (const d of deltas) { const text = texts.get(d.id); if (!text) bulkFail("IDENTITY_TEXT_PLAN_MISSING", [d.id]); d.after.rowText = text; }
  }
}
function bulkRowsEqual(expected: BulkRow[], actual: BulkRow[], gate: string): void {
  const rows = new Map(expected.map(r => [String(r.id), r.rowText]));
  if (rows.size !== expected.length || rows.size !== actual.length
    || actual.some(r => typeof r.rowText !== "string" || rows.get(String(r.id)) !== r.rowText)) bulkFail(gate);
}
async function bulkWriteDeltas(client: PoolClient, table: "articles" | "bundle_items" | "internal_article_barcodes", deltas: BulkDelta[], preserve109 = true): Promise<void> {
  const article = table === "articles";
  // Restore destination physical NULL flags, never infer them from current data.
  const set = article ? "sku=p.after_text::jsonb->'row'->>'sku',variants=CASE WHEN (p.after_text::jsonb->'sql_nulls'->>'variants')::boolean THEN NULL ELSE p.after_text::jsonb->'row'->'variants' END,description=CASE WHEN (p.after_text::jsonb->'sql_nulls'->>'description')::boolean THEN NULL ELSE p.after_text::jsonb->'row'->'description' END"
    : table === "bundle_items" ? "article_sku=p.after_text::jsonb->'row'->>'article_sku'" : "barcode_value=p.after_text::jsonb->'row'->>'barcode_value'";
  const rowText = await bulkRowText(client, table, "t");
  const changed = await client.query(`UPDATE public.${table} t SET ${set}
    FROM jsonb_to_recordset($1::jsonb) p(id text,before_text text,after_text text)
    WHERE t.id=p.id::${table === "internal_article_barcodes" ? "bigint" : "int"}
      ${preserve109 && table === "articles" ? "AND t.id<>109" : preserve109 && table === "internal_article_barcodes" ? "AND t.article_id<>109" : ""}
      AND ${rowText}=p.before_text RETURNING t.id::text AS id,${rowText} AS "rowText"`,
    [JSON.stringify(deltas.map(d => ({ id: d.id, before_text: d.before.rowText, after_text: d.after.rowText })))]);
  bulkRowsEqual(deltas.map(d => ({ id: d.id, rowText: d.after.rowText })), changed.rows, `CAS_OR_RETURNING_MISMATCH:${table}`);
}
async function bulkApplyDeltas(client: PoolClient, plan: BulkPlan, actor: number): Promise<BulkRow[]> {
  await bulkWriteDeltas(client, "articles", plan.articles);
  await bulkWriteDeltas(client, "internal_article_barcodes", plan.registry);
  const inserted = await client.query(`INSERT INTO public.internal_article_barcodes AS b(article_id,barcode_value,symbology,created_by)
    SELECT p.id,p.sku,'CODE128',$2 FROM jsonb_to_recordset($1::jsonb) p(id int,sku text)
    WHERE p.id<>109 ORDER BY p.id RETURNING b.id::text,b.article_id,b.barcode_value,b.symbology,${await bulkRowText(client, "internal_article_barcodes", "b")} AS "rowText"`,
    [JSON.stringify(plan.mapping.filter(m => plan.insertArticleIds.includes(m.articleId)).map(m => ({ id: m.articleId, sku: m.nextSku }))), actor]);
  if (inserted.rowCount !== plan.insertArticleIds.length) bulkFail("REGISTRY_INSERT_ROWCOUNT");
  await bulkWriteDeltas(client, "bundle_items", plan.bundles);
  return inserted.rows as BulkRow[];
}
function bulkPostReferences(plan: BulkPlan, inserted: BulkRow[]): BulkReferences {
  return bulkReferenceSet({
    variants: plan.references.variants.map(r => ({ ...r, beforeSku: r.afterSku })),
    compositions: plan.references.compositions.map(r => ({ ...r, oldKey: r.nextKey })),
    bundles: plan.references.bundles.map(r => ({ ...r, beforeSku: r.afterSku, change: false })),
    idBundles: plan.references.idBundles,
    registry: plan.references.registry.map(r => ({ ...r, beforeCode: r.afterCode,
      id: r.id ?? inserted.find(b => String(b.article_id) === r.articleId)?.id ?? null })),
  });
}
async function bulkVerify(client: PoolClient, plan: BulkPlan, inserted: BulkRow[]): Promise<void> {
  const actual = await bulkSnapshot(client);
  const post = buildBulkPlan(actual, plan.mapping, true, bulkOwnerIds(plan));
  if (!bulkSame(post.references, bulkPostReferences(plan, inserted))) bulkFail("POST_REFERENCE_IDENTITY_DRIFT");
  const replace = (rows: BulkRow[], deltas: BulkDelta[]) => {
    const changes = new Map(deltas.map(d => [d.id, d.after]));
    return rows.map(r => changes.get(String(r.id)) ?? r);
  };
  const self = plan.mapping.find(m => m.articleId === 187)!;
  const beforeSelf = plan.articleSnapshot.find(a => a.id === 187)!;
  assertBulkSelf187(beforeSelf, beforeSelf.sku);
  assertBulkSelf187(actual.articles.find(a => a.id === 187), self.nextSku, beforeSelf);
  bulkRowsEqual(replace(plan.articleSnapshot, plan.articles), actual.articles, "ARTICLE_RAW_READBACK");
  bulkRowsEqual(replace(plan.bundleSnapshot, plan.bundles), actual.bundles, "BUNDLE_RAW_READBACK");
  bulkRowsEqual([...replace(plan.registrySnapshot, plan.registry), ...inserted], actual.registry, "REGISTRY_RAW_READBACK");
  bulkRowsEqual(plan.idBundleSnapshot, actual.idBundles, "ID_BUNDLE_RAW_READBACK");
  if (bulkHash(actual.nullOrderItems) !== plan.nullOrderItemsHash) bulkFail("OPEN_ORDER_WITHOUT_ARTICLE_ID_CHANGED");
  for (const m of plan.mapping) if (actual.articles.find(a => a.id === m.articleId)?.sku !== m.nextSku
    || actual.registry.find(b => b.article_id === m.articleId)?.barcode_value !== m.nextSku) bulkFail("SKU_BARCODE_READBACK", [m.articleId]);
  if (actual.schemaHash !== plan.schemaHash) bulkFail("SCHEMA_HISTORY_QR_OR_OTHER_FIELDS_CHANGED");
}
const bulkReceiptField = (key: string) => `sku-bulk-v41:${key}`;
async function bulkReceipts(client: PoolClient, key: string, lock = false): Promise<BulkRaw[]> {
  const rows = (await client.query(`SELECT id::text,action,new_value,rollback_data::text AS rollback_text,
    ${await bulkRowText(client, "product_audit_log", "r")} AS "rowText" FROM public.product_audit_log r WHERE field_name=$1
    AND action IN ('SKU_BULK_V41_APPLY','SKU_BULK_V41_ROLLBACK') ORDER BY r.id${lock ? " FOR UPDATE" : ""}`, [bulkReceiptField(key)])).rows;
  // Only parse the receipt ENVELOPE: every database row remains an opaque string.
  return rows.map(r => ({ ...r, rollback_data: r.rollback_text == null ? null : JSON.parse(r.rollback_text) }));
}
async function bulkAuditHash(client: PoolClient): Promise<string> {
  const r = await client.query(`SELECT md5(coalesce(string_agg(h,'' ORDER BY h),'')) AS digest
    FROM (SELECT md5(${await bulkRowText(client, "product_audit_log", "x")}) h FROM public.product_audit_log x) hashed`);
  return r.rows[0].digest;
}
async function bulkWriteReceipt(client: PoolClient, action: string, key: string, actor: number, response: BulkRaw, rollbackData: BulkRaw): Promise<void> {
  const existing = (await client.query("SELECT id::text FROM public.product_audit_log ORDER BY id")).rows.map(r => r.id);
  const envelope = JSON.stringify({ ...rollbackData, format: BULK_RECEIPT_FORMAT });
  const rowText = await bulkRowText(client, "product_audit_log", "r");
  const inserted = await client.query(`INSERT INTO public.product_audit_log AS r(article_id,action,field_name,old_value,new_value,changed_by,rollback_data)
    VALUES($1,$2,$3,$4,$5,$6,$7::jsonb) RETURNING id::text,${rowText} AS "rowText",rollback_data=$7::jsonb AS exact_payload`,
    [rollbackData.plan.mapping[0].articleId, action, bulkReceiptField(key), BULK_APPROVAL,
      JSON.stringify(response), `admin:${actor}`, envelope]);
  if (inserted.rowCount !== 1) bulkFail("RECEIPT_REQUIRED");
  const saved = await client.query(`SELECT ${rowText} AS "rowText" FROM public.product_audit_log r WHERE id=$1::bigint`, [inserted.rows[0].id]);
  if (!inserted.rows[0].exact_payload || saved.rowCount !== 1 || saved.rows[0].rowText !== inserted.rows[0].rowText)
    bulkFail("RECEIPT_RAW_READBACK");
  const check = await client.query(`SELECT md5(coalesce(string_agg(h,'' ORDER BY h),'')) AS digest FROM
    (SELECT md5(${await bulkRowText(client, "product_audit_log", "x")}) h FROM public.product_audit_log x WHERE id=ANY($1::bigint[])) hashed`, [existing]);
  if (check.rows[0].digest !== rollbackData.auditHash) bulkFail("HISTORICAL_AUDIT_CHANGED");
}
async function bulkRollback(client: PoolClient, data: BulkRaw): Promise<void> {
  const plan = data.plan as BulkPlan, inserted = data.inserted as BulkRow[];
  if (data.format !== BULK_RECEIPT_FORMAT || plan?.format !== BULK_RECEIPT_FORMAT) bulkFail("LOSSLESS_RECEIPT_REQUIRED");
  if (plan.approval !== BULK_APPROVAL) bulkFail("RECEIPT_APPROVAL_MISMATCH");
  approvedMapping(plan.mapping);
  if (!plan.references || plan.referenceHash !== bulkHash(bulkReferenceSet(plan.references))) bulkFail("RECEIPT_REFERENCE_MANIFEST_INVALID");
  for (const rows of [plan.articleSnapshot, plan.registrySnapshot, plan.bundleSnapshot, plan.idBundleSnapshot, inserted,
    ...[plan.articles, plan.bundles, plan.registry].flatMap(deltas => [deltas.map(d => d.before), deltas.map(d => d.after)])])
    if (!Array.isArray(rows) || rows.some(r => typeof r.rowText !== "string")) bulkFail("LOSSLESS_ROW_TEXT_REQUIRED");
  const now = await bulkSnapshot(client);
  if (now.schemaHash !== plan.schemaHash) bulkFail("ROLLBACK_SCHEMA_DRIFT");
  if (bulkHash(now.nullOrderItems) !== plan.nullOrderItemsHash) bulkFail("ROLLBACK_OPEN_ORDER_WITHOUT_ARTICLE_ID_DRIFT");
  const mapping187 = plan.mapping.find(m => m.articleId === 187);
  const delta187 = plan.articles.find(d => d.id === "187");
  const before187 = delta187?.before ?? plan.articleSnapshot.find(a => a.id === 187);
  const after187 = delta187?.after ?? before187;
  if (!mapping187 || !before187 || !after187) bulkFail("187_ROLLBACK_SNAPSHOT_MISSING", [187]);
  assertBulkSelf187(before187, before187.sku);
  assertBulkSelf187(after187, mapping187.nextSku, before187);
  assertBulkSelf187(now.articles.find(a => a.id === 187), mapping187.nextSku, after187);
  const post = buildBulkPlan(now, plan.mapping, true, bulkOwnerIds(plan));
  if (!bulkSame(post.references, bulkPostReferences(plan, inserted))) bulkFail("ROLLBACK_REFERENCE_IDENTITY_DRIFT");
  // Same scope/order as Apply; exact recorded poststate, including ops_version.
  const articleIds = await bulkLockArticles(client, plan, now);
  const lockedArticles = await bulkSnapshot(client);
  const lockedPost = buildBulkPlan(lockedArticles, plan.mapping, true, bulkOwnerIds(plan));
  if (bulkHash(lockedArticles) !== bulkHash(now) || lockedPost.referenceHash !== post.referenceHash)
    bulkFail("ROLLBACK_ARTICLE_SCOPE_DRIFT");
  await bulkLockReferences(client, plan, lockedArticles, articleIds);
  const locked = await bulkSnapshot(client);
  if (bulkHash(locked) !== bulkHash(now)) bulkFail("ROLLBACK_LOCK_SNAPSHOT_DRIFT");
  for (const [deltas, rows, gate] of [
    [plan.articles, now.articles, "ROLLBACK_ARTICLE_DRIFT"],
    [plan.bundles, now.bundles, "ROLLBACK_BUNDLE_DRIFT"],
    [plan.registry, now.registry, "ROLLBACK_REGISTRY_DRIFT"],
  ] as const) bulkRowsEqual(deltas.map(d => d.after), rows.filter(r => deltas.some(d => d.id === String(r.id))), gate);
  bulkRowsEqual(inserted, now.registry.filter(r => inserted.some(b => b.id === r.id)), "ROLLBACK_INSERTED_REGISTRY_DRIFT");
  // Inverse full-row expectation: original identity fields + CURRENT technical
  // revision+1, all computed in PG from opaque before/post strings.
  const restored = await client.query(`SELECT id,jsonb_set(before_text::jsonb,'{row,ops_version}',
      to_jsonb((after_text::jsonb->'row'->>'ops_version')::bigint+1),false)::text AS "rowText"
    FROM jsonb_to_recordset($1::jsonb) p(id text,before_text text,after_text text)`,
    [JSON.stringify(plan.articles.map(d => ({ id: d.id, before_text: d.before.rowText, after_text: d.after.rowText })))]);
  const restoredTexts = new Map(restored.rows.map(r => [r.id, r.rowText as string]));
  if (restored.rowCount !== plan.articles.length) bulkFail("ROLLBACK_TEXT_PLAN_ROWCOUNT");
  const inverseArticles: BulkDelta[] = plan.articles.map(d => {
    const text = restoredTexts.get(d.id); if (!text) bulkFail("ROLLBACK_TEXT_PLAN_MISSING", [d.id]);
    return { id: d.id, before: d.after, after: { ...d.before, rowText: text } };
  });
  const inverse = (deltas: BulkDelta[]) => deltas.map(d => ({ id: d.id, before: d.after, after: d.before }));
  await bulkWriteDeltas(client, "articles", inverseArticles);
  await bulkWriteDeltas(client, "internal_article_barcodes", inverse(plan.registry));
  const del = await client.query(`DELETE FROM public.internal_article_barcodes b USING
    jsonb_to_recordset($1::jsonb) p(id text,before_text text) WHERE b.id=p.id::bigint AND b.article_id<>109
    AND ${await bulkRowText(client, "internal_article_barcodes", "b")}=p.before_text
    RETURNING b.id::text AS id,${await bulkRowText(client, "internal_article_barcodes", "b")} AS "rowText"`,
    [JSON.stringify(inserted.map(b => ({ id: b.id, before_text: b.rowText })))]);
  if (del.rowCount !== inserted.length) bulkFail("ROLLBACK_INSERT_DELETE_ROWCOUNT");
  bulkRowsEqual(inserted, del.rows, "ROLLBACK_DELETED_REGISTRY_READBACK");
  await bulkWriteDeltas(client, "bundle_items", inverse(plan.bundles));
  const after = await bulkSnapshot(client);
  assertBulkSelf187(after.articles.find(a => a.id === 187), before187.sku, before187);
  const restoredReferences = buildBulkPlan(after, plan.mapping).references;
  if (!bulkSame(restoredReferences, plan.references)) bulkFail("ROLLBACK_RESTORED_REFERENCE_IDENTITY_DRIFT");
  const replaced = (rows: BulkRow[], deltas: BulkDelta[]) => rows.map(r => deltas.find(d => d.id === String(r.id))?.after ?? r);
  bulkRowsEqual(replaced(now.articles, inverseArticles), after.articles, "ROLLBACK_ARTICLE_RAW_READBACK");
  bulkRowsEqual(replaced(now.bundles, inverse(plan.bundles)), after.bundles, "ROLLBACK_BUNDLE_RAW_READBACK");
  bulkRowsEqual(replaced(now.registry.filter(r => !inserted.some(b => b.id === r.id)), inverse(plan.registry)), after.registry, "ROLLBACK_REGISTRY_RAW_READBACK");
  bulkRowsEqual(now.idBundles, after.idBundles, "ROLLBACK_ID_BUNDLE_RAW_READBACK");
  if (bulkHash(after.nullOrderItems) !== plan.nullOrderItemsHash) bulkFail("ROLLBACK_OPEN_ORDER_WITHOUT_ARTICLE_ID_READBACK");
  if (after.schemaHash !== now.schemaHash) bulkFail("ROLLBACK_PROTECTED_READBACK");
}

async function bulkRun<T>(write: boolean, key: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const pool = await getPool(); if (!pool) bulkFail("DATABASE_UNAVAILABLE");
  const client = await pool.connect(); let committing = false; let discard = false; let rollbackFailed = false;
  try {
    await bulkBegin(client, write);
    if (write) await bulkCoordinate(client, key);
    const value = await work(client);
    committing = true; await client.query("COMMIT");
    return value;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { discard = true; rollbackFailed = true; }
    if (committing && write && !["40001", "40P01"].includes(String((error as { code?: string })?.code))) {
      discard = true;
      throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `SKU_BULK_COMMIT_OUTCOME_UNKNOWN:${key}:CHECK_RECEIPT_DO_NOT_RETRY_BLINDLY` });
    }
    if (write && rollbackFailed) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR",
      message: `SKU_BULK_ROLLBACK_NOT_CONFIRMED:${key}:CHECK_RECEIPT_DO_NOT_RETRY_BLINDLY` });
    if (error instanceof TRPCError) throw error;
    const rawCode = (error as { code?: unknown })?.code;
    const safeSqlState = typeof rawCode === "string" && /^[A-Z0-9]{5}$/.test(rawCode) ? rawCode : "UNKNOWN";
    throw new TRPCError({ code: "CONFLICT", message: `SKU_BULK_TRANSACTION_ABORTED:SCHEMA_LOCK_TIMEOUT_OR_DATABASE_ERROR:${safeSqlState}` });
  } finally { client.release(discard); }
}

async function skuRun<T>(articleId: number, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const pool = await getPool(); if (!pool) bulkFail("DATABASE_UNAVAILABLE");
  const client = await pool.connect(); let committing = false, discard = false;
  try {
    await bulkBegin(client, true);
    // Same first advisory lock as Bulk; no locks are added to any external writer.
    await bulkCoordinate(client, `article:${articleId}`);
    const result = await work(client); committing = true; await client.query("COMMIT"); return result;
  } catch (error) {
    let rollbackFailed = false;
    try { await client.query("ROLLBACK"); } catch { discard = true; rollbackFailed = true; }
    if ((committing && !["40001", "40P01"].includes(String((error as { code?: string })?.code))) || rollbackFailed) {
      discard = true;
      throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "SKU_ASSIGN_OUTCOME_UNKNOWN:READ_ARTICLE_AND_REGISTRY_BEFORE_RETRY" });
    }
    throw error;
  } finally { client.release(discard); }
}
async function skuSingleScope(client: PoolClient, input: BulkMapping): Promise<BulkRow[]> {
  const text = await bulkRowText(client, "articles", "a");
  return (await client.query(`SELECT a.id,a.name,a.sku,a.shop_product_id,${text} AS "rowText",
    CASE WHEN a.variants IS NULL OR a.variants='null'::jsonb THEN NULL
      WHEN jsonb_typeof(a.variants)='array' THEN (SELECT coalesce(jsonb_agg(
        CASE WHEN jsonb_typeof(v.value)='object' THEN jsonb_build_object('sku',v.value->>'sku')
          || CASE WHEN v.value ? 'inventoryArticleId' THEN jsonb_build_object('inventoryArticleId',v.value->>'inventoryArticleId') ELSE '{}'::jsonb END
        ELSE 'null'::jsonb END ORDER BY v.ordinality),'[]'::jsonb)
        FROM jsonb_array_elements(a.variants) WITH ORDINALITY v(value,ordinality)) ELSE '{}'::jsonb END AS variants,
    CASE WHEN a.description ? 'compositionVariants' THEN jsonb_build_object('compositionVariants',
      CASE WHEN jsonb_typeof(a.description->'compositionVariants')='object' THEN
        (SELECT coalesce(jsonb_object_agg(key,'null'::jsonb),'{}'::jsonb) FROM jsonb_object_keys(a.description->'compositionVariants') AS keys(key))
        ELSE 'null'::jsonb END) ELSE '{}'::jsonb END AS description
    FROM public.articles a WHERE a.id=$1::int OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.variants)='array' THEN a.variants ELSE '[]'::jsonb END) v
      WHERE CASE WHEN v->>'inventoryArticleId' ~ '^[0-9]+$' AND length(v->>'inventoryArticleId')<=32
        THEN (v->>'inventoryArticleId')::numeric=$1::numeric ELSE false END
        OR lower(btrim(v->>'sku'))=ANY($2::text[]))
      OR EXISTS (SELECT 1 FROM jsonb_object_keys(CASE WHEN jsonb_typeof(a.description->'compositionVariants')='object'
        THEN a.description->'compositionVariants' ELSE '{}'::jsonb END) k(key) WHERE lower(btrim(k.key))=ANY($2::text[]))
    ORDER BY a.id`, [input.articleId, [bulkNorm(input.expectedSku), bulkNorm(input.nextSku)]] )).rows as BulkRow[];
}
async function skuSingleReferences(client: PoolClient, input: BulkMapping): Promise<{ registry: BulkRow[]; bundles: BulkRow[] }> {
  const registry = (await client.query(`SELECT b.id::text,b.article_id,b.barcode_value,b.symbology,
    ${await bulkRowText(client, "internal_article_barcodes", "b")} AS "rowText" FROM public.internal_article_barcodes b
    WHERE b.article_id=$1 OR lower(btrim(b.barcode_value))=ANY($2::text[]) ORDER BY b.id`,
    [input.articleId, [bulkNorm(input.expectedSku), bulkNorm(input.nextSku)]])).rows as BulkRow[];
  const bundles = (await client.query(`SELECT b.id::text,b.article_sku,${await bulkRowText(client, "bundle_items", "b")} AS "rowText"
    FROM public.bundle_items b WHERE lower(btrim(b.article_sku))=ANY($1::text[]) ORDER BY b.id`,
    [[bulkNorm(input.expectedSku), bulkNorm(input.nextSku)]])).rows as BulkRow[];
  return { registry, bundles };
}
async function skuSingleOpsGuard(client: PoolClient): Promise<boolean> {
  const columns = (await client.query(`SELECT column_name,udt_name FROM information_schema.columns
    WHERE table_schema='public' AND table_name='articles' AND column_name IN ('variants','description','ops_version')`)).rows;
  if (["variants", "description"].some(name => !columns.some(c => c.column_name === name && c.udt_name === "jsonb"))) bulkFail("ARTICLE_JSONB_REQUIRED");
  const hasVersion = columns.some(c => c.column_name === "ops_version");
  const triggers = (await client.query(`SELECT c.relname,t.tgname,t.tgenabled,pg_get_triggerdef(t.oid) AS definition,p.prosrc AS body
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=t.tgfoid
    WHERE n.nspname='public' AND NOT t.tgisinternal AND c.relname IN ('articles','internal_article_barcodes','bundle_items') ORDER BY c.relname,t.tgname`)).rows;
  for (const t of triggers) if (!(hasVersion && t.relname === "articles" && t.tgname === "ops_console_article_guard" && t.tgenabled === "O"
    && /BEFORE (?:UPDATE OR DELETE|DELETE OR UPDATE) ON/.test(t.definition) && /FOR EACH ROW/.test(t.definition)
    && createHash("sha256").update(t.body.replace(/\s+/g, " ").trim()).digest("hex") === OPS_GUARD_BODY)) bulkFail("UNREVIEWED_SINGLE_WRITE_TRIGGER");
  if (hasVersion && (!columns.some(c => c.column_name === "ops_version" && c.udt_name === "int8")
    || !triggers.some(t => t.tgname === "ops_console_article_guard"))) bulkFail("REVIEWED_OPS_VERSION_GUARD_REQUIRED");
  const unsupported = await client.query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname IN ('articles','internal_article_barcodes','bundle_items')
      AND (c.relrowsecurity OR EXISTS(SELECT 1 FROM pg_rewrite r WHERE r.ev_class=c.oid AND r.rulename<>'_RETURN')) ORDER BY c.relname`);
  if (unsupported.rowCount) bulkFail("SINGLE_WRITE_RULE_OR_RLS_REQUIRES_REVIEW");
  return hasVersion;
}

export const internalBarcodeRouter = router({
  /** Read-only database preview sent as POST so the 99-row mapping stays out of the URL. */
  previewSkuBarcodeBulk: adminProcedure.input(bulkMappingSchema).mutation(async ({ input }) => {
    const mapping = approvedMapping(input.mapping99);
    return bulkRun(false, "preview", async client => {
      const snapshot = await bulkSnapshot(client); const plan = buildBulkPlan(snapshot, mapping);
      return { approval: BULK_APPROVAL, expectedSnapshotHash: plan.snapshotHash, schemaHash: plan.schemaHash,
        referenceHash: plan.referenceHash, references: plan.references,
        counts: plan.counts, articleOwnerIds: bulkArticleLockIds(plan), bundleItemIds: plan.references.bundles.map(r => r.id),
        preservedUnlinkedOpenOrderLines: snapshot.nullOrderItems.filter(o => mapping.some(m => snapshot.articles.find(a => a.id === m.articleId)?.name === o.name)).length,
        changedArticleIds: plan.articles.map(d => d.id), changedBundleItemIds: plan.bundles.map(d => d.id),
        registryRowIds: plan.references.registry.flatMap(r => r.id == null ? [] : [r.id]),
        registryInsertArticleIds: plan.insertArticleIds, registryUpdateArticleIds: plan.registry.map(d => d.before.article_id),
        readback: mapping.map(m => { const a = snapshot.articles.find(a => a.id === m.articleId)!;
          return { articleId: m.articleId, beforeSku: a.sku, afterSku: m.nextSku,
            barcodeBefore: snapshot.registry.find(b => b.article_id === m.articleId)?.barcode_value ?? null,
            stock: a.stock, sellingPrice: a.selling_price, salePrice: a.sale_price, isActive: a.is_active, shopVisible: a.shop_visible }; }),
        alreadyAppliedIds: mapping.filter(m => snapshot.articles.find(a => a.id === m.articleId)?.sku === m.nextSku).map(m => m.articleId), liveMutations: 0 };
    });
  }),

  /** ONE admin call, ONE pool client, ONE commit. Existing singleton is not called. */
  assignSkuBarcodeBulk: adminProcedure.input(z.object({
    mapping99: z.array(bulkRowSchema).length(99), requestKey: z.string().uuid(),
    expectedSnapshotHash: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict()).mutation(async ({ input, ctx }) => {
    const mapping = approvedMapping(input.mapping99);
    return bulkRun(true, input.requestKey, async client => {
      const receipts = await bulkReceipts(client, input.requestKey, true);
      const prior = receipts.filter(r => r.action === "SKU_BULK_V41_APPLY");
      if (prior.length > 1) bulkFail("DUPLICATE_RECEIPT");
      if (prior.length) {
        if (receipts.some(r => r.action === "SKU_BULK_V41_ROLLBACK")) bulkFail("REQUEST_ALREADY_ROLLED_BACK");
        if (prior[0].rollback_data?.format !== BULK_RECEIPT_FORMAT || prior[0].rollback_data?.plan?.format !== BULK_RECEIPT_FORMAT)
          bulkFail("LOSSLESS_RECEIPT_REQUIRED");
        if (prior[0].rollback_data?.plan?.approval !== BULK_APPROVAL
          || prior[0].rollback_data?.plan?.snapshotHash !== input.expectedSnapshotHash) bulkFail("REQUEST_REPLAY_PAYLOAD_CHANGED");
        return { ...JSON.parse(prior[0].new_value), replay: true };
      }
      const snapshot = await bulkSnapshot(client); const plan = buildBulkPlan(snapshot, mapping);
      if (plan.snapshotHash !== input.expectedSnapshotHash) bulkFail("PREVIEW_SNAPSHOT_CHANGED");
      const articleIds = await bulkLockArticles(client, plan, snapshot);
      const lockedArticles = await bulkSnapshot(client);
      const checked = buildBulkPlan(lockedArticles, mapping);
      if (checked.snapshotHash !== plan.snapshotHash || !bulkSame(checked.references, plan.references)) bulkFail("ARTICLE_REFERENCE_SCOPE_DRIFT");
      await bulkLockReferences(client, plan, lockedArticles, articleIds);
      const locked = await bulkSnapshot(client);
      const finalPlan = buildBulkPlan(locked, mapping);
      if (finalPlan.snapshotHash !== plan.snapshotHash || !bulkSame(finalPlan.references, plan.references)) bulkFail("LOCKED_SNAPSHOT_CHANGED");
      await bulkPrepareTexts(client, plan);
      const auditHash = await bulkAuditHash(client);
      const inserted = await bulkApplyDeltas(client, plan, ctx.user.id);
      await bulkVerify(client, plan, inserted);
      const mappedArticleIds = new Set(mapping.map(m => String(m.articleId)));
      const response = { requestKey: input.requestKey, approval: BULK_APPROVAL, success: true, replay: false,
        referenceHash: plan.referenceHash,
        beforeSnapshotHash: plan.snapshotHash, counts: plan.counts,
        alreadyAppliedIds: mapping.filter(m => snapshot.articles.find(a => a.id === m.articleId)?.sku === m.nextSku).map(m => m.articleId),
        articleSkuChanges: plan.articles.filter(d => mappedArticleIds.has(d.id) && d.before.sku !== d.after.sku).length,
        variantSkuChanges: plan.references.variants.filter(r => r.beforeSku !== r.afterSku).length,
        compositionKeyChanges: plan.references.compositions.filter(r => r.oldKey !== r.nextKey).length,
        bundleSkuChanges: plan.bundles.length,
        preservedBundleTargetReferences: plan.references.bundles.length - plan.bundles.length,
        preservedUnlinkedOpenOrderLines: snapshot.nullOrderItems.filter(o => mapping.some(m => snapshot.articles.find(a => a.id === m.articleId)?.name === o.name)).length,
        protectedFieldsVerified: true,
        readback: mapping.map(m => ({ articleId: m.articleId,
          beforeSku: snapshot.articles.find(a => a.id === m.articleId)!.sku, sku: m.nextSku, barcodeValue: m.nextSku })),
        rollbackRequestKey: input.requestKey };
      await bulkWriteReceipt(client, "SKU_BULK_V41_APPLY", input.requestKey, ctx.user.id, response, { plan, inserted, auditHash });
      return response;
    });
  }),

  /** Pure status after a lost HTTP/COMMIT response; no fences/events reconciled. */
  skuBarcodeBulkStatus: adminProcedure.input(z.object({ requestKey: z.string().uuid() }).strict()).query(async ({ input }) =>
    bulkRun(false, input.requestKey, async client => {
      const r = await bulkReceipts(client, input.requestKey);
      if (!r.length) return { requestKey: input.requestKey, state: "not_found" };
      if (r.filter(r => r.action === "SKU_BULK_V41_APPLY").length !== 1
        || r.filter(r => r.action === "SKU_BULK_V41_ROLLBACK").length > 1) bulkFail("RECEIPT_AMBIGUOUS");
      const last = r[r.length - 1];
      return { requestKey: input.requestKey, state: last.action === "SKU_BULK_V41_ROLLBACK" ? "rolled_back" : "applied",
        receiptId: last.id, result: JSON.parse(last.new_value) };
    })),

  /** Inverse identity patches only; preserves historical audit and article 109. */
  rollbackSkuBarcodeBulk: adminProcedure.input(z.object({ requestKey: z.string().uuid() }).strict()).mutation(async ({ input, ctx }) =>
    bulkRun(true, input.requestKey, async client => {
      const receipts = await bulkReceipts(client, input.requestKey, true);
      const applied = receipts.filter(r => r.action === "SKU_BULK_V41_APPLY");
      const reversals = receipts.filter(r => r.action === "SKU_BULK_V41_ROLLBACK");
      if (applied.length !== 1 || reversals.length > 1) bulkFail("ROLLBACK_RECEIPT_MISSING_OR_AMBIGUOUS");
      if (applied[0].rollback_data?.format !== BULK_RECEIPT_FORMAT || applied[0].rollback_data?.plan?.format !== BULK_RECEIPT_FORMAT
        || reversals.some(r => r.rollback_data?.format !== BULK_RECEIPT_FORMAT)) bulkFail("LOSSLESS_RECEIPT_REQUIRED");
      if (reversals.length) return { ...JSON.parse(reversals[0].new_value), replay: true };
      const data = applied[0].rollback_data;
      if (!data?.plan || !Array.isArray(data.inserted)) bulkFail("ROLLBACK_RECEIPT_INVALID");
      const auditHash = await bulkAuditHash(client);
      await bulkRollback(client, data);
      const mappedArticleIds = new Set(data.plan.mapping.map((m: BulkMapping) => String(m.articleId)));
      const response = { requestKey: input.requestKey, approval: BULK_APPROVAL, success: true, rolledBack: true,
        alreadyAppliedIds: [109], protectedFieldsVerified: true,
        restoredArticleSkus: data.plan.articles.filter((d: BulkDelta) => mappedArticleIds.has(d.id) && d.before.sku !== d.after.sku).length,
        restoredBundleReferences: data.plan.bundles.length };
      await bulkWriteReceipt(client, "SKU_BULK_V41_ROLLBACK", input.requestKey, ctx.user.id, response, { ...data, auditHash });
      return response;
    })),

  /**
   * Atomically assigns one opaque SKU/barcode code to an existing inventory article.
   * Exact ID-bound variants, same-family composition keys and enumerated SKU-backed
   * bundle rows are patched in PostgreSQL. Protected JSON never round-trips through JS.
   */
  assignSkuBarcode: adminProcedure
    .input(z.object({
      articleId: z.number().int().positive(),
      expectedSku: z.string().min(1).max(100),
      nextSku: z.string().min(1).max(40),
    }))
    .mutation(async ({ input, ctx }) => {
      return skuRun(input.articleId, async client => {
        const withOpsVersion = await skuSingleOpsGuard(client);
        const discovered = await skuSingleScope(client, input);
        const ids = discovered.map(r => String(r.id));
        const locked = await skuLockIds(client, "articles", ids);
        bulkRowsEqual(discovered, locked, "SINGLE_ARTICLE_SCOPE_DRIFT");
        const scope = await skuSingleScope(client, input);
        bulkRowsEqual(discovered, scope, "SINGLE_RELATIONSHIP_SCOPE_CHANGED");
        const article = scope.find(r => r.id === input.articleId);
        if (!article || article.sku !== input.expectedSku) bulkFail("SINGLE_EXPECTED_SKU_DRIFT", [input.articleId]);
        assertSkuBarcodeMatchesArticle(input.nextSku, article.name, article.sku);
        const collision = await client.query(`SELECT id::text FROM public.articles WHERE id<>$1
          AND lower(btrim(sku))=ANY($2::text[]) ORDER BY id`, [input.articleId, [bulkNorm(input.expectedSku), bulkNorm(input.nextSku)]]);
        if (collision.rowCount) bulkFail("SINGLE_ARTICLE_CODE_COLLISION", collision.rows.map(r => r.id));
        const deltas: BulkDelta[] = []; let variantReferenceCount = 0;
        const variantPaths: BulkRaw[] = [], compositionPaths: BulkRaw[] = [];
        for (const row of scope) {
          const after = structuredClone(row);
          if (row.id === input.articleId) after.sku = input.nextSku;
          if (row.variants != null && !Array.isArray(row.variants)) bulkFail("SINGLE_VARIANTS_NOT_ARRAY", [row.id]);
          for (const [slot, v] of (after.variants ?? []).entries()) {
            if (!bulkObject(v)) bulkFail("SINGLE_VARIANT_NOT_OBJECT", [row.id]);
            const linked = bulkId(v.inventoryArticleId) === input.articleId;
            const exact = v.sku === input.expectedSku || v.sku === input.nextSku;
            if (!linked && !exact) {
              if (typeof v.sku === "string" && [bulkNorm(input.expectedSku), bulkNorm(input.nextSku)].includes(bulkNorm(v.sku))) bulkFail("SINGLE_VARIANT_ALIAS", [row.id]);
              continue;
            }
            if (!linked || !exact || !article.shop_product_id || row.shop_product_id !== article.shop_product_id)
              bulkFail("SINGLE_VARIANT_IDENTITY_NOT_EXPLICIT", [row.id]);
            variantPaths.push({ ownerId: String(row.id), slot: String(slot), articleId: String(input.articleId), beforeSku: v.sku });
            if (v.sku !== input.nextSku) { v.sku = input.nextSku; variantReferenceCount++; }
          }
          const compositions = after.description?.compositionVariants;
          if (compositions !== undefined) {
            if (!bulkObject(compositions)) bulkFail("SINGLE_COMPOSITION_NOT_OBJECT", [row.id]);
            for (const key of Object.keys(compositions)) if ([bulkNorm(input.expectedSku), bulkNorm(input.nextSku)].includes(bulkNorm(key))) {
              if (![input.expectedSku, input.nextSku].includes(key) || !article.shop_product_id || row.shop_product_id !== article.shop_product_id)
                bulkFail("SINGLE_COMPOSITION_IDENTITY", [row.id]);
              compositionPaths.push({ ownerId: String(row.id), key, articleId: String(input.articleId) });
            }
            if (Object.prototype.hasOwnProperty.call(compositions, input.expectedSku) && input.expectedSku !== input.nextSku) {
              if (Object.prototype.hasOwnProperty.call(compositions, input.nextSku)) bulkFail("SINGLE_COMPOSITION_TARGET_EXISTS", [row.id]);
              delete compositions[input.expectedSku]; compositions[input.nextSku] = null;
            }
          }
          if (!bulkSame(row, after)) deltas.push({ id: String(row.id), before: row, after });
        }
        // No article row may be discovered/locked beyond this point.
        const refs = await skuSingleReferences(client, input);
        if (refs.registry.some(r => r.article_id !== input.articleId)) bulkFail("SINGLE_BARCODE_COLLISION");
        const existing = refs.registry.find(r => r.article_id === input.articleId);
        if (existing && (existing.barcode_value !== input.nextSku || existing.symbology !== "CODE128")) bulkFail("SINGLE_EXISTING_BARCODE_REQUIRES_REVIEW");
        for (const b of refs.bundles) if (![input.expectedSku, input.nextSku].includes(b.article_sku)) bulkFail("SINGLE_BUNDLE_ALIAS", [b.id]);
        bulkRowsEqual(refs.registry, await skuLockIds(client, "internal_article_barcodes", refs.registry.map(r => r.id)), "SINGLE_REGISTRY_SCOPE_DRIFT");
        bulkRowsEqual(refs.bundles, await skuLockIds(client, "bundle_items", refs.bundles.map(r => r.id)), "SINGLE_BUNDLE_SCOPE_DRIFT");
        const again = await skuSingleReferences(client, input);
        bulkRowsEqual(refs.registry, again.registry, "SINGLE_REGISTRY_REFERENCE_CHANGED");
        bulkRowsEqual(refs.bundles, again.bundles, "SINGLE_BUNDLE_REFERENCE_CHANGED");
        await skuPrepareArticleTexts(client, deltas, [input], withOpsVersion);
        await bulkWriteDeltas(client, "articles", deltas, false);
        const bundleDeltas: BulkDelta[] = refs.bundles.filter(b => b.article_sku !== input.nextSku)
          .map(b => ({ id: b.id, before: b, after: { ...b, article_sku: input.nextSku } }));
        const expectedBundles = await client.query(`SELECT id,jsonb_set(before_text::jsonb,'{row,article_sku}',to_jsonb($2::text),false)::text AS "rowText"
          FROM jsonb_to_recordset($1::jsonb) p(id text,before_text text)`,
          [JSON.stringify(bundleDeltas.map(d => ({ id: d.id, before_text: d.before.rowText }))), input.nextSku]);
        for (const d of bundleDeltas) { const row = expectedBundles.rows.find(r => r.id === d.id); if (!row) bulkFail("SINGLE_BUNDLE_PLAN_MISSING"); d.after.rowText = row.rowText; }
        await bulkWriteDeltas(client, "bundle_items", bundleDeltas, false);
        let inserted: BulkRow[] = [];
        if (!existing) inserted = (await client.query(`INSERT INTO public.internal_article_barcodes AS b(article_id,barcode_value,created_by)
          VALUES($1,$2,$3) RETURNING b.id::text,b.article_id,b.barcode_value,b.symbology,
          ${await bulkRowText(client, "internal_article_barcodes", "b")} AS "rowText"`, [input.articleId, input.nextSku, ctx.user.id])).rows as BulkRow[];
        if (!existing && inserted.length !== 1) bulkFail("SINGLE_REGISTRY_INSERT_REQUIRED");
        const afterScope = await skuSingleScope(client, input);
        bulkRowsEqual(scope.map(r => deltas.find(d => d.id === String(r.id))?.after ?? r), afterScope, "SINGLE_ARTICLE_RAW_READBACK");
        const afterRefs = await skuSingleReferences(client, input);
        bulkRowsEqual([...refs.registry, ...inserted], afterRefs.registry, "SINGLE_REGISTRY_RAW_READBACK");
        bulkRowsEqual(refs.bundles.map(r => bundleDeltas.find(d => d.id === r.id)?.after ?? r), afterRefs.bundles, "SINGLE_BUNDLE_RAW_READBACK");
        // The exact enumerated paths were validated before mutation; row-CAS and
        // complete expected postrows prove their identity-only rewrite afterwards.
        if (new Set(variantPaths.map(r => `${r.ownerId}:${r.slot}`)).size !== variantPaths.length
          || new Set(compositionPaths.map(r => `${r.ownerId}:${r.key}`)).size !== compositionPaths.length)
          bulkFail("SINGLE_REFERENCE_PATH_NOT_UNIQUE");
        return { articleId: input.articleId, sku: input.nextSku, barcodeValue: input.nextSku,
          variantReferenceCount, bundleReferenceCount: bundleDeltas.length };
      });
    }),

  /** Stores the exact SKU as the barcode value; independent random values are not accepted. */
  getOrCreateForArticle: adminProcedure
    .input(z.object({ articleId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      return skuRun(input.articleId, async client => {
        await skuSingleOpsGuard(client);
        const locked = await skuLockIds(client, "articles", [String(input.articleId)]);
        const article = (await client.query(`SELECT a.id,a.name,a.sku,${await bulkRowText(client, "articles", "a")} AS "rowText"
          FROM public.articles a WHERE a.id=$1`, [input.articleId])).rows[0] as BulkRow | undefined;
        if (!article || locked[0].rowText !== article.rowText) bulkFail("BARCODE_ARTICLE_DRIFT");
        const rows = (await client.query(`SELECT b.id::text,b.article_id,b.barcode_value,b.symbology,
          ${await bulkRowText(client, "internal_article_barcodes", "b")} AS "rowText" FROM public.internal_article_barcodes b
          WHERE b.article_id=$1 OR lower(btrim(b.barcode_value))=lower(btrim($2::text)) ORDER BY b.id`, [input.articleId, article.sku])).rows as BulkRow[];
        if (rows.some(r => r.article_id !== input.articleId)) bulkFail("BARCODE_CODE_COLLISION");
        bulkRowsEqual(rows, await skuLockIds(client, "internal_article_barcodes", rows.map(r => r.id)), "BARCODE_REGISTRY_DRIFT");
        const existing = rows.find(r => r.article_id === input.articleId);
        if (existing) {
          if (existing.barcode_value !== article.sku || existing.symbology !== "CODE128") bulkFail("BARCODE_SKU_MISMATCH");
          return { articleId: input.articleId, barcodeValue: existing.barcode_value, symbology: existing.symbology };
        }
        assertSkuBarcodeMatchesArticle(String(article.sku ?? ""), String(article.name ?? ""), String(article.sku ?? ""));
        const inserted = await client.query(`INSERT INTO public.internal_article_barcodes AS b(article_id,barcode_value,created_by)
          VALUES($1,$2,$3) RETURNING b.id::text,b.article_id,b.barcode_value,b.symbology,
          ${await bulkRowText(client, "internal_article_barcodes", "b")} AS "rowText"`, [input.articleId, article.sku, ctx.user.id]);
        if (inserted.rowCount !== 1) bulkFail("BARCODE_INSERT_REQUIRED");
        const after = (await client.query(`SELECT b.id::text,${await bulkRowText(client, "internal_article_barcodes", "b")} AS "rowText"
          FROM public.internal_article_barcodes b WHERE b.article_id=$1 ORDER BY b.id`, [input.articleId])).rows as BulkRow[];
        bulkRowsEqual(inserted.rows, after, "BARCODE_RAW_READBACK");
        return { articleId: input.articleId, barcodeValue: inserted.rows[0].barcode_value, symbology: inserted.rows[0].symbology };
      });
    }),

  /** Lists only barcode assignments. Protected from public and packing roles. */
  list: adminProcedure.query(async () => {
    const pool = await getPool();
    if (!pool) return [];
    const result = await pool.query(
      `SELECT b.article_id, b.barcode_value, b.symbology, b.created_at,
              a.sku, a.name
         FROM internal_article_barcodes b
         JOIN articles a ON a.id = b.article_id
        ORDER BY b.created_at DESC, b.article_id DESC`,
    );
    return result.rows.map((row) => ({
      articleId: row.article_id,
      barcodeValue: row.barcode_value,
      symbology: row.symbology,
      createdAt: row.created_at,
      sku: row.sku,
      name: row.name,
    }));
  }),

  /** Returns the agreed opaque 40 x 20 mm SVG artwork for the NIIMBOT label app. */
  getLabelSvg: adminProcedure
    .input(z.object({ articleId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const pool = await getPool();
      if (!pool) throw new Error("Database not available");
      const result = await pool.query(
        `SELECT barcode_value FROM internal_article_barcodes WHERE article_id = $1`,
        [input.articleId],
      );
      const barcodeValue = result.rows[0]?.barcode_value;
      if (!barcodeValue) throw new Error("Für diesen Artikel ist noch kein Barcode angelegt");
      return renderInternalBarcodeLabelSvg(barcodeValue);
    }),
});
