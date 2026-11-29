import assert from "node:assert/strict";
import test from "node:test";
import {
  getActiveHostNetworkProfile,
  HOST_NETWORK_PROFILE_IDLE_TIMEOUT_MS,
  reportHostNetworkProfile,
  startHostNetworkProfileTask,
} from "./hostNetworkProfileState";

test("a stalled network profile releases the UI without accepting late reports", async () => {
  const hostId = 1;
  const family = "ipv4";
  const task = startHostNetworkProfileTask({ hostId, family, mode: "full" });
  const report = { hostId, taskId: task.taskId, family, stage: "risk" } as const;
  assert.equal(await reportHostNetworkProfile({ ...report, status: "running" }), true);
  const running = getActiveHostNetworkProfile(hostId, family)!;
  const lastProgress = Date.parse(running.updatedAt);
  assert.equal(getActiveHostNetworkProfile(hostId, family, lastProgress + HOST_NETWORK_PROFILE_IDLE_TIMEOUT_MS - 1)?.status, "running");
  const expired = getActiveHostNetworkProfile(hostId, family, lastProgress + HOST_NETWORK_PROFILE_IDLE_TIMEOUT_MS)!;
  assert.equal(expired.status, "error");
  assert.equal(expired.steps.risk.status, "error");
  assert.equal(expired.steps.unlock.status, "pending");
  assert.equal(expired.updatedAt, running.updatedAt);
  assert.equal(await reportHostNetworkProfile({ ...report, status: "success" }), false);
  const retry = startHostNetworkProfileTask({ hostId, family, mode: "quick" });
  assert.notEqual(retry.taskId, task.taskId);
  assert.equal(await reportHostNetworkProfile({ ...report, status: "success" }), false);
  assert.equal(await reportHostNetworkProfile({ ...report, taskId: retry.taskId, status: "running" }), true);
});
