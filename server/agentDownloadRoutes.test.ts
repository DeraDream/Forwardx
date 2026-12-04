import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { registerAgentDownloadRoutes } from "./agentDownloadRoutes";

test("Agent public downloads isolate rejected promises and keep serving", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "forwardx-download-"));
  const assetPath = path.join(directory, "agent.tar.gz");
  fs.writeFileSync(assetPath, "test asset");
  let failInstall = true;
  let assetMode = "throw";
  let lookups = 0;
  const app = express();
  registerAgentDownloadRoutes(app, {
    assetNames: new Set(["agent.tar.gz"]),
    getInstallScript: async () => {
      if (failInstall) throw new Error("database password=secret; $(touch /tmp/should-not-run)");
      return "echo ready\n";
    },
    getAssetPath: async (version, asset) => {
      lookups++;
      assert.equal(version, "1.2.3");
      assert.equal(asset, "agent.tar.gz");
      if (assetMode === "throw") throw new Error("download failed");
      return assetMode === "null" ? null : assetMode === "missing" ? path.join(directory, "missing") : assetPath;
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const failed = await fetch(`${url}/api/agent/install.sh`);
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get("retry-after"), "10");
  assert.equal(failed.headers.get("cache-control"), "no-store");
  const script = await failed.text();
  assert.doesNotMatch(script, /secret|touch|password/);
  assert.equal(spawnSync("bash", ["-s"], { input: script }).status, 1);
  execFileSync("bash", ["-n"], { input: script });
  failInstall = false;
  assert.equal(await (await fetch(`${url}/api/agent/install.sh`)).text(), "echo ready\n");
  for (const mode of ["throw", "null", "missing"]) {
    assetMode = mode;
    const response = await fetch(`${url}/api/agent/assets/v1.2.3/agent.tar.gz`);
    assert.equal(response.status, 503, mode);
    assert.equal(await response.text(), "Agent asset not available");
  }
  const before = lookups;
  for (const route of ["latest/agent.tar.gz", "1.2.3/arbitrary.sh"]) {
    assert.equal((await fetch(`${url}/api/agent/assets/${route}`)).status, 404);
  }
  assert.equal(lookups, before);
  assetMode = "ok";
  const response = await fetch(`${url}/api/agent/assets/1.2.3/agent.tar.gz`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-disposition")!, /agent.tar.gz/);
  assert.equal(await response.text(), "test asset");
});
