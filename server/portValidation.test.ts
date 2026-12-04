import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { CONFIG_PORT_COLUMNS, assertIntegerConfigPorts } from "./portValidation";
import { repairSqliteFractionalPorts } from "./fractionalPortRepair";
import { ensureDatabaseSchema, getDatabaseTableDefs } from "./dbSchema";

test("configuration port guards reject fractions and invalid values, retaining null/zero sentinels", () => {
  const definitions = getDatabaseTableDefs();
  for (const [table, columns] of Object.entries(CONFIG_PORT_COLUMNS)) {
    const definition = definitions.find(item => item.name === table)!;
    assert.ok(definition, table);
    for (const field of columns) {
      assert.ok(definition.columns.some(column => column.name === field && column.type === "int"), `${table}.${field}`);
      for (const value of [0, 1, 65535, "443", null, undefined]) assert.doesNotThrow(() => assertIntegerConfigPorts(table, { [field]: value }));
      for (const value of [80.5, "80.5", NaN, Infinity, -1, 65536, "", false, {}, []]) {
        assert.throws(() => assertIntegerConfigPorts(table, { [field]: value }), /整数/);
      }
    }
  }
});

test("legacy SQLite fractional ports are repaired transactionally with original values retained", () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.exec(`
      CREATE TABLE system_settings (key TEXT PRIMARY KEY, value TEXT, updatedAt INTEGER);
      CREATE TABLE forward_rules (id INTEGER PRIMARY KEY, sourcePort INTEGER, targetPort INTEGER, gostRelayPort INTEGER, tunnelExitPort INTEGER, udpOverTcpPort INTEGER);
      INSERT INTO forward_rules VALUES (1, 12000.9, 443.5, NULL, 0, 65535), (2, 12001, 80, NULL, NULL, NULL);
      CREATE TABLE tunnels (id INTEGER PRIMARY KEY, listenPort INTEGER, mimicPort INTEGER);
      INSERT INTO tunnels VALUES (1, 13000.5, 0);
    `);
    const repaired = repairSqliteFractionalPorts(sqlite);
    assert.equal(repaired.length, 3);
    assert.deepEqual(sqlite.prepare('SELECT sourcePort, targetPort, gostRelayPort, tunnelExitPort FROM forward_rules WHERE id = 1').get(), { sourcePort: 12000, targetPort: 443, gostRelayPort: null, tunnelExitPort: 0 });
    const original = sqlite.prepare('SELECT value FROM system_settings WHERE key = ?').get("portRepair:v1:forward_rules:1:targetPort") as { value: string };
    assert.equal(JSON.parse(original.value).before, 443.5);
    assert.deepEqual(repairSqliteFractionalPorts(sqlite), []);
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS count FROM system_settings').get() as { count: number }).count, 3);
    // A conflicting legacy repair must roll back both earlier repairs and
    // their audit records, not leave a partially migrated configuration.
    sqlite.exec('CREATE UNIQUE INDEX unique_source ON forward_rules(sourcePort); UPDATE forward_rules SET sourcePort = 12000.5 WHERE id = 2; UPDATE tunnels SET listenPort = 14000.5');
    assert.throws(() => repairSqliteFractionalPorts(sqlite), /UNIQUE/);
    assert.equal((sqlite.prepare('SELECT sourcePort FROM forward_rules WHERE id = 2').get() as { sourcePort: number }).sourcePort, 12000.5);
    assert.equal((sqlite.prepare('SELECT listenPort FROM tunnels').get() as { listenPort: number }).listenPort, 14000.5);
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS count FROM system_settings').get() as { count: number }).count, 3);
  } finally { sqlite.close(); }
});

test("fractional ports quarantine dependent rules and do not collide with live landing services", async () => {
  const sqlite = new Database(":memory:");
  try {
    await ensureDatabaseSchema(sqlite);
    sqlite.exec(`
      INSERT INTO hosts (id, name, ip, userId) VALUES (1, 'host', '192.0.2.1', 1);
      INSERT INTO tunnels (id, name, entryHostId, exitHostId, listenPort, userId, isEnabled, isRunning) VALUES (1, 'bad-tunnel', 1, 1, 12000.5, 1, 1, 1);
      INSERT INTO forward_rules (id, hostId, name, sourcePort, targetIp, targetPort, userId, isEnabled, isRunning, tunnelId) VALUES (1, 1, 'tunnel-rule', 15001, 'example.com', 443, 1, 1, 1, 1), (2, 1, 'unrelated', 15002, 'example.com', 443, 1, 1, 1, NULL), (3, 1, 'bad-target', 15003, 'example.com', 443.5, 1, 1, 1, NULL);
      INSERT INTO forward_rules (id, hostId, name, sourcePort, targetIp, targetPort, userId, isEnabled, isRunning, targetRuleId) VALUES (4, 1, 'dependent', 15004, 'example.com', 443, 1, 1, 1, 3);
      INSERT INTO landing_services (id, hostId, userId, name, protocol, method, password, port, isEnabled) VALUES (1, 1, 1, 'valid', 'ss', 'aes-128-gcm', 'password', 443, 1), (2, 1, 1, 'bad', 'ss', 'aes-128-gcm', 'password', 443.5, 1);
      INSERT INTO forward_rules (id, hostId, name, sourcePort, targetIp, targetPort, userId, isEnabled, isRunning, targetLandingServiceId) VALUES (5, 1, 'landing-dependent', 15005, 'example.com', 443, 1, 1, 1, 2);
    `);
    const repairs = repairSqliteFractionalPorts(sqlite);
    assert.equal(repairs.length, 3);
    assert.ok(repairs.every(repair => repair.quarantined));
    assert.deepEqual(sqlite.prepare('SELECT id, isEnabled, isRunning FROM forward_rules ORDER BY id').all(), [
      { id: 1, isEnabled: 0, isRunning: 0 }, { id: 2, isEnabled: 1, isRunning: 1 }, { id: 3, isEnabled: 0, isRunning: 0 }, { id: 4, isEnabled: 0, isRunning: 0 }, { id: 5, isEnabled: 0, isRunning: 0 },
    ]);
    const landing = sqlite.prepare('SELECT port, isEnabled FROM landing_services WHERE id = 2').get() as { port: number; isEnabled: number };
    assert.equal(landing.isEnabled, 0);
    assert.notEqual(landing.port, 443);
    assert.equal((sqlite.prepare('SELECT isEnabled FROM tunnels WHERE id = 1').get() as { isEnabled: number }).isEnabled, 0);
    assert.deepEqual(repairSqliteFractionalPorts(sqlite), []);
  } finally { sqlite.close(); }
});

test("rule/tunnel API and repository writers reject fractional ports before changing configuration", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-integer-ports-"));
  const script = String.raw`
    import assert from "node:assert/strict";
    const runtime = await import("./server/dbRuntime.ts");
    const schema = await import("./server/dbSchema.ts");
    const rules = await import("./server/routers/rules.ts");
    const tunnels = await import("./server/routers/tunnels.ts");
    const ruleRepo = await import("./server/repositories/forwardRuleRepository.ts");
    const tunnelRepo = await import("./server/repositories/tunnelRepository.ts");
    try {
      await runtime.connectDatabase({ type: "sqlite", sqlite: { path: process.env.FORWARDX_TEST_DB } });
      await schema.ensureDatabaseSchema();
      const context = { req: { headers: {} }, res: {}, user: { id: 1, username: "admin", role: "admin", accountEnabled: true }, authSession: null, authFailureReason: null };
      const ruleCaller = rules.rulesRouter.createCaller(context);
      const tunnelCaller = tunnels.tunnelsRouter.createCaller(context);
      const rule = { hostId: 1, name: "test", sourcePort: 12000, targetIp: "127.0.0.1", targetPort: 443 };
      const badRequest = error => error.code === "BAD_REQUEST" && error.cause?.issues?.some(issue => issue.expected === "integer");
      for (const field of ["sourcePort", "targetPort", "gostRelayPort", "udpOverTcpPort"]) {
        await assert.rejects(() => ruleCaller.create({ ...rule, [field]: 1234.5 }), badRequest, field);
        await assert.rejects(() => ruleCaller.update({ id: 1, [field]: 1234.5 }), badRequest, field);
      }
      await assert.rejects(() => ruleCaller.update({ id: 1, tunnelExitPort: 1234.5 }), badRequest);
      await assert.rejects(() => ruleCaller.checkPort({ hostId: 1, sourcePort: 1234.5 }), badRequest);
      await assert.rejects(() => tunnelCaller.create({ name: "test", entryHostId: 1, exitHostId: 2, listenPort: 1234.5 }), badRequest);
      await assert.rejects(() => tunnelCaller.update({ id: 1, listenPort: 1234.5 }), badRequest);
      await assert.rejects(() => runtime.insertAndGetId("forward_rules", { ...rule, sourcePort: 1234.5 }), /整数/);
      await assert.rejects(() => ruleRepo.createForwardRule({ ...rule, sourcePort: 1234.5, userId: 1 }), /整数/);
      await assert.rejects(() => ruleRepo.updateForwardRule(1, { targetPort: 443.5 }), /整数/);
      await assert.rejects(() => tunnelRepo.createTunnel({ name: "test", listenPort: 1234.5, entryHostId: 1, exitHostId: 2, userId: 1 }), /整数/);
      await assert.rejects(() => tunnelRepo.updateTunnel(1, { listenPort: 1234.5 }), /整数/);
      await assert.rejects(() => tunnelRepo.createTunnelHops(1, [{ hostId: 1, listenPort: 1234.5 }]), /整数/);
      await assert.rejects(() => tunnelRepo.replaceTunnelExitNodes(1, [{ hostId: 2, seq: 0, listenPort: 1234.5 }]), /整数/);
      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS count FROM forward_rules'))[0].count, 0);
      assert.equal((await runtime.queryRaw('SELECT COUNT(*) AS count FROM tunnels'))[0].count, 0);
      // Schema initialization also repairs directly restored legacy databases.
      await runtime.executeRaw('INSERT INTO forward_rules (hostId, name, sourcePort, targetIp, targetPort, userId) VALUES (1, ?, 12000.5, ?, 443.5, 1)', ["legacy", "127.0.0.1"]);
      await schema.ensureDatabaseSchema();
      const row = (await runtime.queryRaw('SELECT sourcePort, targetPort FROM forward_rules'))[0];
      assert.deepEqual(row, { sourcePort: 12000, targetPort: 443 });
      console.log("integer port regression passed");
    } catch (error) { console.error(error); process.exit(1); }
    process.exit(0);
  `;
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(), encoding: "utf8", timeout: 60_000,
      env: { ...process.env, FORWARDX_TEST_DB: path.join(directory, "ports.db"), DATABASE_CONFIG_PATH: path.join(directory, "database.json"), DATABASE_TYPE: "sqlite" },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /integer port regression passed/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
