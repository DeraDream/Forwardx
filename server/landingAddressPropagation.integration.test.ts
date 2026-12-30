import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import express from "express";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("landing endpoint updates reach direct rules, group children and chain Agents", async t => {
  const dir = await mkdtemp(join(tmpdir(), "forwardx-landing-target-"));
  process.env.DATABASE_TYPE = "sqlite";
  process.env.SQLITE_PATH = join(dir, "panel.db");
  process.env.FORWARDX_LOG_DIR = join(dir, "logs");
  const runtime = await import("./dbRuntime");
  t.after(async () => { await runtime.closeDatabase(); await (await import("./logFileStore")).flushJsonLogWrites(); await rm(dir, { recursive: true, force: true }); });
  await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.SQLITE_PATH } });
  await (await import("./dbSchema")).ensureDatabaseSchema();
  const db = await import("./db");
  const { landingRouter } = await import("./routers/landing");
  const { rulesRouter } = await import("./routers/rules");
  const { forwardGroupsRouter } = await import("./routers/forwardGroups");
  const { refreshHostAddressRuntime } = await import("./hostAddressRuntime");
  const { registerAgentEventClient } = await import("./agentEvents");
  const ctx = { req: { headers: {} }, res: { clearCookie() {} }, user: { id: 1, role: "admin", accountEnabled: true }, authSession: null, authFailureReason: null } as any;
  const landing = landingRouter.createCaller(ctx), rules = rulesRouter.createCaller(ctx), groups = forwardGroupsRouter.createCaller(ctx);
  const insert = runtime.insertAndGetId;
  await insert("users", { id: 1, username: "admin", password: "fixture", role: "admin" });
  for (const id of [11, 12, 13, 14, 15]) await insert("hosts", { id, name: `host-${id}`, ip: `192.0.2.${id}`, ipv4: `192.0.2.${id}`, hostType: "slave", userId: 1, agentToken: `test-${id}`, agentVersion: "2.2.259", isOnline: true, lastHeartbeat: new Date() });
  const service = { hostId: 15, userId: 1, name: "landing", protocol: "ss" as const, method: "aes-256-gcm" as const, password: "test-password", port: 41716, endpoint: "198.51.100.1", latencyTargetHost: "example.com", latencyTargetPort: 443, isEnabled: true, status: "running" };
  const serviceId = await insert("landing_services", service);
  const member = (hostId: number, priority: number) => ({ memberType: "host" as const, hostId, priority });
  const entry = await groups.create({ name: "entry", groupMode: "entry", groupType: "host", domain: "entry.example.test", ddnsAutoResolveEnabled: false, members: [member(11, 0)] });
  const chain = await groups.create({ name: "chain", groupMode: "chain", groupType: "host", entryGroupId: entry.id, members: [member(12, 0), member(13, 1)] });
  const portGroup = await groups.create({ name: "port", groupMode: "port", groupType: "host", members: [member(14, 0)] });
  const base = { protocol: "both" as const, targetLandingServiceId: serviceId, targetIp: service.endpoint, targetPort: service.port };
  const chainRule = await rules.create({ ...base, name: "chain-rule", forwardGroupId: chain.id, sourcePort: 41716 });
  const portRule = await rules.create({ ...base, name: "port-rule", forwardGroupId: portGroup.id, sourcePort: 41717 });
  const directRule = await rules.create({ ...base, name: "direct-rule", hostId: 14, sourcePort: 41718 });
  const children = async (id: number) => (await db.getForwardGroupChildRulesForTemplate(id)).filter((row: any) => !row.pendingDelete);
  const chainBefore = await children(chainRule.id);
  assert.equal(chainBefore.find((r: any) => r.hostId === 13)?.targetIp, service.endpoint);
  assert.equal((await children(portRule.id))[0].targetIp, service.endpoint);
  const previousHost = await db.getHostById(12);
  await db.updateHost(12, { entryIp: "198.51.100.12" });
  await refreshHostAddressRuntime(12, previousHost, "test-host-address");
  assert.equal((await children(chainRule.id)).find((r: any) => r.hostId === 11)?.targetIp, "198.51.100.12", "upstream must follow the changed chain host address");
  const response = Object.assign(new EventEmitter(), { writes: [] as string[], write(value: string) { this.writes.push(value); return true; } });
  const stream = registerAgentEventClient(13, "test-13", response as any);
  t.after(() => stream.close());
  const newEndpoint = "203.0.113.88";
  const result = await landing.update({ ...service, id: serviceId, endpoint: newEndpoint });
  assert.equal(result.action, "saved");
  const chainAfter = await children(chainRule.id);
  assert.equal(chainAfter.find((r: any) => r.hostId === 13)?.targetIp, newEndpoint, "last hop must use the changed landing endpoint");
  assert.equal(chainAfter.find((r: any) => r.hostId === 11)?.targetIp, "198.51.100.12", "other hops must not be redirected to the landing");
  assert.equal((await children(portRule.id))[0].targetIp, newEndpoint);
  assert.equal((await db.getForwardRuleById(directRule.id))?.targetIp, newEndpoint);
  assert.equal((await db.getForwardRuleById(chainRule.id))?.targetIp, newEndpoint);
  assert.equal(chainAfter.find((r: any) => r.hostId === 13)?.isRunning, false, "changed listener must await Agent application");
  assert.ok(response.writes.length > 0, "the actual last-hop Agent must be notified");
  const agentRules = await db.getForwardRulesForAgentScope(13, []);
  assert.ok(agentRules.some((r: any) => r.forwardGroupRuleId === chainRule.id && r.targetIp === newEndpoint), "Agent desired state must contain the new target");
  const app = express();
  app.use(express.json());
  app.use((req, _, next) => { (req as any).agentToken = String(req.headers.authorization || "").replace(/^Bearer /, ""); next(); });
  (await import("./agentHeartbeatRoute")).registerAgentHeartbeatRoute(app);
  const http = app.listen(0, "127.0.0.1");
  await once(http, "listening");
  try {
    const oldHop = chainBefore.find((r: any) => r.hostId === 13)!;
    const res = await fetch(`http://127.0.0.1:${(http.address() as { port: number }).port}/api/agent/heartbeat`, {
      method: "POST", headers: { authorization: "Bearer test-13", "content-type": "application/json" },
      body: JSON.stringify({ forceReconcile: true, agentBootId: "fixture-13", agentVersion: "2.2.259", localState: { rules: [{ ruleId: oldHop.id, port: oldHop.sourcePort, forwardType: oldHop.forwardType, targetIp: oldHop.targetIp, targetPort: oldHop.targetPort, protocol: oldHop.protocol, ready: true }] } }),
    });
    const heartbeat = await res.json();
    assert.equal(res.status, 200, JSON.stringify(heartbeat));
    const actions = heartbeat.desiredState?.actions || heartbeat.actions || [];
    const apply = actions.find((a: any) => a.ruleId === oldHop.id && a.op === "apply" && a.targetIp === newEndpoint && a.targetPort === service.port);
    assert.ok(apply, "Agent heartbeat must receive an apply action for the new target");
    const commands = [...(apply.preCommands || []), ...(apply.commands || []), ...(apply.postCommands || [])].join("\n");
    assert.match(commands, /--to-destination 203\.0\.113\.88:41716/);
    assert.match(commands, /-p tcp/);
    assert.match(commands, /-p udp/);
  } finally { await new Promise<void>(resolve => http.close(() => resolve())); }
  // Older versions may already have saved the new landing endpoint but left a
  // child pointing at the old address. Re-saving must repair that deployment.
  const lastHop = chainAfter.find((r: any) => r.hostId === 13)!;
  await db.updateForwardRule(lastHop.id, { targetIp: service.endpoint, isRunning: true });
  await landing.update({ ...service, id: serviceId, endpoint: newEndpoint });
  assert.equal((await children(chainRule.id)).find((r: any) => r.hostId === 13)?.targetIp, newEndpoint, "unchanged landing save must repair stale children");
  await db.updateForwardRule(lastHop.id, { isRunning: true });
  await landing.update({ ...service, id: serviceId, endpoint: newEndpoint });
  assert.equal((await children(chainRule.id)).find((r: any) => r.hostId === 13)?.isRunning, true, "unchanged listeners must retain their running state");

  // A chain explicitly using a private address must not be rewritten to the
  // public entry address, but must follow changes to that private address.
  await db.updateHost(12, { tunnelEntryIp: "10.0.0.12" });
  const privateChain = await groups.create({ name: "private-chain", groupMode: "chain", groupType: "host", members: [member(11, 0), { ...member(12, 1), connectHost: "10.0.0.12" }] });
  const privateRule = await rules.create({ name: "private-rule", forwardGroupId: privateChain.id, sourcePort: 41888, targetIp: "203.0.113.99", targetPort: 443, protocol: "tcp" });
  const upstreamTarget = async () => (await children(privateRule.id)).find((r: any) => r.hostId === 11)?.targetIp;
  assert.equal(await upstreamTarget(), "10.0.0.12");
  let oldHost = await db.getHostById(12);
  await db.updateHost(12, { entryIp: "198.51.100.13" });
  await refreshHostAddressRuntime(12, oldHost, "test-public-change");
  assert.equal(await upstreamTarget(), "10.0.0.12", "public address changes must not override private routing");
  oldHost = await db.getHostById(12);
  await db.updateHost(12, { tunnelEntryIp: "10.0.0.13" });
  await refreshHostAddressRuntime(12, oldHost, "test-private-change");
  assert.equal(await upstreamTarget(), "10.0.0.13", "the selected private address must follow its own change");
});
