import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { runStorageWorker } from "./storageWorker";
import { STORAGE_HISTORY_TABLES, type StorageScan } from "../shared/storage";

function insertRequired(
  db: Database.Database,
  table: string,
  overrides: Record<string, unknown> = {},
) {
  const info = db.prepare(`PRAGMA table_info("${table}")`).all() as {
    name: string;
    type: string;
    notnull: number;
    dflt_value: unknown;
  }[];
  const value: Record<string, unknown> = {};
  for (const c of info)
    if (c.name !== "id" && c.notnull && c.dflt_value === null)
      value[c.name] = /INT/i.test(c.type) ? 1 : "fixture";
  Object.assign(value, overrides);
  db.prepare(
    `INSERT INTO "${table}" (${Object.keys(value)
      .map((k) => '"' + k + '"')
      .join(",")}) VALUES (${Object.keys(value)
      .map(() => "?")
      .join(",")})`,
  ).run(...Object.values(value));
}
test("storage worker counts and clears only old allowlisted history/cache; business and latest state survive", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-storage-test-"));
  const dbPath = path.join(root, "panel.db"),
    db = new Database(dbPath);
  const now = Date.now();
  try {
    const { ensureDatabaseSchema } = await import("./dbSchema");
    await ensureDatabaseSchema(db);
    const protectedTables = [
      "users",
      "hosts",
      "forward_rules",
      "forward_groups",
      "tunnels",
      "landing_services",
      "agent_link_latest",
      "topology_segment_incidents",
      "user_traffic_counters",
      "host_traffic_counters",
      "forward_rule_traffic_counters",
      "landing_service_traffic_counters",
      "traffic_billing_configs",
      "traffic_billing_records",
      "traffic_billing_usage",
      "traffic_billing_rule_usage",
    ];
    for (const table of protectedTables)
      insertRequired(
        db,
        table,
        table === "forward_rules"
          ? { pendingDelete: 1, pendingDeleteSinceMs: now }
          : {},
      );
    const before = new Map(
      protectedTables.map((table) => [
        table,
        db.prepare(`SELECT * FROM "${table}"`).all(),
      ]),
    );
    for (const table of STORAGE_HISTORY_TABLES)
      for (let i = 0; i < 3; i++)
        insertRequired(db, table, {
          recordedAt: Math.floor(now / 1000) - (i < 2 ? 8 : 6) * 86400,
          ...(table === "agent_link_latency_stats"
            ? { edgeKey: "edge-" + i, probeRoundId: "round-" + i }
            : table === "service_health_stats"
              ? { serviceKey: "service-" + i, probeRoundId: "round-" + i }
              : table === "rule_endpoint_latency_stats"
                ? { endpointKey: "endpoint-" + i, probeRoundId: "round-" + i }
                : {}),
        });
    insertRequired(db, "ip_geo_cache", {
      address: "old",
      expiresAt: Math.floor(now / 1000) - 8 * 86400,
    });
    insertRequired(db, "ip_geo_cache", {
      address: "fresh",
      expiresAt: Math.floor(now / 1000) + 3600,
    });
    const logPath = path.join(root, "panel.jsonl");
    fs.writeFileSync(
      logPath,
      JSON.stringify({
        createdAt: new Date(now - 8 * 86400000).toISOString(),
        message: "old",
      }) +
        "\n" +
        JSON.stringify({
          createdAt: new Date(now).toISOString(),
          message: "new",
        }) +
        "\ninvalid\n",
    );
    const input = {
      projectRoot: root,
      tmpRoot: root,
      logPath,
      dbPath,
      kind: "sqlite",
      now,
      cutoff: Math.floor(now / 1000) - 7 * 86400,
    };
    const scanProgress: number[] = [];
    const scan = await runStorageWorker<StorageScan>(
      { ...input, mode: "scan" },
      (_message, _rows, _free, percent) => {
        if (percent !== undefined) scanProgress.push(percent);
      },
      30000,
    );
    assert.ok(scanProgress.includes(40) && scanProgress.includes(99));
    assert.equal(scan.database.tables.length, STORAGE_HISTORY_TABLES.length);
    assert.ok(scan.logs.expired > 0);
    assert.ok(scan.logs.unknown > 0);
    assert.equal(scan.geoCache.rows, 1);
    for (const table of scan.database.tables) {
      assert.equal(table.rows, 3);
      assert.equal(table.expiredRows, 2);
      assert.ok(table.bytes! > 0);
    }
    const cleanupProgress: number[] = [];
    const cleaned = await runStorageWorker<{ rowsDeleted: number }>(
      {
        ...input,
        mode: "cleanup",
        categories: ["history", "geoCache"],
        expectedRows: STORAGE_HISTORY_TABLES.length * 2 + 1,
      },
      (_message, _rows, _free, percent) => {
        if (percent !== undefined) cleanupProgress.push(percent);
      },
      30000,
    );
    assert.equal(cleaned.rowsDeleted, STORAGE_HISTORY_TABLES.length * 2 + 1);
    assert.ok(cleanupProgress.some((percent) => percent > 0));
    const free = await runStorageWorker<number>(
      { ...input, mode: "free" },
      () => {},
      30000,
    );
    assert.equal(typeof free, "number");
    for (const table of STORAGE_HISTORY_TABLES)
      assert.equal(
        (db.prepare(`SELECT COUNT(*) n FROM "${table}"`).get() as any).n,
        1,
      );
    const all = {
      ...input,
      retentionDays: 0,
      cutoff: Math.floor(now / 1000) + 1,
    };
    const preview = await runStorageWorker<StorageScan>(
      { ...all, mode: "scan" },
      () => {},
      30000,
    );
    assert.ok(preview.database.tables.every((t) => t.expiredRows === 1));
    const removed = await runStorageWorker<{ rowsDeleted: number }>(
      { ...all, mode: "cleanup", categories: ["history", "geoCache"] },
      () => {},
      30000,
    );
    assert.equal(removed.rowsDeleted, STORAGE_HISTORY_TABLES.length);
    for (const table of protectedTables)
      assert.deepEqual(
        db.prepare(`SELECT * FROM "${table}"`).all(),
        before.get(table),
        table + " is not cleanup data",
      );
    assert.deepEqual(db.prepare("SELECT address FROM ip_geo_cache").all(), [
      { address: "fresh" },
    ]);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("temporary cleanup requires exact ownership marker, age, private directory and dead installer; no symlink traversal", async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "forwardx-storage-temp-test-"),
  );
  const now = Date.now(),
    old = new Date(now - 8 * 86400000);
  const make = (suffix: string, pid: number, extra = false) => {
    const dir = path.join(root, "forwardx-panel-upgrade." + suffix);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(
      path.join(dir, ".forwardx-panel-upgrade.json"),
      JSON.stringify({
        appDir: root,
        pid,
        createdAt: Math.floor(old.getTime() / 1000),
      }),
    );
    fs.writeFileSync(path.join(dir, "panel.tar.gz"), "archive");
    if (extra) fs.writeFileSync(path.join(dir, "backup.db"), "protect");
    for (const name of fs.readdirSync(dir))
      fs.utimesSync(path.join(dir, name), old, old);
    fs.utimesSync(dir, old, old);
    return dir;
  };
  try {
    const eligible = make("Expired", 99999999),
      active = make("Active", process.pid),
      unknown = make("Unknown", 99999999, true);
    const external = path.join(root, "external");
    fs.mkdirSync(external);
    fs.writeFileSync(path.join(external, "keep"), "keep");
    fs.symlinkSync(external, path.join(root, "forwardx-panel-upgrade.Symlink"));
    const input = {
      projectRoot: root,
      tmpRoot: root,
      logPath: path.join(root, "missing"),
      dbPath: null,
      kind: "mysql",
      now,
      cutoff: 0,
    };
    const scan = await runStorageWorker<StorageScan>(
      { ...input, mode: "scan" },
      () => {},
      30000,
    );
    assert.equal(scan.temporary.count, 1);
    const result = await runStorageWorker<{ bytesRemoved: number }>(
      { ...input, mode: "temporary" },
      () => {},
      30000,
    );
    assert.ok(result.bytesRemoved > 0);
    assert.equal(fs.existsSync(eligible), false);
    assert.ok(fs.existsSync(active));
    assert.ok(fs.existsSync(unknown));
    assert.equal(fs.readFileSync(path.join(external, "keep"), "utf8"), "keep");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SQLite busy timeout does not delete or touch business records", async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "forwardx-storage-lock-test-"),
  );
  const dbPath = path.join(root, "panel.db"),
    db = new Database(dbPath),
    now = Date.now();
  try {
    const { ensureDatabaseSchema } = await import("./dbSchema");
    await ensureDatabaseSchema(db);
    insertRequired(db, "agent_link_latency_stats", {
      edgeKey: "edge",
      probeRoundId: "old",
      recordedAt: Math.floor(now / 1000) - 8 * 86400,
    });
    insertRequired(db, "forward_rules", {
      pendingDelete: 1,
      pendingDeleteSinceMs: now,
    });
    const rule = db.prepare("SELECT * FROM forward_rules").all();
    db.exec("BEGIN EXCLUSIVE");
    await assert.rejects(
      runStorageWorker(
        {
          projectRoot: root,
          tmpRoot: root,
          logPath: path.join(root, "none"),
          dbPath,
          kind: "sqlite",
          now,
          cutoff: Math.floor(now / 1000) - 7 * 86400,
          mode: "cleanup",
          categories: ["history"],
        },
        () => {},
        10000,
      ),
      /locked|busy/i,
    );
    db.exec("ROLLBACK");
    assert.equal(
      (
        db
          .prepare("SELECT COUNT(*) n FROM agent_link_latency_stats")
          .get() as any
      ).n,
      1,
    );
    assert.deepEqual(db.prepare("SELECT * FROM forward_rules").all(), rule);
  } finally {
    if (db.inTransaction) db.exec("ROLLBACK");
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("safe log pruning preserves malformed lines and recent diagnostics", async () => {
  const root = fs.mkdtempSync(
      path.join(os.tmpdir(), "forwardx-storage-log-test-"),
    ),
    saved = process.env.FORWARDX_LOG_DIR;
  process.env.FORWARDX_LOG_DIR = root;
  try {
    const { pruneJsonLogFile } = await import("./logFileStore");
    const file = path.join(root, "panel.jsonl"),
      now = Date.now();
    fs.writeFileSync(
      file,
      JSON.stringify({
        createdAt: new Date(now - 2 * 86400000).toISOString(),
        message: "expired",
      }) +
        "\n" +
        JSON.stringify({
          createdAt: new Date(now).toISOString(),
          message: "recent",
        }) +
        "\nnot-json\n",
    );
    await pruneJsonLogFile(file, { now, preserveInvalid: true });
    const content = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(content, /expired/);
    assert.match(content, /recent/);
    assert.match(content, /not-json/);
  } finally {
    if (saved === undefined) delete process.env.FORWARDX_LOG_DIR;
    else process.env.FORWARDX_LOG_DIR = saved;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
