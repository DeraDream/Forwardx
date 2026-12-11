import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { localizedPanelMessage } from "../shared/panelLogDisplay";

test("optional display translation preserves unknown logs and distinguishes remove receipts", () => {
  const prefix = '[Rule] status rule=208 host=14 port=38892 running=false';
  assert.match(localizedPanelMessage(prefix), /当前未运行/);
  assert.match(localizedPanelMessage(`${prefix} actionOp=remove outcome=succeeded issuedAt=123`), /Agent 已确认移除成功/);
  assert.match(localizedPanelMessage(`${prefix} actionOp=remove outcome=skipped issuedAt=123`), /已跳过旧清理指令/);
  const old = '[AgentHeartbeat] 节点 #1｜配置一致（status=stable）';
  assert.equal(localizedPanelMessage(old), old);
  assert.equal(localizedPanelMessage('[Plugin] host=3'), '[Plugin] host=3');
  assert.doesNotMatch(localizedPanelMessage('[AgentHeartbeat] summary host=6 status=reconciliation-coalesced expectedRules=0 reportedRules=0 reportedServices=0 actions=0 pendingApply=0 pendingRemove=0 drift=0 nextInterval=5'), /预期规则/);
});

test("request aborts retain the raw diagnostic and the severity filter in Chinese exports", async () => {
  const previous = process.env.FORWARDX_LOG_DIR;
  const dir = await mkdtemp(join(tmpdir(), "forwardx-panel-log-"));
  process.env.FORWARDX_LOG_DIR = dir;
  try {
    const { appendPanelLog, getPanelLogPage, formatPanelLogsForExport } = await import("./_core/panelLogger");
    const raw = "BadRequestError: request aborted\n    at IncomingMessage.onAborted";
    appendPanelLog("error", raw);
    appendPanelLog("info", "测试信息");
    const page = await getPanelLogPage({ level: "error" });
    assert.equal(page.logs.length, 1);
    assert.equal(page.logs[0].level, "error");
    assert.equal(page.logs[0].message, raw);
    const original = await formatPanelLogsForExport("error");
    assert.ok(original.content.includes(`[ERROR] ${raw}`));
    const { content } = await formatPanelLogsForExport("error", {}, true);
    assert.ok(content.includes(`请求体尚未接收完整，连接已断开。\n${raw}`));
    assert.match(content, /日志级别：错误/);
    assert.ok(content.includes(raw));
    assert.ok(!content.includes("测试信息"));
  } finally {
    if (previous === undefined) delete process.env.FORWARDX_LOG_DIR;
    else process.env.FORWARDX_LOG_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
