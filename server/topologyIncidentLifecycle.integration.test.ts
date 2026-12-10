import test from "node:test";
import assert from "node:assert/strict";

test("deleted targets and retired edges close incidents without inventing recovery, shared edges remain active", async () => {
  process.env.DATABASE_TYPE = "sqlite";
  const runtime = await import("./dbRuntime");
  const { ensureDatabaseSchema } = await import("./dbSchema");
  const db = await import("./db");
  const lifecycle = await import("./topologyIncidentLifecycle");
  const { hostsRouter } = await import("./routers/hosts");
  await runtime.connectDatabase({
    type: "sqlite",
    sqlite: { path: ":memory:" },
  });
  await ensureDatabaseSchema();
  const put = (table: string, row: Record<string, unknown>) =>
    runtime.executeRaw(
      `INSERT INTO "${table}" (${Object.keys(row)
        .map((k) => '"' + k + '"')
        .join(",")}) VALUES (${Object.keys(row)
        .map(() => "?")
        .join(",")})`,
      Object.values(row),
    );
  await put("users", {
    id: 1,
    username: "admin",
    password: "x",
    role: "admin",
  });
  for (const id of [1, 2, 3, 4])
    await db.createHost({
      id,
      userId: 1,
      name: "host-" + id,
      ip: id === 1 ? "155.103.50.67" : "10.0.0." + id,
      agentToken: "test-" + id,
      isOnline: id !== 4,
    } as any);
  const service = await db.createLandingService({
    hostId: 1,
    userId: 1,
    name: "deleted-SS",
    protocol: "ss",
    method: "aes-256-gcm",
    password: "test-password",
    port: 31001,
    endpoint: "155.103.50.67",
    isEnabled: true,
    status: "running",
  });
  for (const id of [11, 12, 13])
    await db.createForwardRule({
      id,
      userId: 1,
      hostId: 2,
      name: "rule-" + id,
      forwardType: "iptables",
      sourcePort: 40000 + id,
      protocol: "tcp",
      targetIp: id === 13 ? "155.103.50.67" : "10.0.0.3",
      targetPort: 31001,
      isEnabled: true,
      isRunning: true,
      ...(id === 13 ? { targetLandingServiceId: service } : {}),
    } as any);
  const time = Date.now();
  const incident = async (
    ruleId: number,
    targetHostId: number | null,
    targetAddress: string,
    key: string,
  ) => {
    const sample = {
      ruleId,
      userId: 1,
      sourceHostId: 2,
      sourceName: "source",
      targetHostId,
      targetName: targetAddress,
      targetAddress,
      segmentKey: key,
      targetPort: 0,
      method: "ping" as const,
      isTimeout: true,
      latencyMs: null,
      probeCount: 1,
      probeSuccesses: 0,
    };
    await db.recordTopologySegmentLatency([
      { ...sample, recordedAt: new Date(time - 40000) },
    ]);
    await db.updateTopologySegmentIncidents([
      { ...sample, recordedAt: new Date(time - 40000) },
    ]);
    await db.updateTopologySegmentIncidents([
      { ...sample, recordedAt: new Date(time - 20000) },
    ]);
    return sample;
  };
  await incident(11, 3, "10.0.0.3", "shared");
  await db.recordTopologySegmentLatency([
    {
      ruleId: 12,
      sourceHostId: 2,
      targetHostId: 3,
      targetAddress: "10.0.0.3",
      targetPort: 0,
      segmentKey: "shared",
      method: "ping",
      isTimeout: true,
      latencyMs: null,
    },
  ]);
  await db.markForwardRulePendingDelete(11, { fenceStaleRemoval: true });
  await lifecycle.closeRetiredRuleIncidents([11]);
  let [shared] = await runtime.queryRaw<any>(
    "SELECT * FROM topology_segment_incidents WHERE segmentKey='shared'",
  );
  assert.equal(
    shared.closedAt,
    null,
    "surviving rule keeps physical edge outage open",
  );
  await db.markForwardRulePendingDelete(12, { fenceStaleRemoval: true });
  await lifecycle.closeRetiredRuleIncidents([12]);
  [shared] = await runtime.queryRaw<any>(
    "SELECT * FROM topology_segment_incidents WHERE segmentKey='shared'",
  );
  assert.ok(shared.closedAt);
  assert.equal(shared.closeReason, "link-removed");
  assert.equal(shared.recoveredAt, null);
  const deletedSample = await incident(13, 1, "155.103.50.67", "deleted-node");
  const admin = hostsRouter.createCaller({
    req: { headers: {} },
    res: {},
    user: { id: 1, role: "admin" },
  } as any);
  await admin.forceDelete({ id: 1, acknowledgeOfflineRisk: true });
  const logs = await db.getTopologyBlockLogs({ userId: 1 });
  const ended = logs.find(
    (row) => row.type === "closed" && row.targetAddress === "155.103.50.67",
  );
  assert.ok(ended?.closedAt);
  assert.equal(ended.closeReason, "target-deleted");
  assert.equal(ended.recoveredAt, null);
  assert.equal(
    logs.some((row) => row.type === "recovered"),
    false,
    "no fake recovery log or notification transition",
  );
  const before = (
    await runtime.queryRaw<any>(
      "SELECT COUNT(*) AS n FROM topology_segment_incidents",
    )
  )[0].n;
  assert.deepEqual(
    await db.updateTopologySegmentIncidents([
      { ...deletedSample, recordedAt: new Date(time - 10000) },
    ]),
    [],
  );
  assert.equal(
    (
      await runtime.queryRaw<any>(
        "SELECT COUNT(*) AS n FROM topology_segment_incidents",
      )
    )[0].n,
    before,
    "late pre-deletion samples must not reopen incident",
  );
  // Older panel removed a target without closing the incident; no rule snapshot
  // is required to recognize a missing, explicitly identified managed host.
  await incident(99, 999, "203.0.113.99", "historical-orphan");
  await incident(97, null, "155.103.50.68", "historical-no-host-id");
  await db.createForwardRule({
    id: 98,
    userId: 1,
    hostId: 2,
    name: "offline target",
    sourcePort: 41098,
    forwardType: "iptables",
    protocol: "tcp",
    targetIp: "10.0.0.4",
    targetPort: 31001,
    isEnabled: true,
  } as any);
  await incident(98, 4, "10.0.0.4", "offline-not-deleted");
  await lifecycle.reconcileOrphanedTopologyIncidents();
  const history = (await db.getTopologyBlockLogs({ userId: 1 })).find(
    (row) => row.type === "closed" && row.targetAddress === "203.0.113.99",
  );
  assert.ok(history?.closedAt);
  assert.equal(history.recoveredAt, null);
  const noHostId = (await db.getTopologyBlockLogs({ userId: 1 })).find(
    (row) => row.type === "closed" && row.targetAddress === "155.103.50.68",
  );
  assert.equal(
    noHostId?.closeReason,
    "link-removed",
    "orphaned old rule snapshots also close address-only incidents",
  );
  const historicalTime = history.closedAt.getTime();
  await lifecycle.reconcileOrphanedTopologyIncidents(new Date(time + 60000));
  const historyAgain = (await db.getTopologyBlockLogs({ userId: 1 })).find(
    (row) => row.id === history.id,
  );
  assert.equal(
    historyAgain?.closedAt?.getTime(),
    historicalTime,
    "closure time stays frozen",
  );
  const [offline] = await runtime.queryRaw<any>(
    "SELECT * FROM topology_segment_incidents WHERE segmentKey='offline-not-deleted'",
  );
  assert.equal(offline.closedAt, null, "offline is not resource deletion");
  await assert.rejects(
    runtime.withDatabaseTransaction(async () => {
      await lifecycle.closeDeletedHostIncidents(4);
      throw new Error("rollback");
    }),
    /rollback/,
  );
  assert.equal(
    (
      await runtime.queryRaw<any>(
        "SELECT closedAt FROM topology_segment_incidents WHERE segmentKey='offline-not-deleted'",
      )
    )[0].closedAt,
    null,
  );
  await runtime.closeDatabase();
});
