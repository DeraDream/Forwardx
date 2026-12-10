import type Database from "better-sqlite3";
import fs from "node:fs";
import { STORAGE_HISTORY_TABLES } from "../shared/storage";
import { openHistoryDatabase } from "./historyDatabase";

export type HistoryTable = (typeof STORAGE_HISTORY_TABLES)[number];
type Value = string | number | boolean | Date | null;
type Row = Record<string, Value>;
const allowed = new Set<string>(STORAGE_HISTORY_TABLES);
const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;
function parameter(value: Value) {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime()))
      throw new Error("Invalid history timestamp");
    return Math.floor(value.getTime() / 1000);
  }
  return typeof value === "boolean" ? Number(value) : value;
}

/** Strict table/column boundary for disposable data. No business connection is
 * accepted, and no arbitrary SQL is exposed to callers. Lifecycle is explicit. */
export class HistoryStore {
  private readonly db: Database.Database;
  private readonly columns = new Map<string, Set<string>>();
  constructor(readonly filePath: string) {
    this.db = openHistoryDatabase(filePath);
  }
  private table(table: HistoryTable) {
    if (!allowed.has(table)) throw new Error("Not a disposable history table");
    let columns = this.columns.get(table);
    if (!columns) {
      columns = new Set(
        (
          this.db.prepare(`PRAGMA table_info(${identifier(table)})`).all() as {
            name: string;
          }[]
        ).map((row) => row.name),
      );
      this.columns.set(table, columns);
    }
    return columns;
  }
  private validate(table: HistoryTable, row: Row) {
    const columns = this.table(table);
    for (const key of Object.keys(row))
      if (!columns.has(key)) throw new Error(`Unknown history column: ${key}`);
  }
  insert(table: HistoryTable, rows: Row[]): number {
    this.table(table);
    if (rows.length > 1000) throw new Error("History batch exceeds 1000 rows");
    // Validate all inputs before beginning the batch.
    for (const row of rows) {
      this.validate(table, row);
      if (!Object.keys(row).length || "id" in row)
        throw new Error("History rows must be nonempty and use generated IDs");
    }
    return this.db.transaction(() => {
      let changes = 0;
      for (const row of rows) {
        const keys = Object.keys(row);
        changes += this.db
          .prepare(
            `INSERT INTO ${identifier(table)} (${keys.map(identifier).join(",")}) VALUES (${keys.map(() => "?").join(",")}) ON CONFLICT DO NOTHING`,
          )
          .run(...keys.map((key) => parameter(row[key]))).changes;
      }
      return changes;
    })();
  }
  query(
    table: HistoryTable,
    options: { equals?: Row; since?: Date; until?: Date; limit?: number } = {},
  ) {
    const equals = options.equals || {};
    this.validate(table, equals);
    const limit = options.limit ?? 500;
    if (!Number.isInteger(limit) || limit < 1 || limit > 10000)
      throw new Error("History query limit must be 1–10000");
    const clauses: string[] = [];
    const values: (string | number | null)[] = [];
    for (const [key, value] of Object.entries(equals)) {
      if (value === null) clauses.push(`${identifier(key)} IS NULL`);
      else {
        clauses.push(`${identifier(key)} = ?`);
        values.push(parameter(value));
      }
    }
    for (const [value, comparison] of [
      [options.since, ">="],
      [options.until, "<"],
    ] as const) {
      if (value) {
        clauses.push(`"recordedAt" ${comparison} ?`);
        values.push(parameter(value));
      }
    }
    return this.db
      .prepare(
        `SELECT * FROM ${identifier(table)} ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""} ORDER BY "recordedAt" DESC, "id" DESC LIMIT ?`,
      )
      .all(...values, limit) as Record<string, unknown>[];
  }
  /** One bounded batch, so callers can yield and check maintenance cancellation.
   * A strict seven-day floor prevents a cleanup request from deleting recent data. */
  prune(table: HistoryTable, cutoff: Date, batchSize = 500) {
    this.table(table);
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000)
      throw new Error("Invalid history cleanup batch size");
    if (
      !Number.isFinite(cutoff.getTime()) ||
      cutoff.getTime() > Date.now() - 7 * 86400000
    )
      throw new Error("History cleanup must preserve seven days");
    return this.db
      .prepare(
        `DELETE FROM ${identifier(table)} WHERE "id" IN (SELECT "id" FROM ${identifier(table)} WHERE "recordedAt" < ? ORDER BY "recordedAt", "id" LIMIT ?)`,
      )
      .run(parameter(cutoff), batchSize).changes;
  }
  /** Bounded incremental reclaim; only databases created with incremental
   * vacuum can reclaim this way. Never perform a full online rebuild here. */
  status() {
    const pageSize = Number(this.db.pragma("page_size", { simple: true }));
    const pages = Number(this.db.pragma("page_count", { simple: true }));
    const freePages = Number(
      this.db.pragma("freelist_count", { simple: true }),
    );
    let journalBytes = 0;
    try {
      journalBytes = fs.statSync(this.filePath + "-wal").size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return {
      bytes: fs.statSync(this.filePath).size,
      pageBytes: pages * pageSize,
      freeBytes: freePages * pageSize,
      journalBytes,
      incrementalReclaim:
        Number(this.db.pragma("auto_vacuum", { simple: true })) === 2,
    };
  }
  /** SQLite itself manages its journal; never unlink journal/shared-memory
   * files. A busy reader is reported rather than forced off its connection. */
  checkpoint() {
    const row = (
      this.db.pragma("wal_checkpoint(TRUNCATE)") as {
        busy: number;
        log: number;
        checkpointed: number;
      }[]
    )[0];
    return {
      busy: row.busy !== 0,
      frames: row.log,
      checkpointed: row.checkpointed,
    };
  }
  reclaim(pages = 256) {
    if (!Number.isInteger(pages) || pages < 1 || pages > 4096)
      throw new Error("Invalid reclaim page budget");
    const mode = Number(this.db.pragma("auto_vacuum", { simple: true }));
    if (mode !== 2) return { supported: false, pagesReclaimed: 0 };
    const before = Number(this.db.pragma("page_count", { simple: true }));
    // exec steps the pragma to completion even on SQLite versions where
    // incremental vacuum yields no result columns.
    this.db.exec(`PRAGMA incremental_vacuum(${pages})`);
    const after = Number(this.db.pragma("page_count", { simple: true }));
    return { supported: true, pagesReclaimed: Math.max(0, before - after) };
  }
  close() {
    this.db.close();
  }
}
