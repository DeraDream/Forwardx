import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";
import type { ForwardRule } from "../drizzle/schema";

// The panel and fake Agents only talk to a disposable SQLite DB and localhost.
// No Agent commands are executed.
test("rule-local chain ranges drive listeners, references, port policy, status and Agent dispatch", async t => {
  const dir = await mkdtemp(join(tmpdir(), "forwardx-chain-range-"));
  process.env.DATABASE_TYPE = "sqlite";
  process.env.FORWARDX_LOG_DIR = join(dir, "logs");
  const runtime = await import("./dbRuntime");
  t.after(async () => {
    await runtime.closeDatabase();
    await (await import("./logFileStore")).flushJsonLogWrites();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  await runtime.connectDatabase({ type: "sqlite", sqlite: { path: join(dir, "panel.db") } });
  await (await import("./dbSchema")).ensureDatabaseSchema();
  const db = await import("./db");
  const { rulesRouter } = await import("./routers/rules");
  const { forwardGroupsRouter } = await import("./routers/forwardGroups");
  const { clearLinkAccessScopeCache, gateForwardRulesForRuntime } = await import("./linkAccessView");
  const { registerAgentHeartbeatRoute } = await import("./agentHeartbeatRoute");
  const { registerAgentStatusRoutes } = await import("./agentStatusRoutes");
  const { shouldAccountForwardRuleTraffic } = await import("./agentReportRoutes");
  const { resolvePublicationMaterial } = await import("./rulePublication");

  const insert = runtime.insertAndGetId;
  const ip = (id: number) => `192.0.2.${id}`;
  const ctx = (id: number, role: string) => ({ req: { headers: {} }, res: { clearCookie() {} }, user: { id, role, accountEnabled: true }, authSession: null, authFailureReason: null }) as any;
  const admin = rulesRouter.createCaller(ctx(1, "admin"));
  const user = rulesRouter.createCaller(ctx(2, "user"));
  const groups = forwardGroupsRouter.createCaller(ctx(1, "admin"));
  const now = new Date();
  await insert("users", { id: 1, username: "admin", password: "fixture", role: "admin" });
  await insert("users", { id: 2, username: "tester", password: "fixture", role: "user", canAddRules: true, manualCanAddRules: true });
  for (const [id, start] of [[11, 31000], [12, 32000], [13, 31000], [14, 34000], [15, 35000], [16, 31000], [17, 41000], [18, 36000]]) {
    await insert("hosts", { id, name: `host-${id}`, ip: ip(id), ipv4: ip(id), hostType: "slave", userId: 1,
      agentToken: `test-${id}`, agentVersion: id === 14 ? "2.2.254-iptables-only.1.0.14" : "2.2.257", isOnline: true, lastHeartbeat: now,
      portRangeStart: start, portRangeEnd: start + 99 });
  }
  const ssId = await insert("landing_services", { hostId: 18, userId: 1, name: "ss-fixture", protocol: "ss", method: "aes-256-gcm", password: "fixture", port: 36123, endpoint: ip(18), isEnabled: true });
  const member = (hostId: number, priority: number) => ({ memberType: "host" as const, hostId, priority });
  const entryInput = { name: "pool", groupMode: "entry" as const, groupType: "host" as const, domain: "edge.example.test", ddnsAutoResolveEnabled: false, members: [member(11, 0)] };
  const { id: entryGroupId } = await groups.create(entryInput);
  const chainInput = { name: "four hops", groupMode: "chain" as const, groupType: "host" as const, entryGroupId, members: [12, 13, 14, 15].map(member) };
  const { id: chain } = await groups.create(chainInput);
  const { id: otherChain } = await groups.create({ ...chainInput, name: "another template", entryGroupId: null, members: [13, 15].map(member) });
  const { id: portGroup } = await groups.create({ name: "upstream", groupMode: "port", groupType: "host", members: [member(17, 0)] });
  const [a, b, c] = (await db.getForwardGroupById(chain))!.members.map((item: any) => Number(item.id));
  const defaults = { name: "Q", forwardGroupId: chain, sourcePort: 31001, targetIp: ip(18), targetPort: 36123, protocol: "udp" as const };
  const q = await admin.create({ ...defaults, targetLandingServiceId: ssId });
  const sibling = await admin.create({ ...defaults, name: "legacy full chain", sourcePort: 31002 });
  const entryOnly = await admin.create({ ...defaults, name: "explicit start only", chainStartMemberId: b, sourcePort: 31003 });
  const endOnly = await admin.create({ ...defaults, name: "explicit end only", chainEndMemberId: a, sourcePort: 31004 });
  const children = async (id: number) => (await db.getForwardGroupChildRulesForTemplate(id) as ForwardRule[])
    .filter(row => !row.pendingDelete).sort((x, y) => x.hostId - y.hostId);
  const hostIds = async (id: number) => (await children(id)).map(row => row.hostId);
  assert.deepEqual(await hostIds(q.id), [11, 12, 13, 14, 15]);
  assert.deepEqual(await hostIds(entryOnly.id), [13, 14, 15]);
  assert.deepEqual(await hostIds(endOnly.id), [11, 12]);
  const getRule = async (id: number) => (await db.getForwardRuleById(id))!;
  const runtimeForRule = async (id: number) => (await db.getForwardGroupRuntimeForTemplates([await getRule(id)])).get(id)!;
  assert.equal((await runtimeForRule(q.id)).expectedRuleCount, 5);

  const refProps = { name: "upstream to Q", forwardGroupId: portGroup, sourcePort: 41001, targetIp: ip(11), targetPort: q.sourcePort, targetRuleId: q.id, protocol: "udp" as const };
  const parent = await admin.create(refProps);
  const parent2 = await admin.create({ ...refProps, name: "another ref", sourcePort: 41002 });
  const checkReferences = async (hostId: number, targetPort: number) => {
    for (const ref of [parent, parent2]) {
      const rule = await getRule(ref.id);
      const [child] = await children(ref.id);
      assert.deepEqual([rule.hostId, rule.sourcePort, rule.targetIp, rule.targetPort], [17, ref.sourcePort, ip(hostId), targetPort]);
      assert.deepEqual([child.hostId, child.sourcePort, child.targetIp, child.targetPort], [17, ref.sourcePort, ip(hostId), targetPort]);
    }
  };
  await checkReferences(11, q.sourcePort);
  await assert.rejects(() => admin.update({ id: q.id, chainStartMemberId: c, chainEndMemberId: b }), /不能在出站/);
  await assert.rejects(() => admin.update({ id: q.id, chainEndMemberId: 9_999 }), /已移除或停用/);
  await assert.rejects(() => admin.update({ id: q.id, chainStartMemberId: a }), /范围|区间/);
  // Explicit start checks the real host's permissions, not only the group grant.
  await insert("user_forward_group_permissions", { userId: 2, forwardGroupId: chain });
  await assert.rejects(() => user.create({ ...defaults, sourcePort: 31009, chainStartMemberId: b }), /没有使用该主机/);
  await insert("user_host_permissions", { userId: 2, hostId: 13 });
  clearLinkAccessScopeCache();
  const owned = await user.create({ ...defaults, sourcePort: 31009, chainStartMemberId: b, chainEndMemberId: c });
  const ownedChildren = await children(owned.id);
  assert.ok((await gateForwardRulesForRuntime(ownedChildren)).every(row => row.isEnabled));
  await runtime.executeRaw('DELETE FROM "user_host_permissions" WHERE "userId" = 2 AND "hostId" = 13');
  clearLinkAccessScopeCache();
  assert.ok((await gateForwardRulesForRuntime(ownedChildren)).every(row => !row.isEnabled));
  await admin.toggle({ id: owned.id, isEnabled: false });

  const occupied = await admin.create({ name: "port conflict", hostId: 13, protocol: "udp", targetIp: ip(18), targetPort: 36123, sourcePort: q.sourcePort });
  const selected = { forwardGroupId: chain, chainStartMemberId: b, chainEndMemberId: c, excludeRuleId: q.id, protocol: "udp" as const };
  assert.equal((await admin.checkPort({ ...selected, sourcePort: q.sourcePort })).used, true);
  await assert.rejects(() => admin.update({ id: q.id, chainStartMemberId: b, chainEndMemberId: c }), /used|占用/);
  assert.deepEqual(await hostIds(q.id), [11, 12, 13, 14, 15]);
  assert.equal((await getRule(q.id)).chainStartMemberId, null);
  await checkReferences(11, q.sourcePort);
  await runtime.executeRaw('DELETE FROM "forward_rules" WHERE "id" = ?', [occupied.id]);
  assert.equal((await admin.checkPort({ ...selected, sourcePort: q.sourcePort })).used, false);
  const random = await admin.randomPort({ ...selected, chainStartMemberId: c });
  assert.ok(random.port >= 34000 && random.port <= 34099);

  // Force a child-write failure after the template row has been edited.
  await runtime.executeRaw('CREATE TRIGGER fail_chain_range BEFORE UPDATE ON forward_rules WHEN NEW.forwardGroupRuleId = ' + q.id + ' AND NEW.hostId = 14 BEGIN SELECT RAISE(ABORT, \'test rollback\'); END');
  await assert.rejects(() => admin.update({ id: q.id, chainStartMemberId: b, chainEndMemberId: c }), /test rollback/);
  await runtime.executeRaw('DROP TRIGGER fail_chain_range');
  assert.deepEqual(await hostIds(q.id), [11, 12, 13, 14, 15]);
  await checkReferences(11, q.sourcePort);

  for (const hop of await children(sibling.id)) await db.updateRuleRunningStatus(hop.id, true);
  const saved = await admin.update({ id: q.id, chainStartMemberId: b, chainEndMemberId: c });
  assert.equal(saved.reset, true);
  const [ingress, exit] = await children(q.id);
  assert.deepEqual([ingress.hostId, ingress.sourcePort, ingress.targetIp, ingress.targetPort], [13, q.sourcePort, ip(14), exit.sourcePort]);
  assert.deepEqual([exit.hostId, exit.targetIp, exit.targetPort], [14, ip(18), 36123]);
  assert.equal((await getRule(q.id)).hostId, 13);
  const probes = await db.getForwardGroupChainProbes(chain, { includeFinalTarget: true, templateRule: await getRule(q.id) });
  assert.deepEqual(probes.map(p => [p.fromHostId, p.targetIp]), [[13, ip(14)], [14, ip(18)]]);
  assert.equal((await resolvePublicationMaterial(await getRule(q.id))).entry, ip(13));
  assert.equal((await runtimeForRule(q.id)).status, "pending");
  assert.equal((await runtimeForRule(q.id)).expectedRuleCount, 2);
  assert.equal((await runtimeForRule(sibling.id)).runningRuleCount, 5, "other rules sharing the template must not be redeployed");
  await checkReferences(13, q.sourcePort);
  const [upstreamListener] = await children(parent.id);
  assert.equal(upstreamListener.targetRuleId, q.id);
  assert.equal((await db.createSavedForwardChainRuntimeGate()(upstreamListener)).isEnabled, true);
  assert.deepEqual((await admin.listPage({ category: "chain", entryHostId: 13, scope: "all" })).items.map((row: any) => row.id).sort(), [q.id, entryOnly.id, owned.id].sort());
  const accounting = await db.getForwardRuleTrafficContextsByIds([ingress.id, exit.id]);
  assert.deepEqual(accounting.sort((x, y) => Number(x.rule.hostId) - Number(y.rule.hostId)).map(({ rule, group }) => shouldAccountForwardRuleTraffic(rule, group)), [true, false]);

  const app = express();
  app.use(express.json());
  app.use((req, _, next) => { (req as any).agentToken = String(req.headers.authorization || "").replace(/^Bearer /, ""); next(); });
  registerAgentHeartbeatRoute(app);
  registerAgentStatusRoutes(app);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const post = async (hostId: number, path: string, data: object) => {
      const res = await fetch(base + `/api/agent/${path}`, { method: "POST", headers: { authorization: `Bearer test-${hostId}`, "content-type": "application/json" }, body: JSON.stringify(data) });
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      return body;
    };
    const beat = async (hostId: number) => {
      const response = await post(hostId, "heartbeat", { forceReconcile: true, agentBootId: `fixture-${hostId}`, agentVersion: hostId === 14 ? "2.2.254-iptables-only.1.0.14" : "2.2.257" });
      return (response.desiredState?.actions || response.actions || []) as any[];
    };
    for (const hop of [ingress, exit]) {
      const action = (await beat(hop.hostId)).find(action => action.ruleId === hop.id && action.op === "apply");
      assert.ok(action, `missing desired listener on ${hop.hostId}`);
      assert.deepEqual([action.sourcePort, action.targetIp, action.targetPort, action.protocol], [hop.sourcePort, hop.targetIp, hop.targetPort, "udp"]);
      await post(hop.hostId, "rule-status", { ruleId: hop.id, issuedAt: action.issuedAt, actionOp: "apply", actionSucceeded: true, isRunning: true, sourcePort: hop.sourcePort, targetIp: hop.targetIp, targetPort: hop.targetPort, protocol: hop.protocol });
    }
    assert.equal((await runtimeForRule(q.id)).status, "running");
    const retired = (await db.getForwardGroupChildRulesForTemplate(q.id) as any[]).filter(row => row.pendingDelete);
    assert.deepEqual(retired.map(row => row.hostId).sort(), [11, 12, 15]);
    for (const hop of retired) {
      assert.ok((await beat(hop.hostId)).some(action => action.ruleId === hop.id && action.op === "remove"));
    }
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }

  // A new inherited multi-entry configuration cannot break the single entry
  // already consumed by the two upstream references.
  await groups.update({ ...entryInput, id: entryGroupId, members: [member(11, 0), member(16, 1)] });
  await assert.rejects(() => admin.update({ id: q.id, chainStartMemberId: null }), /有且仅有一个启用入口/);
  await groups.update({ ...entryInput, id: entryGroupId });
  await db.setForwardGroupEnabled(entryGroupId, false);
  assert.ok((await children(q.id)).every(row => row.isEnabled));
  assert.ok((await children(sibling.id)).every(row => !row.isEnabled));
  await db.setForwardGroupEnabled(entryGroupId, true);
  assert.ok((await children(sibling.id)).every(row => row.isEnabled));
  await groups.update({ ...chainInput, id: chain, members: [12, 13, 15].map(member) });
  assert.equal((await getRule(q.id)).chainEndMemberId, c, "invalid anchors must not be cleared or expanded silently");
  assert.ok((await children(q.id)).every(row => !row.isEnabled));
  assert.match((await runtimeForRule(q.id)).rangeError || "", /出站节点已移除或停用/);
  assert.equal((await db.createSavedForwardChainRuntimeGate()(upstreamListener)).isEnabled, false, "do not forward to a stale endpoint that could be reused");
  assert.equal((await getRule(parent.id)).isEnabled, true, "the reference configuration stays enabled");
  await admin.update({ id: q.id, chainEndMemberId: b });
  assert.equal((await db.createSavedForwardChainRuntimeGate()(upstreamListener)).isEnabled, true);
  const [single] = await children(q.id);
  assert.deepEqual(await hostIds(q.id), [13]);
  assert.deepEqual([single.sourcePort, single.targetIp, single.targetPort], [q.sourcePort, ip(18), 36123]);
  await assert.rejects(() => admin.update({ id: q.id, targetLandingServiceId: null, targetIp: ip(13), targetPort: q.sourcePort }), /转发死循环/);
  await admin.update({ id: q.id, forwardGroupId: otherChain });
  assert.deepEqual([(await getRule(q.id)).chainStartMemberId, (await getRule(q.id)).chainEndMemberId], [null, null]);
  assert.deepEqual(await hostIds(q.id), [13, 15]);
  await checkReferences(13, q.sourcePort);
});
