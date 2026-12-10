import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";

test("cascaded saved-reference listeners dispatch to both Agent flavors and require fresh removal receipts", async () => {
  process.env.DATABASE_TYPE = "sqlite";
  const runtime = await import("./dbRuntime");
  const db = await import("./db");
  const { ensureDatabaseSchema } = await import("./dbSchema");
  const { hostsRouter } = await import("./routers/hosts");
  const { registerAgentHeartbeatRoute } = await import("./agentHeartbeatRoute");
  const { registerAgentStatusRoutes } = await import("./agentStatusRoutes");
  await runtime.connectDatabase({
    type: "sqlite",
    sqlite: { path: ":memory:" },
  });
  await ensureDatabaseSchema();
  const put = (table: string, values: Record<string, unknown>) =>
    runtime.executeRaw(
      `INSERT INTO "${table}" (${Object.keys(values)
        .map((k) => '"' + k + '"')
        .join(",")}) VALUES (${Object.keys(values)
        .map(() => "?")
        .join(",")})`,
      Object.values(values),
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
      name: "host-" + id,
      ip: "10.0.0." + id,
      userId: 1,
      agentToken: "test-" + id,
      isOnline: id !== 1,
      lastHeartbeat: new Date(),
    } as any);
  const service = await db.createLandingService({
    hostId: 1,
    userId: 1,
    name: "landing",
    protocol: "ss",
    method: "aes-256-gcm",
    password: "test-password",
    port: 31001,
    endpoint: "10.0.0.1",
    isEnabled: true,
    status: "running",
  });
  const listeners = [
    {
      id: 11,
      hostId: 2,
      targetLandingServiceId: service,
      targetIp: "10.0.0.1",
      targetPort: 31001,
    },
    {
      id: 12,
      hostId: 3,
      targetRuleId: 11,
      targetIp: "10.0.0.2",
      targetPort: 40011,
    },
    {
      id: 13,
      hostId: 4,
      targetRuleId: 12,
      targetIp: "10.0.0.3",
      targetPort: 40012,
    },
  ];
  for (const r of listeners)
    await put("forward_rules", {
      ...r,
      name: "rule-" + r.id,
      sourcePort: 40000 + r.id,
      forwardType: "iptables",
      protocol: "both",
      userId: 1,
      isEnabled: true,
      isRunning: true,
    });
  const admin = hostsRouter.createCaller({
    req: { headers: {} },
    res: {},
    user: { id: 1, role: "admin" },
  } as any);
  const impact = await admin.deleteImpact({ id: 1 });
  assert.deepEqual(
    impact.landingReferences.map((r) => r.id).sort(),
    [11, 12, 13],
  );
  await admin.forceDelete({ id: 1, acknowledgeOfflineRisk: true });
  await db.purgeSettledPendingForwardRuleDeletes();
  const app = express()
    .use(express.json())
    .use((req, _res, next) => {
      (req as any).agentToken = String(req.headers.authorization || "").replace(
        /^Bearer /,
        "",
      );
      next();
    });
  registerAgentHeartbeatRoute(app);
  registerAgentStatusRoutes(app);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const post = async (host: number, path: string, payload: object) => {
      const res = await fetch(base + "/api/agent/" + path, {
        method: "POST",
        headers: {
          authorization: `Bearer test-${host}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      return body;
    };
    for (const r of listeners) {
      const before = await db.getForwardRuleById(r.id);
      assert.ok(before?.pendingDelete);
      assert.ok(Number(before.pendingDeleteSinceMs) > 0);
      const response = await post(r.hostId, "heartbeat", {
        agentVersion:
          r.hostId === 3 ? "2.2.258-iptables-only.1.0.14" : "2.2.258",
        agentBootId: "cascade-" + r.hostId,
        forceReconcile: true,
        localState: {
          rules: [
            {
              ruleId: r.id,
              port: 40000 + r.id,
              forwardType: "iptables",
              protocol: "both",
              targetIp: r.targetIp,
              targetPort: r.targetPort,
              ready: true,
            },
          ],
          services: [],
          tunnels: [],
        },
      });
      const action = (
        response.desiredState?.actions ||
        response.actions ||
        []
      ).find((a: any) => a.ruleId === r.id && a.op === "remove");
      assert.ok(action, `missing cascade removal for ${r.id}`);
      assert.equal(action.sourcePort, 40000 + r.id);
      assert.ok(action.commands.length > 0);
      const receipt = {
        ruleId: r.id,
        sourcePort: action.sourcePort,
        forwardType: "iptables",
        protocol: "both",
        actionOp: "remove",
        actionSucceeded: true,
        isRunning: false,
      };
      await post(r.hostId, "rule-status", {
        ...receipt,
        issuedAt: Number(before.pendingDeleteSinceMs) - 1,
      });
      assert.ok(
        await db.getForwardRuleById(r.id),
        "stale receipt must not free listener",
      );
      await post(r.hostId, "rule-status", {
        ...receipt,
        issuedAt: action.issuedAt,
      });
      assert.equal(await db.getForwardRuleById(r.id), undefined);
    }
  } finally {
    server.close();
    server.closeAllConnections();
    await runtime.closeDatabase();
  }
});
