import test from "node:test";
import assert from "node:assert/strict";
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test("automatic probe retention defaults to seven days and never deletes current state or configuration", async () => {
  process.env.DATABASE_TYPE = "sqlite";
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'fx-probe-retention-'));
  process.env.FORWARDX_HISTORY_DB_PATH=path.join(directory,'history.db');
  const history=await import('./historyRuntime');
  const runtime = await import("./dbRuntime");
  const { ensureDatabaseSchema } = await import("./dbSchema");
  const link = await import("./repositories/agentLinkRepository");
  const outcome = await import("./repositories/probeOutcomeRepository");
  const { pruneProbeHistory } = await import("./probeHistoryRetention");
  await runtime.connectDatabase({
    type: "sqlite",
    sqlite: { path: ":memory:" },
  });
  await ensureDatabaseSchema();
  const sqlite = runtime.getSqlite()!;
  const historical=history.historySplitEnabled()?history.getHistoryConnection():sqlite;
  const now = Math.floor(Date.now() / 1000);
  const insert = (table: string, values: Record<string, unknown>) => {
    const sqlite=table==='agent_link_latest'?runtime.getSqlite()!:historical;
    const required = sqlite.prepare(`PRAGMA table_info("${table}")`).all() as {
      name: string;
      type: string;
      notnull: number;
      dflt_value: unknown;
    }[];
    const row: Record<string, unknown> = {};
    for (const c of required)
      if (c.name !== "id" && c.notnull && c.dflt_value === null)
        row[c.name] = /INT/i.test(c.type) ? 1 : "fixture";
    Object.assign(row, values);
    sqlite
      .prepare(
        `INSERT INTO "${table}" (${Object.keys(row)
          .map((k) => '"' + k + '"')
          .join(",")}) VALUES (${Object.keys(row)
          .map(() => "?")
          .join(",")})`,
      )
      .run(...Object.values(row));
  };
  for (const table of [
    "agent_link_latency_stats",
    "service_health_stats",
    "rule_endpoint_latency_stats",
  ])
    for (const days of [8, 6])
      insert(table, {
        recordedAt: now - days * 86400,
        probeRoundId: "round-" + days,
      });
  insert("agent_link_latest", { recordedAt: now - 40 * 86400 });
  await link.cleanOldAgentLinkStats();
  await outcome.cleanOldProbeOutcomeStats();
  for (const table of [
    "agent_link_latency_stats",
    "service_health_stats",
    "rule_endpoint_latency_stats",
  ])
    assert.deepEqual(
      historical.prepare(`SELECT recordedAt FROM "${table}"`).all(),
      [{ recordedAt: now - 6 * 86400 }],
    );
  assert.equal(
    (sqlite.prepare("SELECT COUNT(*) n FROM agent_link_latest").get() as any).n,
    1,
  );
  await assert.rejects(
    pruneProbeHistory("hosts" as any, new Date()),
    /Not a probe history table/,
  );
  history.closeHistoryDatabase();
  await runtime.closeDatabase();
  fs.rmSync(directory,{recursive:true,force:true});
});
