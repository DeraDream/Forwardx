import path from "node:path";
import type Database from "better-sqlite3";
import {
  getDatabaseConfigPath,
  executeRaw as executeBusinessRaw,
  queryRaw as queryBusinessRaw,
  quoteDbIdentifier,
} from "./dbRuntime";
import { openHistoryDatabase } from "./historyDatabase";
import { STORAGE_HISTORY_TABLES } from "../shared/storage";

let connection: Database.Database | undefined;
let lastError: string | null = null;
let lastWriteError: string | null = null;
let lastWarning = 0;
/** Stable across business backend/path switches. Keep alongside panel runtime
 * configuration, not alongside whichever business SQLite file is selected. */
// Enabled by default; explicit legacy mode is available for controlled rollback.
export function historySplitEnabled() {
  return (process.env.FORWARDX_HISTORY_SPLIT ?? process.env.FORWARDX_EXPERIMENTAL_HISTORY_SPLIT ?? '1') !== '0';
}
export function getHistoryDatabasePath() {
  return path.resolve(
    process.env.FORWARDX_HISTORY_DB_PATH ||
      path.join(path.dirname(getDatabaseConfigPath()), "forwardx-history.db"),
  );
}
export function getHistoryConnection() {
  if (!connection) connection = openHistoryDatabase(getHistoryDatabasePath());
  return connection;
}
export function closeHistoryDatabase() {
  connection?.close();
  connection = undefined;
}
function values(params: any[]) {
  return params.map((value) =>
    value instanceof Date
      ? Math.floor(value.getTime() / 1000)
      : typeof value === "boolean"
        ? Number(value)
        : value,
  );
}
function failed(error: unknown) {
  lastError = error instanceof Error ? error.message : String(error);
  if (Date.now() - lastWarning > 60000) {
    console.warn(
      "[HistoryDatabase] History operation failed; business data is unaffected:",
      lastError,
    );
    lastWarning = Date.now();
  }
}
export function historyHealth() {
  return { path: getHistoryDatabasePath(), lastError, lastWriteError };
}
function sqliteQuote(name: string) {
  return '"' + name.replaceAll('"', '""') + '"';
}
export function historyQuote(name: string) {
  return historySplitEnabled() ? sqliteQuote(name) : quoteDbIdentifier(name);
}
/** Internal repository API. Failures deliberately do not propagate into Agent
 * heartbeat/config transactions. Never fall back to writing the business DB. */
export async function executeHistoryRaw(sql: string, params: any[] = []) {
  if (!historySplitEnabled()) return executeBusinessRaw(sql, params);
  try {
    const result = getHistoryConnection()
      .prepare(sql)
      .run(...values(params));
    lastError = null;
    lastWriteError = null;
    return result;
  } catch (error) {
    failed(error);
    lastWriteError = lastError;
    return { changes: 0, lastInsertRowid: 0 };
  }
}
export async function queryHistoryRaw<T = Record<string, any>>(
  sql: string,
  params: any[] = [],
): Promise<T[]> {
  if (!historySplitEnabled()) return queryBusinessRaw<T>(sql, params);
  try {
    const rows = getHistoryConnection()
      .prepare(sql)
      .all(...values(params)) as T[];
    lastError = null;
    return rows;
  } catch (error) {
    failed(error);
    return [];
  }
}
export async function insertHistoryRows(
  table: (typeof STORAGE_HISTORY_TABLES)[number],
  rows: Record<string, any>[],
) {
  if (!(STORAGE_HISTORY_TABLES as readonly string[]).includes(table))
    throw new Error("Not a disposable history table");
  if (!rows.length) return;
  try {
    const db = getHistoryConnection();
    db.transaction(() => {
      for (const row of rows) {
        const keys = Object.keys(row).filter(
          (key) => row[key] !== undefined && key !== "id",
        );
        if (!keys.length) continue;
        db.prepare(
          `INSERT INTO ${sqliteQuote(table)} (${keys.map(sqliteQuote).join(",")}) VALUES (${keys.map(() => "?").join(",")}) ON CONFLICT DO NOTHING`,
        ).run(...values(keys.map((key) => row[key])));
      }
    })();
    lastError = null;
    lastWriteError = null;
  } catch (error) {
    failed(error);
    lastWriteError = lastError;
  }
}
