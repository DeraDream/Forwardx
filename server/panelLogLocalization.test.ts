import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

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
    assert.equal(page.logs[0].message, `请求体尚未接收完整，连接已断开。\n${raw}`);
    const { content } = await formatPanelLogsForExport("error");
    assert.match(content, /日志级别：错误/);
    assert.ok(content.includes(raw));
    assert.ok(!content.includes("测试信息"));
  } finally {
    if (previous === undefined) delete process.env.FORWARDX_LOG_DIR;
    else process.env.FORWARDX_LOG_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
