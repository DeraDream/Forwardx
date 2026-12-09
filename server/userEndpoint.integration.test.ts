import test from "node:test";
import assert from "node:assert/strict";

test("observer is per user, saves with host edits and uses existing Agent Ping", async () => {
  // The schema dialect is selected on first import. Never depend on the
  // developer's .env or the release runner's default database kind.
  process.env.DATABASE_TYPE = "sqlite";
  const { connectDatabase } = await import("./dbRuntime");
  const { ensureDatabaseSchema } = await import("./dbSchema");
  const { createHost } = await import("./repositories/hostRepository");
  const { createUser } = await import("./repositories/userRepository");
  const { userEndpointRouter } = await import("./routers/userEndpoint");
  const { hostsRouter } = await import("./routers/hosts");
  const { completeLookingGlassAgentTask, takeLookingGlassAgentTasks } =
    await import("./lookingGlassAgentTasks");
  const { pingAverage } = await import("./userEndpoint");
  await connectDatabase({ type: "sqlite", sqlite: { path: ":memory:" } });
  await ensureDatabaseSchema();
  const uid = await createUser({ username: "observer", password: "test" });
  const other = await createUser({ username: "other", password: "test" });
  const host = (userId: number, name: string, ip: string) =>
    createHost({
      userId,
      name,
      ip,
      agentToken: name,
      agentVersion: "2.2.258",
      isOnline: true,
      lastHeartbeat: new Date(),
    } as any);
  const nas = await host(uid, "NAS", "192.168.2.1");
  const entry = await host(uid, "entry", "1.1.1.1");
  const hidden = await host(other, "hidden", "8.8.8.8");
  const ctx = (id: number) =>
    ({ user: { id, role: "user" }, req: { headers: {} } }) as any;
  const edit = hostsRouter.createCaller(ctx(uid));
  const observe = userEndpointRouter.createCaller(ctx(uid));
  assert.equal(await observe.selected(), null);
  await assert.rejects(
    hostsRouter
      .createCaller(ctx(other))
      .update({ id: nas, userEndpoint: true }),
  );
  await edit.update({ id: nas, userEndpoint: true });
  assert.equal(await observe.selected(), nas);
  const { buildEndpointPlans } = await import("./endpointMonitoring");
  const { getAllSettings } = await import("./repositories/settingsRepository");
  const { createForwardRule, updateForwardRule } = await import(
    "./repositories/forwardRuleRepository"
  );
  const ruleId = await createForwardRule({
    userId: uid,
    hostId: entry,
    name: "monitored rule",
    sourcePort: 12345,
    targetIp: "1.0.0.1",
    targetPort: 443,
    isEnabled: true,
  } as any);
  const plans = await buildEndpointPlans(await getAllSettings());
  assert.deepEqual(
    plans.map((p) => [p.sourceId, p.entries.map((e) => e.id)]),
    [[nas, [entry]]],
  );
  await updateForwardRule(ruleId, { isEnabled: false });
  assert.deepEqual(await buildEndpointPlans(await getAllSettings()), []);
  assert.equal(
    await userEndpointRouter.createCaller(ctx(other)).selected(),
    null,
  );
  const first = await observe.measure({ hostIds: [entry, hidden] });
  assert.deepEqual(
    first?.entries.map((e) => e.id),
    [entry],
  );
  const [task] = takeLookingGlassAgentTasks(nas);
  assert.ok(task, JSON.stringify(first));
  assert.equal(task.method, "ping");
  assert.equal(task.target, "1.1.1.1");
  completeLookingGlassAgentTask(nas, {
    ...task,
    output: "rtt min/avg/max/mdev = 11.2/12.5/13.8/1.1 ms",
    exitCode: 0,
    timedOut: false,
    durationMs: 3000,
    startedAt: task.createdAt,
    finishedAt: new Date().toISOString(),
  });
  assert.equal(
    (await observe.measure({ hostIds: [entry] }))?.entries[0].label,
    "12.5 ms",
  );
  assert.deepEqual(takeLookingGlassAgentTasks(nas), []);
  await edit.update({ id: entry, userEndpoint: true });
  await edit.update({ id: nas, userEndpoint: false });
  assert.equal(await observe.selected(), entry);
  await edit.update({ id: entry, userEndpoint: false });
  assert.equal(await observe.measure({ hostIds: [entry] }), null);
  assert.equal(pingAverage("100% packet loss"), null);
});
