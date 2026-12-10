import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { HistoryStore } from "./historyStore";
import { openHistoryDatabase } from "./historyDatabase";

function fixture(work: (store: HistoryStore, file: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fx-history-store-"));
  const file = path.join(dir, "history.db");
  const store = new HistoryStore(file);
  try {
    work(store, file);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const sample = (round: string) => ({
  edgeKey: "1:2",
  sourceHostId: 1,
  targetHostId: 2,
  targetAddress: "example.com",
  targetPort: 443,
  transport: "tcp",
  probeRoundId: round,
  isTimeout: false,
  recordedAt: new Date(),
  latencyMs: 10,
});

test("history samples survive reopen, normalize dates/booleans and deduplicate round IDs", () =>
  fixture((store, file) => {
    const row = sample("round-1");
    assert.equal(store.insert("agent_link_latency_stats", [row, row]), 1);
    const rows = store.query("agent_link_latency_stats", {
      equals: { edgeKey: "1:2" },
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].isTimeout, 0);
    assert.equal(
      rows[0].recordedAt,
      Math.floor(row.recordedAt.getTime() / 1000),
    );
    assert.equal(
      store.query("agent_link_latency_stats", { equals: { edgeKey: "other" } })
        .length,
      0,
    );
    const other = new HistoryStore(file);
    try {
      assert.equal(other.query("agent_link_latency_stats").length, 1);
    } finally {
      other.close();
    }
  }));

test("history API rejects business tables, unknown columns and invalid timestamps; batches roll back", () =>
  fixture((store) => {
    assert.throws(() => store.query("hosts" as any), /Not a disposable/);
    assert.throws(
      () => store.insert("tcping_stats", [{ secret: "x" }]),
      /Unknown history column/,
    );
    assert.throws(
      () => store.insert("tcping_stats", [{ id: 1, ruleId: 1, hostId: 1 }]),
      /generated IDs/,
    );
    assert.throws(
      () => store.query("tcping_stats", { since: new Date(NaN) }),
      /Invalid history timestamp/,
    );
    assert.throws(
      () =>
        store.insert("tcping_stats", [
          { ruleId: 1, hostId: 1 },
          { ruleId: 1, hostId: null },
        ]),
      /NOT NULL/,
    );
    assert.equal(store.query("tcping_stats").length, 0);
    assert.throws(() => store.query("tcping_stats", { limit: 10001 }), /limit/);
  }));

test("history retention preserves seven days and deletes only a bounded batch", () =>
  fixture((store) => {
    const old = new Date(Date.now() - 9 * 86400000);
    store.insert("tcping_stats", [
      { ruleId: 1, hostId: 1, recordedAt: old },
      { ruleId: 1, hostId: 1, recordedAt: old },
      { ruleId: 1, hostId: 1, recordedAt: new Date() },
    ]);
    assert.throws(() => store.prune("tcping_stats", new Date()), /seven days/);
    const cutoff = new Date(Date.now() - 8 * 86400000);
    assert.equal(store.prune("tcping_stats", cutoff, 1), 1);
    assert.equal(store.query("tcping_stats").length, 2);
    assert.equal(store.prune("tcping_stats", cutoff, 500), 1);
    assert.equal(store.query("tcping_stats").length, 1);
    assert.equal(store.reclaim().supported, true);
  }));

test("incremental reclaim and safe checkpoint return deleted history space to the filesystem", () =>
  fixture((store) => {
    const old = new Date(Date.now() - 9 * 86400000);
    const rows = Array.from({ length: 800 }, (_, i) => ({
      ...sample("old-" + i),
      recordedAt: old,
      errorMessage: "x".repeat(8192),
    }));
    store.insert("agent_link_latency_stats", rows);
    store.insert("agent_link_latency_stats", [sample("recent")]);
    assert.equal(store.checkpoint().busy, false);
    const before = store.status();
    assert.ok(before.bytes > 4 * 1024 * 1024);
    assert.equal(
      store.prune(
        "agent_link_latency_stats",
        new Date(Date.now() - 8 * 86400000),
        1000,
      ),
      800,
    );
    assert.ok(store.status().freeBytes > 4 * 1024 * 1024);
    const reclaimed = store.reclaim(4096);
    assert.ok(reclaimed.pagesReclaimed > 100);
    assert.equal(store.checkpoint().busy, false);
    const after = store.status();
    assert.ok(after.bytes < before.bytes - 4 * 1024 * 1024);
    assert.equal(store.query("agent_link_latency_stats").length, 1);
    assert.equal(after.journalBytes, 0);
  }));

test("opening history rejects a business database without changing its bytes or permissions", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fx-history-guard-"));
  const file = path.join(dir, "business.db");
  try {
    const db = new Database(file);
    db.exec("CREATE TABLE hosts(id INTEGER)");
    db.close();
    fs.chmodSync(file, 0o640);
    const before = fs.readFileSync(file);
    assert.throws(() => openHistoryDatabase(file), /non-history tables/);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    const link = path.join(dir, "link.db");
    fs.symlinkSync(file, link);
    assert.throws(() => openHistoryDatabase(link), /symbolic link/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
