import assert from "node:assert/strict";
import test from "node:test";
import { resolveLandingServiceStatus } from "./landingServiceStatus";

test("Agent offline or unavailable does not present a previous landing startup as live", () => {
  const last = { status: "running", isEnabled: true };
  const offline = resolveLandingServiceStatus({ ...last, agentOnline: false });
  assert.equal(offline.label, "Agent 离线");
  assert.match(offline.title, /上次：运行中/);
  assert.equal(resolveLandingServiceStatus(last).label, "待确认");
  assert.equal(resolveLandingServiceStatus({ ...last, agentOnline: true }).label, "运行中");
});

test("host pause and service disable are pending until an Agent confirms removal", () => {
  const online = { agentOnline: true, isEnabled: true };
  assert.equal(resolveLandingServiceStatus({ ...online, status: "running", hostPaused: true }).label, "停用中");
  assert.equal(resolveLandingServiceStatus({ ...online, status: "stopping", isEnabled: false }).label, "停用中");
  assert.equal(resolveLandingServiceStatus({ ...online, status: "disabled", hostPaused: true }).label, "已停用");
  assert.equal(resolveLandingServiceStatus({ ...online, status: "error", isEnabled: false }).label, "错误");
  assert.equal(resolveLandingServiceStatus({ isExternal: true, isEnabled: true }).label, "外部");
});
