import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("seven-day latency history retains older-than-three-day rows and returns more than 2880 points", async () => {
  process.env.DATABASE_TYPE = "sqlite";
  const runtime = await import("./dbRuntime");
  const { ensureDatabaseSchema } = await import("./dbSchema");
  const metrics = await import("./repositories/metricsRepository");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-seven-day-latency-"));
  process.env.FORWARDX_HISTORY_DB_PATH=path.join(directory,'probe-history.db');
  const history=await import('./historyRuntime');
  try {
    await runtime.connectDatabase({ type: "sqlite", sqlite: { path: path.join(directory, "history.db") } });
    await ensureDatabaseSchema();
    const now = Math.floor(Date.now() / 1000);
    await runtime.withSqliteExclusive((business) => {
      const sqlite=history.historySplitEnabled()?history.getHistoryConnection():business;
      const rule = sqlite.prepare(`INSERT INTO tcping_stats (ruleId, hostId, latencyMs, isTimeout, recordedAt) VALUES (99, 1, 42, 0, ?)`);
      const group = sqlite.prepare(`INSERT INTO forward_group_latency_stats (groupId, latencyMs, isTimeout, recordedAt) VALUES (99, 42, 0, ?)`);
      const tunnel = sqlite.prepare(`INSERT INTO tunnel_latency_stats (tunnelId, latencyMs, isTimeout, recordedAt) VALUES (99, 42, 0, ?)`);
      const fullChain = sqlite.prepare(`INSERT INTO full_chain_latency_stats (chainId, latencyMs, isTimeout, recordedAt) VALUES (99, 42, 0, ?)`);
      sqlite.transaction(() => {
        for (let i = 0; i < 3100; i++) {
          const at = now - 4 * 24 * 3600 + i * 60;
          rule.run(at);
          group.run(at);
        }
        for (const insert of [rule, group, tunnel, fullChain]) {
          insert.run(now - 6 * 24 * 3600);
          insert.run(now - 8 * 24 * 3600);
        }
      })();
    });

    await metrics.cleanOldTcpingStats();
    await metrics.cleanOldTunnelLatencyStats();
    await metrics.cleanOldFullChainLatencyStats();
    const since = new Date((now - 7 * 24 * 3600) * 1000);
    assert.equal((await metrics.getTcpingSeriesByRule(99, { since })).length, 3101);
    assert.equal((await metrics.getForwardGroupLatencySeries(99, { since })).length, 3101);
    for (const table of ["tcping_stats", "forward_group_latency_stats", "tunnel_latency_stats", "full_chain_latency_stats"]) {
      const rows = await history.queryHistoryRaw<{ recordedAt: number }>(`SELECT recordedAt FROM "${table}" WHERE recordedAt <= ? ORDER BY recordedAt`, [now - 6 * 24 * 3600]);
      assert.deepEqual(rows.map((row) => Number(row.recordedAt)), [now - 6 * 24 * 3600], table);
    }
  } finally {
    history.closeHistoryDatabase();
    await runtime.closeDatabase();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
