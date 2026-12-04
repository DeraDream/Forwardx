import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isSecureEnrollmentRequest } from "./agentEnrollmentRoutes";
import { generateAgentEnrollmentScript } from "./agentEnrollmentScript";
import { buildAgentEnrollmentCommand, enrollmentPanelUrl } from "../client/src/lib/agentEnrollment";

const key = `fxe_${"a".repeat(32)}_${"b".repeat(64)}`;
test("enrollment transport rejects remote HTTP and shell commands preserve secrets as arguments", () => {
  for (const value of ["http://remote.example", "ftp://example.com", "https://user:pass@example.com", "https://example.com/?key=secret", "https://example.com/#secret"]) assert.equal(enrollmentPanelUrl(value), null, value);
  assert.equal(enrollmentPanelUrl("https://panel.example.com/"), "https://panel.example.com");
  assert.equal(enrollmentPanelUrl("http://127.0.0.1:9810"), "http://127.0.0.1:9810");
  assert.equal(buildAgentEnrollmentCommand("http://remote.example", key, "standard"), null);
  for (const flavor of ["standard", "iptables-only"] as const) {
    const command = buildAgentEnrollmentCommand("https://panel.example.com", key, flavor, "/root/package ' quoted")!;
    assert.equal(spawnSync("bash", ["-n"], { input: command }).status, 0);
    assert.match(command, /pipefail/);
    assert.match(command, /--max-redirs 0/);
  }
  const request = (secure: boolean, hostname: string, ip: string) => ({ secure, hostname, ip }) as any;
  assert.equal(isSecureEnrollmentRequest(request(false, "remote.example", "127.0.0.1")), false, "local reverse-proxy socket alone is not proof of HTTPS");
  assert.equal(isSecureEnrollmentRequest(request(false, "127.0.0.1", "198.51.100.1")), false);
  assert.equal(isSecureEnrollmentRequest(request(false, "127.0.0.1", "127.0.0.1")), true);
  assert.equal(isSecureEnrollmentRequest(request(true, "remote.example", "198.51.100.1")), true);
  const script = generateAgentEnrollmentScript("https://panel.example.com/'quoted");
  assert.equal(spawnSync("bash", ["-n"], { input: script }).status, 0);
  assert.doesNotMatch(script, /apt-get|yum install|wget.*gost|curl.*gost/);
});

test("enrollment quotas, identities, revocation, rollback, HTTP routes and both installer branches", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-enrollment-"));
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { runEnrollmentRegression } from './server/agentEnrollment.fixture.ts';
      try { await runEnrollmentRegression(); console.log('enrollment regression passed'); process.exit(0); }
      catch (error) { console.error(error); process.exit(1); }
    `], { encoding: "utf8", timeout: 90_000, env: { ...process.env, FORWARDX_ENROLLMENT_TEST_DIR: directory, DATABASE_TYPE: "sqlite", DATABASE_CONFIG_PATH: path.join(directory, "database.json"), SQLITE_PATH: path.join(directory, "enrollment.db") } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /enrollment regression passed/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
