import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("landing SS edits only rebuild core changes and migrate after the target reports ready", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-landing-migration-"));
  try {
    const script = String.raw`
      import assert from "node:assert/strict";
      const runtime = await import("./server/dbRuntime.ts");
      const schema = await import("./server/dbSchema.ts");
      const db = await import("./server/db.ts");
      const { landingRouter } = await import("./server/routers/landing.ts");
      const { applyLandingMigrationStatus } = await import("./server/landingServiceMigration.ts");
      try {
        await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.TEST_LANDING_DB } });
        await schema.ensureDatabaseSchema();
        for (const id of [1, 2]) await runtime.executeRaw('INSERT INTO "users" ("id", "username", "password", "role") VALUES (?, ?, ?, ?)', [id, "user-" + id, "x", "user"]);
        for (const [id, owner] of [[11, 1], [12, 1], [13, 1], [14, 2]]) await runtime.executeRaw('INSERT INTO "hosts" ("id", "name", "ip", "ipv4", "userId", "agentVersion") VALUES (?, ?, ?, ?, ?, ?)', [id, "host-" + id, "198.51.100." + id, "198.51.100." + id, owner, "2.4.139"]);
        const owner = landingRouter.createCaller({ req: { headers: {} }, res: { clearCookie() {} }, user: { id: 1, username: "user-1", role: "user", accountEnabled: true }, authSession: null, authFailureReason: null });
        const initial = { hostId: 11, name: "A", protocol: "ss", method: "aes-256-gcm", password: "test-password", port: 35001, endpoint: "198.51.100.11", latencyTargetHost: "example.com", latencyTargetPort: 443 };
        const { id } = await owner.create(initial);
        await db.updateLandingService(id, { status: "running" });
        const ruleId = await db.createForwardRule({ userId: 1, hostId: 13, name: "uses SS", forwardType: "iptables", protocol: "both", sourcePort: 35002, targetIp: initial.endpoint, targetPort: initial.port, targetLandingServiceId: id, isEnabled: true, isRunning: true });
        const options = { ...initial, id, name: "new name", latencyTargetPort: 8443 };
        assert.equal((await owner.update(options)).action, "saved");
        assert.equal((await db.getLandingServiceById(id)).status, "running");
        assert.ok(!(await db.getLandingServiceById(id)).recreatePending);
        assert.ok((await db.getForwardRuleById(ruleId)).isRunning);
        const method = "2022-blake3-aes-128-gcm";
        await assert.rejects(() => owner.update({ ...options, method, protocol: "ss2022", password: "A".repeat(28) }), /16 字节/);
        assert.equal((await db.getLandingServiceById(id)).method, initial.method);
        const key = (await owner.random({ method })).password;
        assert.equal(Buffer.from(key, "base64").length, 16);
        const updated = { ...options, protocol: "ss2022", method, password: key };
        assert.equal((await owner.update(updated)).action, "rebuild");
        assert.ok((await db.getLandingServiceById(id)).recreatePending);
        await db.updateLandingService(id, { status: "running", recreatePending: false, previousPort: null });
        const destination = { ...updated, hostId: 12, endpoint: "198.51.100.12" };
        await assert.rejects(() => owner.update({ ...destination, hostId: 14 }), /无权/);
        const migration = await owner.update(destination);
        assert.equal(migration.action, "migration");
        const pending = await db.getLandingMigrationTarget(id);
        assert.ok(pending && pending.hostId === 12);
        assert.equal(migration.serviceId, pending.id, "follow the new deployment, not the old service's log");
        assert.deepEqual((await owner.list()).map(service => service.id), [id]);
        await assert.rejects(() => owner.toggle({ id, isEnabled: false }), /正在迁移/);
        await applyLandingMigrationStatus(id, pending.id, 12, false, "test deploy failed");
        assert.equal((await db.getLandingServiceById(id)).status, "running");
        assert.equal((await db.getForwardRuleById(ruleId)).targetLandingServiceId, id);
        assert.equal((await owner.list())[0].migration.status, "error");
        await owner.cancelMigration({ id });
        await applyLandingMigrationStatus(id, pending.id, 12, true);
        assert.equal((await db.getLandingServiceById(pending.id)).status, "removing");
        assert.equal((await db.getLandingServiceById(id)).status, "running");
        await db.deleteLandingService(pending.id);
        assert.equal((await owner.update(destination)).action, "migration");
        const target = await db.getLandingMigrationTarget(id);
        await applyLandingMigrationStatus(id, target.id, 11, true);
        assert.equal((await db.getLandingServiceById(id)).status, "running", "wrong host cannot complete migration");
        await applyLandingMigrationStatus(id, target.id, 12, true);
        assert.equal((await db.getLandingServiceById(target.id)).status, "running");
        assert.equal(await db.getLandingMigrationTarget(id), null);
        assert.equal((await db.getLandingServiceById(id)).status, "removing");
        const rule = await db.getForwardRuleById(ruleId);
        assert.equal(rule.targetLandingServiceId, target.id);
        assert.equal(rule.targetIp, destination.endpoint);
      } finally { await runtime.closeDatabase(); }
    `;
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      env: { ...process.env, DATABASE_TYPE: "sqlite", TEST_LANDING_DB: path.join(dir, "test.db") }, encoding: "utf8", timeout: 25_000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}\n${result.error ?? ""}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
