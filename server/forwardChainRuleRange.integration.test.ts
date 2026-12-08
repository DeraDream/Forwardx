import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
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
  process.env.SQLITE_PATH = join(dir, "panel.db");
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
  const { agentExecutionEventsRouter } = await import("./routers/agentExecutionEvents");
  const { forwardGroupsRouter } = await import("./routers/forwardGroups");
  const { clearLinkAccessScopeCache, gateForwardRulesForRuntime } = await import("./linkAccessView");
  const { registerAgentHeartbeatRoute } = await import("./agentHeartbeatRoute");
  const { registerAgentStatusRoutes } = await import("./agentStatusRoutes");
  const { registerAgentReportRoutes } = await import("./agentReportRoutes");
  const { registerAgentEventClient } = await import("./agentEvents");
  const { decryptPayload } = await import("./agentCrypto");
  const { shouldAccountForwardRuleTraffic } = await import("./agentReportRoutes");
  const { resolvePublicationMaterial } = await import("./rulePublication");

  const insert = runtime.insertAndGetId;
  const ip = (id: number) => `192.0.2.${id}`;
  const ctx = (id: number, role: string) => ({ req: { headers: {} }, res: { clearCookie() {} }, user: { id, role, accountEnabled: true }, authSession: null, authFailureReason: null }) as any;
  const admin = rulesRouter.createCaller(ctx(1, "admin"));
  const user = rulesRouter.createCaller(ctx(2, "user"));
  const adminEvents = agentExecutionEventsRouter.createCaller(ctx(1, "admin"));
  const userEvents = agentExecutionEventsRouter.createCaller(ctx(2, "user"));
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
  // Reserve the future public port before allocating Q's random relay port.
  const occupied = await admin.create({ name: "port conflict", hostId: 13, protocol: "udp", targetIp: ip(18), targetPort: 36123, sourcePort: defaults.sourcePort });
  const q = await admin.create({ ...defaults, targetLandingServiceId: ssId });
  const sibling = await admin.create({ ...defaults, name: "legacy full chain", sourcePort: 31002 });
  const availablePort13 = async () => {
    const used = await db.getUsedPortsOnHost(13, undefined, "udp");
    return Array.from({ length: 99 }, (_, index) => 31001 + index).find(port => !used.has(port))!;
  };
  // Earlier chains allocate random relay ports on host 13, including 31003.
  // Choose a free public port instead of colliding nondeterministically.
  const entryOnly = await admin.create({ ...defaults, name: "explicit start only", chainStartMemberId: b, sourcePort: await availablePort13() });
  const endOnly = await admin.create({ ...defaults, name: "explicit end only", chainEndMemberId: a, sourcePort: 31004 });
  const children = async (id: number) => (await db.getForwardGroupChildRulesForTemplate(id) as ForwardRule[])
    .filter(row => !row.pendingDelete).sort((x, y) => x.hostId - y.hostId);
  const hostIds = async (id: number) => (await children(id)).map(row => row.hostId);
  assert.deepEqual(await hostIds(q.id), [11, 12, 13, 14, 15]);
  assert.deepEqual(await hostIds(entryOnly.id), [13, 14, 15]);
  assert.deepEqual(await hostIds(endOnly.id), [11, 12]);
  const getRule = async (id: number) => (await db.getForwardRuleById(id))!;
  const requireDeploymentId = (result: Awaited<ReturnType<typeof admin.update>>) => {
    assert.ok("deploymentId" in result && result.deploymentId, "expected a deployment journal");
    return result.deploymentId;
  };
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
  const ownerPort = await availablePort13();
  await assert.rejects(() => user.create({ ...defaults, sourcePort: ownerPort, chainStartMemberId: b }), /没有使用该主机/);
  await insert("user_host_permissions", { userId: 2, hostId: 13 });
  clearLinkAccessScopeCache();
  const owned = await user.create({ ...defaults, sourcePort: ownerPort, chainStartMemberId: b, chainEndMemberId: c });
  const ownedChildren = await children(owned.id);
  assert.ok((await gateForwardRulesForRuntime(ownedChildren)).every(row => row.isEnabled));
  await runtime.executeRaw('DELETE FROM "user_host_permissions" WHERE "userId" = 2 AND "hostId" = 13');
  clearLinkAccessScopeCache();
  assert.ok((await gateForwardRulesForRuntime(ownedChildren)).every(row => !row.isEnabled));
  await admin.toggle({ id: owned.id, isEnabled: false });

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
  assert.equal(await adminEvents.deployment({ id: q.id }), null, "failed edits must not publish a task plan");
  await runtime.executeRaw('CREATE TRIGGER fail_deployment_journal BEFORE INSERT ON forward_rule_deployments BEGIN SELECT RAISE(ABORT, \'journal rollback\'); END');
  await assert.rejects(() => admin.update({ id: q.id, chainStartMemberId: b, chainEndMemberId: c }), /journal rollback/);
  await runtime.executeRaw('DROP TRIGGER fail_deployment_journal');
  assert.deepEqual(await hostIds(q.id), [11, 12, 13, 14, 15], "failure to commit the journal must not leave a half-edited route");
  await checkReferences(11, q.sourcePort);

  const oldIngress = (await children(q.id)).find(hop => hop.hostId === 13)!;
  for (const hop of await children(sibling.id)) await db.updateRuleRunningStatus(hop.id, true);
  const saved = await admin.update({ id: q.id, chainStartMemberId: b, chainEndMemberId: c });
  assert.equal(saved.reset, true);
  assert.ok("deploymentId" in saved && saved.deploymentId);
  const deploymentId = saved.deploymentId;
  const deployment = async () => (await adminEvents.deployment({ id: q.id, deploymentId }))!;
  const taskFor = async (hostId: number, kind: string) => (await deployment()).tasks.find(task => task.hostId === hostId && task.kind === kind)!;
  assert.deepEqual((await deployment()).tasks.map(task => [task.hostId, task.kind, task.state]), [
    [11, "retire", "queued"], [12, "retire", "queued"], [13, "retire", "queued"], [15, "retire", "queued"],
    [13, "reapply", "queued"], [14, "reapply", "queued"],
  ]);
  assert.equal(await adminEvents.deployment({ id: sibling.id, deploymentId }), null);
  await assert.rejects(() => userEvents.deployment({ id: q.id, deploymentId }), { code: "NOT_FOUND" });
  const [ingress, exit] = await children(q.id);
  assert.deepEqual([ingress.hostId, ingress.sourcePort, ingress.targetIp, ingress.targetPort], [13, q.sourcePort, ip(14), exit.sourcePort]);
  assert.notEqual(ingress.id, oldIngress.id);
  assert.equal((await getRule(oldIngress.id)).pendingDelete, true);
  assert.equal((await admin.checkPort({ hostId: 13, sourcePort: oldIngress.sourcePort, protocol: "udp" })).used, true);
  assert.equal((await taskFor(13, "reapply")).previous?.sourcePort, oldIngress.sourcePort);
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
  app.get("/fixture/sse/:hostId", (req, res) => {
    const hostId = Number(req.params.hostId);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    const stream = registerAgentEventClient(hostId, `test-${hostId}`, res);
    stream.writeComment("ready");
    req.on("close", () => stream.close());
  });
  registerAgentHeartbeatRoute(app);
  registerAgentStatusRoutes(app);
  registerAgentReportRoutes(app);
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
    const beat = async (hostId: number, extra: Record<string, unknown> = {}) => {
      const response = await post(hostId, "heartbeat", { forceReconcile: true, agentBootId: `fixture-${hostId}`, agentVersion: hostId === 14 ? "2.2.254-iptables-only.1.0.14" : "2.2.257", ...extra });
      return (response.desiredState?.actions || response.actions || []) as any[];
    };
    const report = (hostId: number, action: any, overrides: Record<string, unknown> = {}) => post(hostId, "rule-status", {
      ruleId: action.ruleId, issuedAt: action.issuedAt, actionOp: action.op, actionSucceeded: true, isRunning: action.op === "apply",
      sourcePort: action.sourcePort, targetPort: action.targetPort, protocol: action.protocol, forwardType: action.forwardType, ...overrides,
    });
    const waitForDispatch = async (id: number, runId: number, sourceId: number) => {
      for (let i = 0; i < 100; i++) {
        const run = await adminEvents.deployment({ id, deploymentId: runId });
        if (run?.tasks.find(task => task.sourceId === sourceId)?.steps.some(step => step.kind === "dispatch")) return;
        await delay(10);
      }
      assert.fail(`dispatch of rule ${sourceId} not journaled`);
    };
    const stateOf = (rule: ForwardRule) => ({ ruleId: rule.id, port: rule.sourcePort, forwardType: rule.forwardType, targetIp: rule.targetIp, targetPort: rule.targetPort, protocol: rule.protocol, ready: true });
    const pendingSince = Number((await getRule(oldIngress.id)).pendingDeleteSinceMs);
    assert.ok(pendingSince > 0);
    const oldRemoval = { ruleId: oldIngress.id, sourcePort: oldIngress.sourcePort, targetPort: oldIngress.targetPort,
      forwardType: oldIngress.forwardType, protocol: oldIngress.protocol, actionOp: "remove", actionSucceeded: true, isRunning: false };
    assert.equal((await post(13, "rule-status", { ...oldRemoval, issuedAt: pendingSince - 1 })).ignored, true);
    assert.equal((await post(13, "rule-status", oldRemoval)).ignored, true, "a report without an operation timestamp cannot confirm this retirement");
    assert.equal((await getRule(oldIngress.id)).pendingDelete, true);
    assert.equal((await taskFor(13, "retire")).state, "queued");
    const siblingOn13 = (await children(sibling.id)).find(hop => hop.hostId === 13)!;
    const localOn13 = (rule: ForwardRule) => ({ localState: { rules: [stateOf(rule), stateOf(siblingOn13)] } });
    const ingressActions = await beat(13, localOn13(oldIngress));
    assert.ok(!ingressActions.some(action => action.ruleId === siblingOn13.id), "unchanged listeners do not get redeployed for this edit");
    const ingressApply = ingressActions.find(action => action.ruleId === ingress.id && action.op === "apply");
    assert.ok(ingressApply);
    assert.deepEqual([ingressApply.sourcePort, ingressApply.targetIp, ingressApply.targetPort, ingressApply.protocol], [ingress.sourcePort, ingress.targetIp, ingress.targetPort, "udp"]);
    await waitForDispatch(q.id, deploymentId, ingress.id);
    assert.equal((await taskFor(13, "reapply")).state, "dispatched");
    assert.deepEqual((await taskFor(13, "reapply")).steps.map(step => step.kind), ["dispatch"]);
    assert.equal((await taskFor(13, "reapply")).steps[0].endpoint?.targetIp, ip(14));
    assert.equal((await report(13, ingressApply, { issuedAt: ingressApply.issuedAt - 1 })).stale, true);
    assert.equal((await report(13, ingressApply, { targetPort: ingressApply.targetPort + 1 })).ignored, true);
    assert.deepEqual((await taskFor(13, "reapply")).steps.map(step => step.kind), ["dispatch"]);
    const wrongHost = await fetch(base + "/api/agent/rule-status", { method: "POST", headers: { authorization: "Bearer test-14", "content-type": "application/json" },
      body: JSON.stringify({ ruleId: ingress.id, issuedAt: ingressApply.issuedAt, actionOp: "apply", actionSucceeded: true, isRunning: true,
        sourcePort: ingressApply.sourcePort, targetPort: ingressApply.targetPort, protocol: ingressApply.protocol }) });
    assert.equal(wrongHost.status, 403);
    assert.equal((await taskFor(13, "reapply")).state, "dispatched");
    const failed = { actionSucceeded: false, isRunning: false, message: "port 31001 already in use; password=private-fixture" };
    await report(13, ingressApply, failed);
    await report(13, ingressApply, failed); // retransmission does not append duplicate lines
    assert.equal((await taskFor(13, "reapply")).state, "failed");
    assert.deepEqual((await taskFor(13, "reapply")).steps.map(step => step.kind), ["dispatch", "failed"]);
    assert.equal((await taskFor(13, "reapply")).steps.at(-1)?.detail, "监听端口已被占用");
    assert.doesNotMatch(JSON.stringify(await deployment()), /private-fixture/);
    await report(13, ingressApply);
    assert.deepEqual((await taskFor(13, "reapply")).steps.map(step => step.kind), ["dispatch", "failed", "succeeded"]);
    const oldPortRemove = ingressActions.find(action => action.ruleId === oldIngress.id && action.op === "remove" && action.sourcePort === oldIngress.sourcePort);
    assert.ok(oldPortRemove, "changing a port must log the actual cleanup of the old listener if sent");
    await report(13, oldPortRemove, { actionSucceeded: false, message: "firewall cleanup incomplete" });
    assert.equal((await admin.checkPort({ hostId: 13, sourcePort: oldIngress.sourcePort, protocol: "udp" })).used, true);
    assert.equal((await taskFor(13, "retire")).steps.at(-1)?.detail, "防火墙清理未通过校验");
    await db.purgeSettledPendingForwardRuleDeletes(); // Same cleanup invoked on panel startup.
    assert.equal((await getRule(oldIngress.id)).pendingDelete, true, "startup cleanup must not release an unconfirmed managed listener");
    assert.equal((await admin.checkPort({ hostId: 13, sourcePort: oldIngress.sourcePort, protocol: "udp" })).used, true);
    await report(13, oldPortRemove);
    assert.equal(await db.getForwardRuleById(oldIngress.id), undefined);
    assert.equal((await admin.checkPort({ hostId: 13, sourcePort: oldIngress.sourcePort, protocol: "udp" })).used, false);
    assert.equal((await getRule(ingress.id)).isRunning, true, "old-port result must not update the current listener");
    assert.deepEqual((await taskFor(13, "retire")).steps.map(step => step.kind), ["dispatch", "failed", "succeeded", "released"]);
    const beforeMiddleTraffic = Number((await db.getUserById(1))!.trafficUsed);
    await post(13, "traffic", { reportId: "old-middle-listener", stats: [{ ruleId: oldIngress.id, bytesIn: 9, bytesOut: 9, connections: 1 }] });
    assert.equal(Number((await db.getUserById(1))!.trafficUsed), beforeMiddleTraffic, "a former middle hop must never become a second accounting entry");

    const exitApply = (await beat(exit.hostId)).find(action => action.ruleId === exit.id && action.op === "apply");
    assert.ok(exitApply);
    assert.deepEqual([exitApply.sourcePort, exitApply.targetIp, exitApply.targetPort, exitApply.protocol], [exit.sourcePort, exit.targetIp, exit.targetPort, "udp"]);
    const exitPayload = { ruleId: exitApply.ruleId, issuedAt: exitApply.issuedAt, statusType: "rule", actionOp: "apply", actionSucceeded: true, isRunning: true,
      sourcePort: exitApply.sourcePort, targetPort: exitApply.targetPort, protocol: exitApply.protocol, forwardType: exitApply.forwardType,
      message: "local runtime already matches desired state" };
    const batch = await post(exit.hostId, "rule-status-batch", { statuses: [exitPayload, exitPayload] });
    assert.deepEqual([batch.accepted, batch.rejected.length], [2, 0]);
    assert.deepEqual((await taskFor(exit.hostId, "reapply")).steps.map(step => step.kind), ["dispatch", "succeeded"], "batch retries must not duplicate a result");
    assert.match((await taskFor(exit.hostId, "reapply")).steps.at(-1)?.detail || "", /沿用已匹配的本机状态/);
    assert.equal((await runtimeForRule(q.id)).status, "running");
    const retired = (await db.getForwardGroupChildRulesForTemplate(q.id) as ForwardRule[]).filter(row => row.pendingDelete);
    let retired12Action: any;
    assert.deepEqual(retired.map(row => row.hostId).sort(), [11, 12, 15]);
    for (const hop of retired) {
      const action = (await beat(hop.hostId)).find(action => action.ruleId === hop.id && action.op === "remove");
      assert.ok(action);
      await waitForDispatch(q.id, deploymentId, hop.id);
      assert.equal((await taskFor(hop.hostId, "retire")).state, "dispatched");
      assert.equal((await getRule(hop.id)).pendingDelete, true, "dispatch alone must not release the old port");
      if (hop.hostId === 12) { retired12Action = action; continue; } // This Agent has not reported a cleanup result.
      const skipped = hop.hostId === 15;
      await report(hop.hostId, action, skipped ? { message: "stale remove skipped: listener reassigned to a newer rule" } : {});
      assert.equal(await db.getForwardRuleById(hop.id), undefined);
      assert.deepEqual((await taskFor(hop.hostId, "retire")).steps.map(step => step.kind),
        skipped ? ["dispatch", "skipped", "reassigned"] : ["dispatch", "succeeded", "released"]);
    }

    await admin.update({ id: sibling.id, name: "rename without listener changes" });
    assert.equal(await adminEvents.deployment({ id: sibling.id }), null);
    const siblingRun1 = requireDeploymentId(await admin.update({ id: sibling.id, targetPort: 36222 }));
    const siblingExit = (await children(sibling.id)).find(hop => hop.hostId === 15)!;
    const initialSibling = async () => (await adminEvents.deployment({ id: sibling.id, deploymentId: siblingRun1 }))!;
    assert.equal((await initialSibling()).tasks.filter(task => task.state === "retained").length, 4);
    assert.equal((await runtimeForRule(sibling.id)).runningRuleCount, 4);
    const abortStream = new AbortController();
    let a1: any;
    try {
      const stream = await fetch(`${base}/fixture/sse/15`, { signal: abortStream.signal });
      assert.equal(stream.status, 200);
      const reader = stream.body!.getReader();
      await reader.read(); // ready comment
      a1 = (await beat(15)).find(action => action.ruleId === siblingExit.id && action.op === "apply");
      assert.ok(a1);
      const decoder = new TextDecoder();
      let buffered = "";
      let desired: any;
      while (!desired) {
        const chunk = await Promise.race([reader.read(), delay(5000, undefined, { ref: false }).then(() => assert.fail("desired-state SSE was not delivered"))]);
        assert.ok(!chunk.done);
        buffered += decoder.decode(chunk.value, { stream: true });
        let end: number;
        while ((end = buffered.indexOf("\n\n")) >= 0) {
          const frame = buffered.slice(0, end);
          buffered = buffered.slice(end + 2);
          const line = frame.split("\n").find(value => value.startsWith("data: "));
          if (!line) continue;
          const event = decryptPayload(JSON.parse(line.slice(6)), "test-15");
          if (event.type === "agent-desired-state") desired = event.data.desiredState;
        }
      }
      assert.equal(desired.actions.find((item: any) => item.ruleId === a1.ruleId && item.op === "apply").issuedAt, a1.issuedAt);
    } finally { abortStream.abort(); }
    await waitForDispatch(sibling.id, siblingRun1, siblingExit.id);
    assert.deepEqual((await initialSibling()).tasks.find(task => task.sourceId === siblingExit.id)?.steps.map(step => step.kind), ["dispatch"],
      "the SSE push and heartbeat fallback are the same delivery, not two executions");
    // Exercise the repository's exact-identity retransmission path without
    // waiting for the real one-minute Agent heartbeat resend interval.
    await db.withRuleDeploymentDelivery(15, async () => db.recordRuleDeploymentDispatch(
      15, [a1], new Map([[siblingExit.id, await getRule(siblingExit.id)]]), Number.MAX_SAFE_INTEGER, Date.now(),
    ));
    assert.deepEqual((await initialSibling()).tasks.find(task => task.sourceId === siblingExit.id)?.steps.map(step => step.kind), ["dispatch", "resend"]);
    const siblingRun2 = requireDeploymentId(await admin.update({ id: sibling.id, targetIp: ip(19) }));
    assert.notEqual(siblingRun1, siblingRun2);
    const updatedSibling = async () => (await adminEvents.deployment({ id: sibling.id, deploymentId: siblingRun2 }))!;
    const late = await report(15, a1);
    assert.equal(late.ignored, true, "late apply without target IP must not mark the newly edited target running");
    assert.equal((await getRule(siblingExit.id)).isRunning, false);
    assert.ok((await updatedSibling()).tasks.every(task => task.steps.length === 0));
    const a2 = (await beat(15)).find(action => action.ruleId === siblingExit.id && action.op === "apply");
    assert.ok(a2 && a2.issuedAt !== a1.issuedAt && a2.targetIp === ip(19));
    assert.equal((await report(15, a1)).stale, true);
    await report(15, a2);
    assert.deepEqual((await updatedSibling()).tasks.find(task => task.sourceId === siblingExit.id)?.steps.map(step => step.kind), ["dispatch", "succeeded"]);
    const oldSteps = (await initialSibling()).tasks.find(task => task.sourceId === siblingExit.id)?.steps;
    assert.deepEqual(oldSteps?.map(step => step.kind), ["dispatch", "resend", "succeeded"]);
    assert.match(oldSteps?.at(-1)?.detail || "", /迟到回报，未修改当前运行状态/);

    // A listener-ID handoff must not reset historical traffic or settle an
    // extra billing charge merely because the source port changed.
    const trafficTime = Math.floor(Date.now() / 1000);
    await runtime.executeRaw('INSERT INTO "traffic_stats" ("ruleId", "hostId", "bytesIn", "bytesOut", "connections", "recordedAt") VALUES (?, 13, 100, 200, 1, ?)', [ingress.id, trafficTime]);
    await runtime.executeRaw('INSERT INTO "traffic_stat_buckets" ("bucketStart", "bucketMinutes", "userId", "ruleId", "hostId", "bytesIn", "bytesOut", "connections") VALUES (?, 30, 1, ?, 13, 100, 200, 1)', [trafficTime, ingress.id]);
    await runtime.executeRaw('INSERT INTO "forward_rule_traffic_counters" ("ruleId", "hostId", "userId", "bytesIn", "bytesOut", "connections") VALUES (?, 13, 1, 100, 200, 1)', [ingress.id]);
    await runtime.executeRaw('INSERT INTO "traffic_billing_rule_usage" ("userId", "ruleId", "resourceType", "resourceId", "totalBytes", "billedGb", "pendingMilliCents", "settled") VALUES (1, ?, \'forward_group\', ?, 300, 1, 17, 0)', [ingress.id, chain]);
    await runtime.executeRaw('INSERT INTO "traffic_billing_records" ("userId", "ruleId", "resourceType", "resourceId", "bytes", "billedGb", "amountCents", "balanceAfterCents") VALUES (1, ?, \'forward_group\', ?, 300, 1, 25, 75)', [ingress.id, chain]);
    const trafficSummary = async () => (await db.getTrafficCounterSummaryByRule({ ruleIds: [q.id] }))
      .map(row => [row.ruleId, row.hostId, row.bytesIn, row.bytesOut]);
    assert.deepEqual(await trafficSummary(), [[q.id, 13, 100, 200]]);
    const oldRun = (await adminEvents.deployment({ id: q.id }))!.id;
    const nextPort = await availablePort13();
    await runtime.executeRaw('CREATE TRIGGER fail_traffic_handoff BEFORE UPDATE OF ruleId ON forward_rule_traffic_counters BEGIN SELECT RAISE(ABORT, \'traffic handoff rollback\'); END');
    await assert.rejects(() => admin.update({ id: q.id, sourcePort: nextPort }), /traffic handoff rollback/);
    await runtime.executeRaw('DROP TRIGGER fail_traffic_handoff');
    assert.equal((await getRule(ingress.id)).pendingDelete, false);
    assert.equal((await adminEvents.deployment({ id: q.id }))!.id, oldRun);
    assert.equal(Number((await runtime.queryRaw('SELECT "ruleId" FROM "traffic_stats" WHERE "hostId" = 13'))[0].ruleId), ingress.id);

    // Return to an already-reserved port across two edits. The old row and
    // its departure task stay separate from the newly applied listener.
    const move = requireDeploymentId(await admin.update({ id: q.id, sourcePort: nextPort }));
    const movedIngress = (await children(q.id)).find(hop => hop.hostId === 13)!;
    for (const table of ["traffic_stats", "traffic_stat_buckets", "forward_rule_traffic_counters", "traffic_billing_rule_usage", "traffic_billing_records"]) {
      const rows = await runtime.queryRaw(`SELECT * FROM "${table}" WHERE "ruleId" = ?`, [movedIngress.id]);
      assert.equal(rows.length, 1, `${table} must follow the same business rule exactly once`);
    }
    assert.deepEqual(await runtime.queryRaw('SELECT "totalBytes", "billedGb", "pendingMilliCents", "settled" FROM "traffic_billing_rule_usage" WHERE "ruleId" = ?', [movedIngress.id]),
      [{ totalBytes: 300, billedGb: 1, pendingMilliCents: 17, settled: 0 }]);
    assert.equal(Number((await runtime.queryRaw('SELECT COUNT(*) AS count FROM "traffic_billing_records"'))[0].count), 1, "a port edit must not create a settlement charge");
    assert.deepEqual(await trafficSummary(), [[q.id, 13, 100, 200]]);
    const priorUserTraffic = Number((await db.getUserById(1))!.trafficUsed);
    const lateTraffic = { reportId: "old-listener-delta", stats: [{ ruleId: ingress.id, bytesIn: 7, bytesOut: 11, connections: 1 }] };
    await post(13, "traffic", lateTraffic);
    assert.equal((await post(13, "traffic", lateTraffic)).duplicate, true);
    assert.deepEqual(await trafficSummary(), [[q.id, 13, 107, 211]], "in-flight old-listener traffic stays on the same rule and is not double-counted");
    assert.equal(Number((await db.getUserById(1))!.trafficUsed) - priorUserTraffic, 18);
    assert.equal((await getRule(movedIngress.id)).isRunning, false, "old-port traffic cannot confirm the new listener");
    const replacementCleanup = (await beat(12)).find(action => action.ruleId === retired12Action.ruleId && action.op === "remove");
    assert.ok(replacementCleanup && replacementCleanup.issuedAt !== retired12Action.issuedAt);
    assert.equal((await report(12, retired12Action)).stale, true);
    assert.equal((await taskFor(12, "retire")).state, "dispatched", "the new attempt still waits for its own result");
    assert.equal((await getRule(retired12Action.ruleId)).pendingDelete, true);
    await report(12, replacementCleanup);
    assert.equal(await db.getForwardRuleById(retired12Action.ruleId), undefined);
    assert.deepEqual((await taskFor(12, "retire")).steps.map(step => step.kind), ["dispatch", "dispatch", "succeeded", "succeeded", "released"]);
    const oldRow = await getRule(ingress.id);
    assert.ok(oldRow.pendingDelete);
    const revert = requireDeploymentId(await admin.update({ id: q.id, sourcePort: q.sourcePort }));
    const [replacement] = await children(q.id);
    assert.notEqual(replacement.id, ingress.id);
    assert.equal(replacement.sourcePort, q.sourcePort);
    assert.deepEqual(await runtime.queryRaw('SELECT "totalBytes", "billedGb", "pendingMilliCents", "settled" FROM "traffic_billing_rule_usage" WHERE "ruleId" = ?', [replacement.id]),
      [{ totalBytes: 300, billedGb: 1, pendingMilliCents: 17, settled: 0 }]);
    assert.equal(Number((await runtime.queryRaw('SELECT COUNT(*) AS count FROM "traffic_billing_records"'))[0].count), 1);
    assert.deepEqual(await trafficSummary(), [[q.id, 13, 107, 211]]);
    const oldState = await beat(13, localOn13(ingress));
    assert.ok(oldState.some(action => action.ruleId === replacement.id && action.op === "apply"));
    assert.ok(!oldState.some(action => action.ruleId === ingress.id && action.op === "remove"));
    assert.equal((await getRule(ingress.id)).pendingDelete, true);
    const replacementApply = oldState.find(action => action.ruleId === replacement.id && action.op === "apply");
    await report(13, replacementApply);
    await beat(13, localOn13(replacement));
    assert.equal(await db.getForwardRuleById(ingress.id), undefined);
    assert.equal((await admin.checkPort({ hostId: 13, sourcePort: q.sourcePort, protocol: "udp" })).used, true);
    const moveJournal = await adminEvents.deployment({ id: q.id, deploymentId: move });
    const takeoverSteps = moveJournal?.tasks.find(task => task.sourceId === ingress.id)?.steps;
    assert.deepEqual(takeoverSteps?.map(step => step.kind), ["snapshot", "reassigned"]);
    assert.match(takeoverSteps?.[0].detail || "", /快照中同端口已有其他监听记录/);
    assert.match(takeoverSteps?.[1].detail || "", /已有其他监听记录/);
    await db.updateRuleRunningStatus(replacement.id, false);
    const afterCleanup = { reportId: "old-listener-after-cleanup", stats: [{ ruleId: ingress.id, bytesIn: 3, bytesOut: 5, connections: 1 }] };
    await post(13, "traffic", afterCleanup);
    assert.equal((await post(13, "traffic", afterCleanup)).duplicate, true);
    assert.deepEqual(await trafficSummary(), [[q.id, 13, 110, 216]], "an in-flight report remains attributable after the old row was released");
    await post(14, "traffic", { reportId: "wrong-host-retired-id", stats: [{ ruleId: ingress.id, bytesIn: 99, bytesOut: 99, connections: 1 }] });
    assert.deepEqual(await trafficSummary(), [[q.id, 13, 110, 216]], "a different Agent cannot claim the retired listener's traffic");
    assert.equal((await getRule(replacement.id)).isRunning, false, "a redirected report must not confirm the new listener");
    await db.updateRuleRunningStatus(replacement.id, true);
    const revertJournal = await adminEvents.deployment({ id: q.id, deploymentId: revert });
    assert.equal(revertJournal?.tasks.some(task => task.sourceId === ingress.id), false);

    // The seven-day UI journal may expire while an old host remains offline.
    // The durable fence still rejects a pre-edit cleanup report, but permits
    // a genuinely newer Agent cleanup after it reconnects.
    const { id: isolatedChain } = await groups.create({ name: "offline fence", groupMode: "chain", groupType: "host", members: [member(16, 0), member(18, 1)] });
    const isolatedMember = (await db.getForwardGroupById(isolatedChain))!.members.find((entry: any) => Number(entry.hostId) === 16)!;
    const isolated = await admin.create({ name: "fenced listener", forwardGroupId: isolatedChain, chainStartMemberId: isolatedMember.id,
      chainEndMemberId: isolatedMember.id, sourcePort: 31080, targetIp: ip(18), targetPort: 36123, protocol: "udp" });
    const [oldIsolated] = await children(isolated.id);
    await db.updateRuleRunningStatus(oldIsolated.id, true);
    const isolatedRun = requireDeploymentId(await admin.update({ id: isolated.id, sourcePort: 31081 }));
    const pending = await getRule(oldIsolated.id);
    await runtime.executeRaw('DELETE FROM "forward_rule_deployment_tasks" WHERE "deploymentId" = ?', [isolatedRun]);
    await runtime.executeRaw('DELETE FROM "forward_rule_deployments" WHERE "id" = ?', [isolatedRun]);
    assert.equal(await adminEvents.deployment({ id: isolated.id, deploymentId: isolatedRun }), null);
    const earlierRemoval = { ruleId: oldIsolated.id, issuedAt: Number(pending.pendingDeleteSinceMs) - 1, sourcePort: oldIsolated.sourcePort,
      targetPort: oldIsolated.targetPort, protocol: oldIsolated.protocol, actionOp: "remove", actionSucceeded: true, isRunning: false };
    assert.equal((await post(16, "rule-status", earlierRemoval)).ignored, true);
    assert.equal((await getRule(oldIsolated.id)).pendingDelete, true);
    const freshRemove = (await beat(16, { localState: { rules: [stateOf(oldIsolated)] } })).find(action => action.ruleId === oldIsolated.id && action.op === "remove");
    assert.ok(freshRemove && freshRemove.issuedAt > Number(pending.pendingDeleteSinceMs));
    await report(16, freshRemove);
    assert.equal(await db.getForwardRuleById(oldIsolated.id), undefined);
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
  assert.ok((await deployment()).supersededAt);
  const latest = await adminEvents.deployment({ id: q.id });
  assert.notEqual(latest?.id, deploymentId);
  assert.ok(latest?.tasks.every(task => !task.steps.length), "old action reports must not migrate into a new edit");
  assert.equal((await db.createSavedForwardChainRuntimeGate()(upstreamListener)).isEnabled, true);
  const [single] = await children(q.id);
  assert.deepEqual(await hostIds(q.id), [13]);
  assert.deepEqual([single.sourcePort, single.targetIp, single.targetPort], [q.sourcePort, ip(18), 36123]);
  await assert.rejects(() => admin.update({ id: q.id, targetLandingServiceId: null, targetIp: ip(13), targetPort: q.sourcePort }), /转发死循环/);
  await admin.update({ id: q.id, forwardGroupId: otherChain });
  assert.deepEqual([(await getRule(q.id)).chainStartMemberId, (await getRule(q.id)).chainEndMemberId], [null, null]);
  assert.deepEqual(await hostIds(q.id), [13, 15]);
  await checkReferences(13, q.sourcePort);
  await runtime.closeDatabase();
  await runtime.connectDatabase({ type: "sqlite", sqlite: { path: join(dir, "panel.db") } });
  assert.deepEqual((await taskFor(11, "retire")).steps.map(step => step.kind), ["dispatch", "succeeded", "released"]);
  assert.ok(Number((await runtime.queryRaw('SELECT COUNT(*) AS count FROM "forward_rule_traffic_redirects" WHERE "parentRuleId" = ?', [q.id]))[0].count) > 0);
  await runtime.executeRaw('INSERT INTO "forward_rule_traffic_redirects" ("sourceRuleId", "targetRuleId", "parentRuleId", "groupId", "memberId", "hostId", "wasAccounting") VALUES (999001, 999002, 999003, 1, 1, 1, 1)');
  assert.ok(await db.cleanOldRuleDeployments(Date.now() + 8 * 86400_000) > 0);
  assert.equal(Number((await runtime.queryRaw('SELECT COUNT(*) AS count FROM "forward_rule_traffic_redirects" WHERE "parentRuleId" = 999003'))[0].count), 0);
  assert.ok(Number((await runtime.queryRaw('SELECT COUNT(*) AS count FROM "forward_rule_traffic_redirects" WHERE "parentRuleId" = ?', [q.id]))[0].count) > 0,
    "a live business rule keeps its in-flight traffic redirects beyond the journal retention");
  assert.equal(await adminEvents.deployment({ id: q.id }), null);
  assert.equal(Number((await runtime.queryRaw('SELECT COUNT(*) AS count FROM "forward_rule_deployment_tasks"'))[0].count), 0);
});
