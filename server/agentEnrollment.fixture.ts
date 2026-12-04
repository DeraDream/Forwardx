import assert from "node:assert/strict";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import express from "express";
import * as runtime from "./dbRuntime";
import { ensureDatabaseSchema } from "./dbSchema";
import * as enrollment from "./agentEnrollment";
import { agentTokensRouter } from "./routers/agentTokens";
import { getAgentAuthTokenCandidates, getAgentTokenByToken, deleteAgentToken } from "./repositories/tokenRepository";
import { generateAgentEnrollmentScript } from "./agentEnrollmentScript";
import { agentRouter } from "./agentRoutes";
import { encryptPayload, decryptPayload } from "./agentCrypto";

const execute = promisify(execFile);
const dir = process.env.FORWARDX_ENROLLMENT_TEST_DIR!;
const identity = (number: number) => number.toString(16).padStart(64, "0");
const counts = async () => {
  const count = async (table: string) => Number((await runtime.queryRaw<{ count: number }>(`SELECT COUNT(*) AS count FROM "${table}"`))[0].count);
  return { hosts: await count("hosts"), tokens: await count("agent_tokens"), claims: await count("agent_enrollment_claims") };
};
const issue = (name: string, maxHosts = 20) => enrollment.createAgentEnrollmentKey(1, { name, maxHosts, expiresInHours: 24 });
const claim = (key: string, id: number) => enrollment.claimAgentEnrollment(key, { registrationId: identity(id), hostname: `machine-${id}` });

export async function runEnrollmentRegression() {
  await runtime.connectDatabase({ type: "sqlite", sqlite: { path: path.join(dir, "enrollment.db") } });
  await ensureDatabaseSchema();
  await runtime.executeRaw('INSERT INTO users (id, username, password, role, accountEnabled) VALUES (1, ?, ?, ?, 1), (2, ?, ?, ?, 1)', ["admin", "unused", "admin", "user", "unused", "user"]);
  assert.equal(await enrollment.getAgentEnrollmentEnabled(), false);
  const first = await issue("same-instance", 1);
  await assert.rejects(() => claim(first.key, 1), /已关闭/);
  assert.deepEqual(await counts(), { hosts: 0, tokens: 0, claims: 0 });
  await enrollment.setAgentEnrollmentEnabled(true);
  const retries = await Promise.all(Array.from({ length: 12 }, () => claim(first.key, 1)));
  assert.equal(new Set(retries.map(result => result.token)).size, 1);
  assert.equal(new Set(retries.map(result => result.hostId)).size, 1);
  assert.deepEqual(await counts(), { hosts: 1, tokens: 1, claims: 1 });
  await assert.rejects(() => claim(first.key, 2), /上限/);
  assert.equal((await claim(first.key, 1)).hostId, retries[0].hostId, "full quota must still permit idempotent retry");
  assert.equal(await getAgentTokenByToken(first.key), undefined);
  assert.equal((await getAgentAuthTokenCandidates()).includes(first.key), false);
  const summary = await enrollment.listAgentEnrollmentKeys();
  assert.equal(JSON.stringify(summary).includes(first.key), false);
  assert.equal(JSON.stringify(summary).includes("secretHash"), false);
  const members = await enrollment.listAgentEnrollmentMembers(first.id);
  assert.equal(members.items.length, 1);
  assert.equal(members.items[0].name, "machine-1");
  assert.equal(JSON.stringify(members).includes(retries[0].token), false);
  assert.equal(JSON.stringify(members).includes(identity(1)), false);
  const stored = (await runtime.queryRaw<any>('SELECT * FROM agent_enrollment_keys WHERE id = ?', [first.id]))[0];
  assert.notEqual(stored.secretHash, first.key);
  assert.equal(stored.secretHash.length, 64);

  const quota = await issue("concurrent", 5);
  const attempts = await Promise.allSettled(Array.from({ length: 18 }, (_, index) => claim(quota.key, index + 20)));
  const successful = attempts.filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof claim>>> => result.status === "fulfilled");
  assert.equal(successful.length, 5);
  assert.equal(new Set(successful.map(result => result.value.token)).size, 5, "different instances must not share a runtime Token");
  assert.equal(new Set(successful.map(result => result.value.hostId)).size, 5);
  assert.equal((await enrollment.listAgentEnrollmentMembers(quota.id, 2, 2)).items.length, 2);
  assert.equal((await enrollment.listAgentEnrollmentKeys(2, 1))[0].id, first.id);
  assert.equal((await enrollment.listAgentEnrollmentKeys()).find(row => row.id === quota.id)!.usedCount, 5);
  await assert.rejects(() => enrollment.updateAgentEnrollmentKey(quota.id, { maxHosts: 4 }), /已接入数量/);
  await enrollment.updateAgentEnrollmentKey(quota.id, { isEnabled: false });
  await assert.rejects(() => claim(quota.key, 20), /停用/);
  await enrollment.updateAgentEnrollmentKey(quota.id, { isEnabled: true, maxHosts: 6 });
  const rotated = await enrollment.rotateAgentEnrollmentKey(quota.id);
  await assert.rejects(() => claim(quota.key, 99), /无效/);
  await claim(rotated.key, 99);
  const beforeGlobalDisable = await counts();
  await enrollment.setAgentEnrollmentEnabled(false);
  await assert.rejects(() => claim(rotated.key, 100), /关闭/);
  assert.ok(await getAgentTokenByToken(retries[0].token), "disabling enrollment must not revoke runtime credentials");
  await enrollment.setAgentEnrollmentEnabled(true);
  assert.deepEqual(await counts(), beforeGlobalDisable);

  const expired = await issue("expired");
  await runtime.executeRaw('UPDATE agent_enrollment_keys SET expiresAt = ? WHERE id = ?', [Math.floor(Date.now() / 1000) - 1, expired.id]);
  await assert.rejects(() => claim(expired.key, 101), /过期/);
  await enrollment.updateAgentEnrollmentKey(expired.id, { expiresInHours: 1 });
  await claim(expired.key, 101);
  await runtime.executeRaw('UPDATE users SET accountEnabled = 0 WHERE id = 1');
  await assert.rejects(() => claim(expired.key, 102), /管理员不可用/);
  await runtime.executeRaw('UPDATE users SET accountEnabled = 1 WHERE id = 1');
  await assert.rejects(() => enrollment.createAgentEnrollmentKey(2, { name: "not-admin", maxHosts: 1, expiresInHours: 1 }), /管理员不可用/);

  const rollback = await issue("rollback", 1);
  const beforeRollback = await counts();
  await runtime.executeRaw("CREATE TRIGGER enrollment_fail BEFORE INSERT ON agent_enrollment_claims BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
  await assert.rejects(() => claim(rollback.key, 103), /test rollback/);
  await runtime.executeRaw('DROP TRIGGER enrollment_fail');
  assert.deepEqual(await counts(), beforeRollback);
  assert.equal((await enrollment.listAgentEnrollmentKeys()).find(row => row.id === rollback.id)!.usedCount, 0);
  await claim(rollback.key, 103);

  const originalToken = (await getAgentTokenByToken(retries[0].token))!;
  await deleteAgentToken(originalToken.id);
  const beforeDeletedRetry = await counts();
  await assert.rejects(() => claim(first.key, 1), /删除或解绑/);
  assert.deepEqual(await counts(), beforeDeletedRetry, "deleted identities must not resurrect credentials");

  const context = (role: string) => ({ req: { headers: {} }, res: { clearCookie() {} }, user: { id: role === "admin" ? 1 : 2, username: role, role, accountEnabled: true }, authSession: null, authFailureReason: null });
  const userCaller = agentTokensRouter.createCaller(context("user") as any);
  for (const action of [() => userCaller.enrollmentStatus(), () => userCaller.setEnrollmentEnabled({ enabled: true }), () => userCaller.createEnrollmentKey({ name: "bad", maxHosts: 1, expiresInHours: 1 }), () => userCaller.rotateEnrollmentKey({ id: quota.id }), () => userCaller.enrollmentMembers({ id: quota.id }), () => userCaller.updateEnrollmentKey({ id: quota.id, isEnabled: false })]) {
    await assert.rejects(action, error => (error as any).code === "FORBIDDEN");
  }
  const adminCaller = agentTokensRouter.createCaller(context("admin") as any);
  assert.equal((await adminCaller.enrollmentStatus()).enabled, true);
  await assert.rejects(() => adminCaller.createEnrollmentKey({ name: "bad", maxHosts: 1.5, expiresInHours: 1 }), error => (error as any).code === "BAD_REQUEST");
  await exerciseHttpAndInstaller(dir);
}

async function exerciseHttpAndInstaller(directory: string) {
  const app = express();
  app.use(express.json({ limit: "16kb" }));
  let installerGets = 0;
  let redirects = false;
  let leakedRedirects = 0;
  app.post("/api/agent/enroll", (_req, res, next) => redirects ? res.redirect(307, "/capture") : next());
  app.all("/capture", (_req, res) => { leakedRedirects++; res.json({}); });
  app.get("/api/agent/install.sh", (req, res) => {
    installerGets++;
    assert.equal(req.headers.authorization, undefined, "do not send enrollment key when fetching installer");
    res.type("text/plain").send('#!/bin/bash\nset -eu\nprintf "%s|%s" "$1" "$2" > "$TEST_INSTALL_OUT"\n[ "${TEST_INSTALL_FAIL:-0}" = 0 ]\n');
  });
  app.use(agentRouter);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const panel = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const scriptPath = path.join(directory, "bootstrap.sh");
  let bootstrap = generateAgentEnrollmentScript(panel);
  // CI can run as an unprivileged user: only this sandbox fixture bypasses the
  // root guard; both installers below are mocks that write inside directory.
  if (process.getuid?.() !== 0) bootstrap = bootstrap.replace('if os.geteuid() != 0:', 'if False: # sandbox fixture');
  fs.writeFileSync(scriptPath, bootstrap);
  const bootstrapKey = await issue("bootstrap", 10);
  const env = { ...process.env, FORWARDX_ENROLLMENT_KEY: bootstrapKey.key, FORWARDX_ENROLLMENT_STATE_DIR: path.join(directory, "bootstrap-state"), FORWARDX_ENROLLMENT_CONFIG_PATH: path.join(directory, "test-config.json"), FORWARDX_HOST_NAME: "bootstrap-host", TEST_INSTALL_OUT: path.join(directory, "installer-out"), NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" };
  const run = (args = ["standard"], overrides: Record<string, string> = {}) => execute("bash", [scriptPath, ...args], { env: { ...env, ...overrides }, timeout: 30_000 });
  try {
    const scriptResponse = await fetch(panel + "/api/agent/discovery.sh");
    assert.equal(scriptResponse.status, 200);
    assert.match(await scriptResponse.text(), /PANEL_URL_DEFAULT=/);
    assert.equal(scriptResponse.headers.get("cache-control"), "no-store");
    const before = await counts();
    await assert.rejects(() => run(["iptables-only", path.join(directory, "missing")]), /本地轻量安装包/);
    await assert.rejects(() => run(["standard"], { PANEL_URL: "http://198.51.100.1" }), /禁止.*HTTP/);
    assert.deepEqual(await counts(), before);
    await assert.rejects(() => run(["standard"], { TEST_INSTALL_FAIL: "1" }), /安装未完成/);
    const stateFile = fs.readdirSync(env.FORWARDX_ENROLLMENT_STATE_DIR).find(name => name.endsWith(".json"))!;
    const statePath = path.join(env.FORWARDX_ENROLLMENT_STATE_DIR, stateFile);
    const saved = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(fs.statSync(statePath).mode & 0o777, 0o600);
    assert.match(saved.registrationId, /^[a-f0-9]{64}$/);
    assert.match(saved.token, /^[a-f0-9]{64}$/);
    assert.equal((await counts()).hosts, before.hosts + 1);
    await enrollment.setAgentEnrollmentEnabled(false);
    const retry = await run();
    assert.equal(retry.stdout.includes(saved.token) || retry.stdout.includes(bootstrapKey.key), false);
    assert.equal(fs.readFileSync(env.TEST_INSTALL_OUT, "utf8"), `install|${saved.token}`);
    assert.equal((await counts()).hosts, before.hosts + 1, "installer retry must reuse local credential even after bootstrap is disabled");
    await enrollment.setAgentEnrollmentEnabled(true);
    fs.writeFileSync(env.FORWARDX_ENROLLMENT_CONFIG_PATH, JSON.stringify({ panelUrl: panel, token: saved.token }));
    await run();
    assert.equal(fs.readFileSync(env.TEST_INSTALL_OUT, "utf8"), `upgrade|${saved.token}`);
    fs.unlinkSync(env.FORWARDX_ENROLLMENT_CONFIG_PATH);

    // The normal encrypted registration updates the pre-reserved host instead
    // of creating a second host or changing any other instance's identity.
    const response = await fetch(panel + "/api/agent/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(encryptPayload({ token: saved.token, ip: "198.51.100.77", ipv4: "198.51.100.77", agentVersion: "2.2.253", osInfo: "Linux" }, saved.token)) });
    assert.equal(response.status, 200, await response.clone().text());
    const registered = decryptPayload(await response.json(), saved.token);
    assert.equal(registered.hostId, saved.hostId);
    assert.equal((await counts()).hosts, before.hosts + 1);

    const lightPackage = path.join(directory, "light-package");
    fs.mkdirSync(lightPackage);
    fs.writeFileSync(path.join(lightPackage, "install.sh"), '#!/bin/bash\nset -eu\nprintf "light|%s|%s" "$FORWARDX_PANEL_URL" "$FORWARDX_AGENT_TOKEN" > "$TEST_INSTALL_OUT"\n');
    fs.writeFileSync(path.join(lightPackage, "forwardx-agent"), "offline binary fixture");
    fs.writeFileSync(path.join(lightPackage, "forwardx-menu"), "offline menu fixture");
    const beforeLight = installerGets;
    await run(["iptables-only", lightPackage], { FORWARDX_ENROLLMENT_STATE_DIR: path.join(directory, "light-state") });
    assert.equal(installerGets, beforeLight, "lightweight enrollment must never fetch the standard installer");
    assert.ok(fs.readFileSync(env.TEST_INSTALL_OUT, "utf8").startsWith(`light|${panel}|`));

    redirects = true;
    await assert.rejects(() => run(["standard"], { FORWARDX_ENROLLMENT_STATE_DIR: path.join(directory, "redirect-state") }), /HTTP 307/);
    assert.equal(leakedRedirects, 0);
    redirects = false;
    const insecure = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = httpRequest(panel + "/api/agent/enroll", { method: "POST", headers: { Host: "remote.example.com", "Content-Type": "application/json", Authorization: `Bearer ${bootstrapKey.key}` } }, response => {
        let body = ""; response.setEncoding("utf8"); response.on("data", chunk => { body += chunk; }); response.on("end", () => resolve({ status: response.statusCode!, body }));
      });
      request.on("error", reject);
      request.end(JSON.stringify({ registrationId: identity(901), hostname: "http-remote" }));
    });
    assert.equal(insecure.status, 403);
    assert.match(insecure.body, /HTTPS/);
    const deniedRuntimeToken = await fetch(panel + "/api/agent/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(encryptPayload({ token: bootstrapKey.key, ip: "198.51.100.88" }, bootstrapKey.key)) });
    assert.equal(deniedRuntimeToken.status, 401, "enrollment keys must not authenticate runtime Agent APIs");
    const badInput = await fetch(panel + "/api/agent/enroll", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${bootstrapKey.key}` }, body: JSON.stringify({ registrationId: "public-hostname", hostname: "bad" }) });
    assert.equal(badInput.status, 400);
    let status = 0;
    for (let index = 0; index < 65; index++) status = (await fetch(panel + "/api/agent/enroll", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status;
    assert.equal(status, 429);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}
