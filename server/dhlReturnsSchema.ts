import { readFile } from "node:fs/promises";
import { getPool } from "./db.js";

let schemaReady = false;
let initialization: Promise<void> | null = null;
export function isDhlReturnsSchemaReady(): boolean { return schemaReady; }
export function markDhlReturnsSchemaUnavailable(): void { schemaReady = false; }

/** Only called by return routes, never part of business startup or global readiness. */
export async function ensureDhlReturnsSchema(poolProvider: typeof getPool = getPool): Promise<void> {
  if (schemaReady) return;
  if (initialization) return initialization;
  initialization = (async () => {
    const pool = await poolProvider();
    if (!pool) throw new Error("Retourendatenbank nicht verfügbar");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(369, 4500)");
      await client.query(await readFile(new URL("../drizzle/migrations/0045_dhl_returns.sql", import.meta.url), "utf8"));
      await client.query("COMMIT");
      schemaReady = true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      schemaReady = false;
      throw error;
    } finally { client.release(); }
  })();
  try { await initialization; } finally { initialization = null; }
}
