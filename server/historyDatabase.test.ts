import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { openHistoryDatabase } from "./historyDatabase";

test("history file is separate and does not modify the business file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fx-history-"));
  try {
    const businessPath = path.join(dir, "business.db");
    const business = new Database(businessPath);
    business.exec(
      "CREATE TABLE hosts(id INTEGER PRIMARY KEY,secret TEXT); INSERT INTO hosts VALUES(1,'unchanged')",
    );
    business.close();
    const before = fs.readFileSync(businessPath);
    const file = path.join(dir, "history.db");
    const db = openHistoryDatabase(file);
    assert.ok(
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE name='agent_link_latency_stats'",
        )
        .get(),
    );
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_master WHERE name='hosts'").get(),
      undefined,
    );
    db.close();
    assert.deepEqual(fs.readFileSync(businessPath), before);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.throws(() => openHistoryDatabase("relative.db"), /absolute/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
