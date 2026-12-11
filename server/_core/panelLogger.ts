import { appendJsonLog, clearJsonLogFile, getLogFilePath, pruneJsonLogFile, readRecentJsonLogPageAsync, readRecentJsonLogsAsync } from "../logFileStore";

import { localizedPanelMessage } from "../../shared/panelLogDisplay";
import { panelLogLevelLabel } from "../../shared/panelLogLabels";

export type PanelLogLevel = "log" | "info" | "warn" | "error";
export type PanelLogFilterLevel = PanelLogLevel | "all";

export type PanelLogEntry = {
  id: string | number;
  level: PanelLogLevel;
  message: string;
  createdAt: string;
};

let nextLogId = 1;
let installed = false;
const PANEL_LOG_FILE = getLogFilePath("panel.jsonl");

function stringifyArg(arg: unknown) {
  if (arg instanceof Error) return arg.stack || arg.message;
  if (typeof arg === "string") return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function isNoisyPanelLog(message: string) {
  return (
    /^\[AgentEvent\].*event=agent-refresh\b/.test(message) ||
    /^\[AgentEvent\].*\bconnected\b/.test(message) ||
    /^\[AgentEvent\].*\bdisconnected\b/.test(message) ||
    /^\[Agent TCPing\]/.test(message) ||
    /^\[(TunnelTraffic|Traffic)\]/.test(message)
  );
}

export function appendPanelLog(level: PanelLogLevel, ...args: unknown[]) {
  const message = args.map(stringifyArg).join(" ").trim();
  if (!message) return;
  if (level !== "warn" && level !== "error" && isNoisyPanelLog(message)) return;
  appendJsonLog(PANEL_LOG_FILE, {
    id: `${Date.now()}-${nextLogId++}`,
    level,
    message,
    createdAt: new Date().toISOString(),
  });
}

export async function getPanelLogs() {
  return await readRecentJsonLogsAsync(PANEL_LOG_FILE) as PanelLogEntry[];
}

export async function getFilteredPanelLogs(level: PanelLogFilterLevel = "all") {
  const currentLogs = await getPanelLogs();
  return level === "all" ? currentLogs : currentLogs.filter((entry) => entry.level === level);
}

export async function getPanelLogPage(input: { level?: PanelLogFilterLevel; limit?: number | null; offset?: number | null } = {}) {
  const page = await readRecentJsonLogPageAsync<PanelLogEntry>(PANEL_LOG_FILE, {
    level: input.level || "all",
    limit: input.limit,
    offset: input.offset,
  });
  return {
    ...page,
    summary: {
      all: page.summary.all || 0,
      log: page.summary.log || 0,
      info: page.summary.info || 0,
      warn: page.summary.warn || 0,
      error: page.summary.error || 0,
    },
  };
}

export async function getPanelLogSummary() {
  return (await getPanelLogs()).reduce<Record<string, number>>((acc, entry) => {
    acc[entry.level] = (acc[entry.level] || 0) + 1;
    acc.all = (acc.all || 0) + 1;
    return acc;
  }, { all: 0, log: 0, info: 0, warn: 0, error: 0 });
}

export async function clearPanelLogs() {
  await clearJsonLogFile(PANEL_LOG_FILE);
}

export async function formatPanelLogsForExport(level: PanelLogFilterLevel = "all", metadata: Record<string, unknown> = {}, localized = false) {
  const currentLogs = await getPanelLogs();
  const selectedLogs = level === "all" ? currentLogs : currentLogs.filter((entry) => entry.level === level);
  const summary = currentLogs.reduce<Record<string, number>>((acc, entry) => {
    acc[entry.level] = (acc[entry.level] || 0) + 1;
    acc.all = (acc.all || 0) + 1;
    return acc;
  }, { all: 0, log: 0, info: 0, warn: 0, error: 0 });
  const generatedAt = new Date().toISOString();
  const header = [
    ...(localized ? ["ForwardX 面板日志", `生成时间：${generatedAt}`, `日志级别：${panelLogLevelLabel(level)}`, `导出条数：${selectedLogs.length}`, `汇总：全部 ${summary.all}，常规 ${summary.log}，信息 ${summary.info}，警告 ${summary.warn}，错误 ${summary.error}`] : [
      "ForwardX Panel Logs", `Generated At: ${generatedAt}`, `Level: ${level}`, `Exported Count: ${selectedLogs.length}`,
      `Summary: all=${summary.all}, log=${summary.log}, info=${summary.info}, warn=${summary.warn}, error=${summary.error}`,
    ]),
    ...Object.entries(metadata).map(([key, value]) => `${key}: ${String(value ?? "")}`),
    "",
    localized ? "---- 日志 ----" : "---- Logs ----",
  ];
  const body = selectedLogs.map((entry) => {
    return `[${entry.createdAt}] [${localized ? panelLogLevelLabel(entry.level) : entry.level.toUpperCase()}] ${localized ? localizedPanelMessage(entry.message) : entry.message}`;
  });
  return {
    content: [...header, ...body, ""].join("\n"),
    count: selectedLogs.length,
    generatedAt,
  };
}

export function installPanelLogger() {
  if (installed) return;
  installed = true;
  const runRetention = () => {
    void pruneJsonLogFile(PANEL_LOG_FILE).catch((error) => {
      process.stderr.write(`[ForwardX] panel log retention failed: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  };
  runRetention();
  const retentionTimer = setInterval(runRetention, 60 * 60 * 1000);
  retentionTimer.unref?.();
  const original = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  };
  (["log", "info", "warn", "error"] as PanelLogLevel[]).forEach((level) => {
    console[level] = (...args: unknown[]) => {
      appendPanelLog(level, ...args);
      original[level](...args);
    };
  });
}
