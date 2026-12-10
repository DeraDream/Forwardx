import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";

test("forced deletion retains tombstones across startup and dispatches removal to both Agent flavors", async () => {
  process.env.DATABASE_TYPE = "sqlite";
  const runtime = await import("./dbRuntime");
  const { ensureDatabaseSchema } = await import("./dbSchema");
  const db = await import("./db");
  const { hostsRouter } = await import("./routers/hosts");
  const { registerAgentHeartbeatRoute } = await import("./agentHeartbeatRoute");
  const { registerAgentStatusRoutes } = await import("./agentStatusRoutes");
  await runtime.connectDatabase({
    type: "sqlite",
    sqlite: { path: ":memory:" },
  });
  await ensureDatabaseSchema();
  const put = (table: string, columns: string[], values: unknown[]) =>
    runtime.executeRaw(
      `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(",")}) VALUES (${values.map(() => "?").join(",")})`,
      values,
    );
  await put(
    "users",
    ["id", "username", "password", "role"],
    [1, "admin", "x", "admin"],
  );
  for (const id of [1, 2, 3])
    await put(
      "hosts",
      ["id", "name", "ip", "userId", "agentToken", "isOnline"],
      [id, `host-${id}`, `10.0.0.${id}`, 1, `test-${id}`, id !== 1],
    );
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
  } as any);
  for (const id of [2, 3])
    await put(
      "forward_rules",
      [
        "id",
        "hostId",
        "name",
        "forwardType",
        "protocol",
        "sourcePort",
        "targetIp",
        "targetPort",
        "targetLandingServiceId",
        "userId",
        "isEnabled",
        "isRunning",
      ],
      [
        id,
        id,
        `entry-${id}`,
        "iptables",
        "tcp",
        40297,
        "10.0.0.1",
        31001,
        service,
        1,
        1,
        1,
      ],
    );
  const admin = hostsRouter.createCaller({
    req: { headers: {} },
    res: {},
    user: { id: 1, role: "admin" },
  } as any);
  await admin.forceDelete({ id: 1, acknowledgeOfflineRisk: true });
  for (const id of [2, 3]) {
    const rule = await db.getForwardRuleById(id);
    assert.equal(rule?.isRunning, true);
    assert.ok(Number(rule?.pendingDeleteSinceMs) > 0);
  }
  // Existing installations may already have old stopped-but-unconfirmed
  // tombstones; preserve those too, before the Agent reconnects.
  await db.updateForwardRule(3, { isRunning: false });
  await db.purgeSettledPendingForwardRuleDeletes();
  assert.ok(await db.getForwardRuleById(3));
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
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
    const removals = new Map<number, any>();
    for (const id of [2, 3]) {
      const response = await fetch(base + "/api/agent/heartbeat", {
        method: "POST",
        headers: {
          authorization: `Bearer test-${id}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          forceReconcile: true,
          agentBootId: `test-${id}`,
          agentVersion: id === 2 ? "2.2.258" : "2.2.258-iptables-only.1.0.14",
          localState: {
            rules: [
              {
                ruleId: id,
                port: 40297,
                forwardType: "iptables",
                protocol: "tcp",
                targetIp: "10.0.0.1",
                targetPort: 31001,
                ready: true,
              },
            ],
            services: [],
            tunnels: [],
          },
        }),
      });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      const actions = body.desiredState?.actions || body.actions || [];
      console.log(
        "REPRO dispatch",
        JSON.stringify({
          host: id,
          flavor: id === 2 ? "standard" : "iptables-only",
          removeRules: actions
            .filter((a: any) => a.op === "remove")
            .map((a: any) => a.ruleId),
        }),
      );
      const removal = actions.find(
        (a: any) => a.ruleId === id && a.op === "remove",
      );
      assert.ok(removal, `host ${id} must receive explicit removal`);
      removals.set(id, removal);
    }
    // A panel restart must not erase an unacknowledged remote removal.
    await db.purgeSettledPendingForwardRuleDeletes();
    const lost = [];
    for (const id of [2, 3])
      if (!(await db.getForwardRuleById(id))) lost.push(id);
    console.log(
      "REPRO startup GC lost unacknowledged rules",
      JSON.stringify(lost),
    );
    assert.deepEqual(
      lost,
      [],
      "startup GC must not erase unacknowledged removals for either Agent flavor",
    );
    for (const [id, action] of removals) {
      const send = async (issuedAt: number) => {
        const res = await fetch(base + "/api/agent/rule-status", {
          method: "POST",
          headers: {
            authorization: `Bearer test-${id}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            ruleId: id,
            sourcePort: 40297,
            protocol: "tcp",
            forwardType: "iptables",
            actionOp: "remove",
            actionSucceeded: true,
            isRunning: false,
            issuedAt,
          }),
        });
        assert.equal(res.status, 200);
        return res.json();
      };
      const fence = Number(
        (await db.getForwardRuleById(id))?.pendingDeleteSinceMs,
      );
      await send(fence - 1);
      assert.ok(
        await db.getForwardRuleById(id),
        "old receipt must not confirm new deletion",
      );
      await send(action.issuedAt);
      assert.equal(
        await db.getForwardRuleById(id),
        undefined,
        "fresh removal ACK must finalize deletion",
      );
    }
  } finally {
    server.close();
    server.closeAllConnections();
    await runtime.closeDatabase();
  }
});
