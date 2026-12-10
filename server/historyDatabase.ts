import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { ensureSqliteHistorySchema } from "./dbSchema";
import { STORAGE_HISTORY_TABLES } from "../shared/storage";

/** Independent SQLite history store. Opening never reads or migrates the
 * business database. The caller owns the connection and must close it. */
export function openHistoryDatabase(filePath: string): Database.Database {
  if (!path.isAbsolute(filePath) || filePath === ":memory:")
    throw new Error("History database path must be absolute");
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink())
    throw new Error("History database cannot be a symbolic link");
  // A disposable history writer must not stall heartbeat/config processing.
  const db = new Database(filePath, { timeout: 100 });
  try {
    // Reject a misconfigured path to an existing business database before
    // changing its journal mode, permissions, or schema.
    const existing = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      )
      .all() as { name: string }[];
    if (
      existing.some(
        (row) =>
          !(STORAGE_HISTORY_TABLES as readonly string[]).includes(row.name),
      )
    )
      throw new Error("History database contains non-history tables");
    fs.chmodSync(filePath, 0o600);
    if (!existing.length) db.pragma("auto_vacuum = INCREMENTAL");
    db.pragma("journal_mode = WAL");
    ensureSqliteHistorySchema(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
