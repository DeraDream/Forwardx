import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { ensureSqliteHistorySchema } from "./dbSchema";
import { STORAGE_HISTORY_TABLES } from "../shared/storage";

test("history schema creates only disposable history tables and preserves uniqueness on repeated startup", () => {
  const db = new Database(":memory:");
  try {
    ensureSqliteHistorySchema(db);
    ensureSqliteHistorySchema(db);
    const names: string[] = (
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as { name: string }[]
    ).map((row) => row.name);
    assert.deepEqual(names, [...STORAGE_HISTORY_TABLES].sort());
    for (const table of [
      "hosts",
      "forward_rules",
      "users",
      "traffic_billing_records",
      "agent_link_latest",
    ])
      assert.ok(!(names as string[]).includes(table));
    const indexes = db
      .prepare("PRAGMA index_list(agent_link_latency_stats)")
      .all() as { unique: number }[];
    assert.equal(indexes.filter((index) => index.unique).length, 1);
  } finally {
    db.close();
  }
});
