import { createHash } from "node:crypto";
import {
  AGENT_EXECUTION_EVENT_LIMIT,
  AGENT_EXECUTION_EVENT_RETENTION_DAYS,
  type AgentExecutionEvent,
  type AgentExecutionOperation,
  type AgentExecutionOutcome,
} from "../../shared/agentExecutionEvents";
import { normalizeAgentStatusIssuedAt } from "../agentStatusOrdering";
import { quoteIdentifier as q } from "../dbCompat";
import { executeRaw, getDatabaseKind, queryRaw, rawAffectedRows } from "../dbRuntime";

export type AgentExecutionSubject = {
  resourceType: "rule" | "landing";
  /** User-visible rule (the template for a managed child) or landing service. */
  resourceId: number;
  sourceId: number;
  userId: number;
  groupId: number;
};

type AgentExecutionScope =
  | { kind: "forward_group"; id: number }
  | { kind: "rule" | "landing"; id: number; userId: number; groupId: number; hostId?: number };

const agentFailureDetails: Array<[RegExp, string]> = [
  [/\bport\b[^\n]{0,120}\b(?:already in use|occupied|still busy)\b|address already in use/i, "监听端口已被占用"],
  [/kernel firewall state mismatch/i, "内核转发规则校验未通过"],
  [/内核转发规则执行失败或防火墙状态不一致/, "内核转发规则执行失败或防火墙状态不一致"],
  [/轻量 Agent 仅支持 iptables\/nftables 规则/, "轻量 Agent 仅支持 iptables / nftables 规则"],
  [/listener[s]? not ready|listener did not become ready|did not bind its UDP port/i, "服务监听未就绪"],
  [/missing dependency|command not found/i, "主机缺少运行依赖"],
  [/checksum mismatch/i, "运行程序校验失败"],
  [/failed to generate TLS certificate|incomplete TLS files|unable to read TLS certificate/i, "TLS 证书生成或检查失败"],
  [/still active after cleanup|service still running|service still active/i, "清理后服务仍在运行"],
  [/shared runtime handoff failed stopping/i, "旧服务停止失败，无法切换监听"],
  [/mimic runtime \w+ failed/i, "mimic 运行时执行失败"],
  [/firewall cleanup incomplete|cannot verify firewall (?:accounting )?cleanup/i, "防火墙清理未通过校验"],
  [/managed config validation failed/i, "运行配置校验失败"],
  [/permission denied|operation not permitted/i, "Agent 执行权限不足"],
  [/curl:|wget:/i, "Agent 下载依赖失败"],
  [/job for \S+\.service failed|failed to start \S+\.service/i, "系统服务启动失败"],
];

export function parseAgentExecutionResult(payload: Record<string, unknown>): Pick<AgentExecutionEvent, "operation" | "outcome" | "detail"> | null {
  const operation = payload.actionOp;
  if ((operation !== "apply" && operation !== "remove") || typeof payload.actionSucceeded !== "boolean") return null;
  // Runtime action messages can contain raw command output and credentials.
  // Only publish known error summaries, never the raw message or full command.
  const message = typeof payload.message === "string" ? payload.message.trim().slice(0, 2048) : "";
  if (operation === "remove" && payload.actionSucceeded && /^stale remove skipped:/i.test(message)) {
    return { operation, outcome: "skipped", detail: "监听端口已由其他监听或新配置接管，Agent 未执行旧规则清理" };
  }
  if (payload.actionSucceeded) return { operation, outcome: "succeeded", detail: null };
  return { operation, outcome: "failed", detail: agentFailureDetails.find(([pattern]) => pattern.test(message))?.[1] ?? null };
}

export async function recordAgentExecutionEvent(
  subject: AgentExecutionSubject,
  host: { id: number; name?: unknown },
  payload: Record<string, unknown>,
  now = Date.now(),
) {
  const action = parseAgentExecutionResult(payload);
  if (!action || ![subject.resourceId, subject.sourceId, subject.userId, host.id].every(id => Number.isSafeInteger(id) && id > 0)) return;
  const hostName = String(host.name || "").replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 128) || `主机 #${host.id}`;
  const issuedAt = normalizeAgentStatusIssuedAt(payload.issuedAt, now);
  // Old reporters without an operation epoch can still show new results, but
  // identical retransmissions in a short window must not fill the viewer.
  const reportKey = createHash("sha256").update(JSON.stringify([
    subject.resourceType, subject.resourceId, subject.sourceId, subject.userId, subject.groupId, host.id,
    issuedAt || `legacy:${Math.floor(now / 10_000)}`, action.operation, action.outcome, action.detail,
  ])).digest("hex");
  const row = { ...subject, ...action, hostId: host.id, hostName, reportKey, recordedAt: new Date(now) };
  const columns = Object.keys(row);
  const conflict = getDatabaseKind() === "mysql" ? `ON DUPLICATE KEY UPDATE ${q("reportKey")} = ${q("reportKey")}` : `ON CONFLICT (${q("reportKey")}) DO NOTHING`;
  await executeRaw(
    `INSERT INTO ${q("agent_execution_events")} (${columns.map(q).join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) ${conflict}`,
    Object.values(row),
  );
}

function retainedSince(now: number) {
  return new Date(now - AGENT_EXECUTION_EVENT_RETENTION_DAYS * 86_400_000);
}

export async function listAgentExecutionEvents(scope: AgentExecutionScope, now = Date.now()): Promise<AgentExecutionEvent[]> {
  const filters = [`${q("resourceType")} = ?`, `${q("recordedAt")} >= ?`];
  const values: Array<string | number | Date> = [scope.kind === "forward_group" ? "rule" : scope.kind, retainedSince(now)];
  if (scope.kind === "forward_group") {
    filters.push(`${q("groupId")} = ?`);
    values.push(scope.id);
  } else {
    filters.push(`${q("resourceId")} = ?`, `${q("userId")} = ?`, `${q("groupId")} = ?`);
    values.push(scope.id, scope.userId, scope.groupId);
    if (scope.hostId !== undefined) {
      filters.push(`${q("hostId")} = ?`);
      values.push(scope.hostId);
    }
  }
  const columns = ["id", "resourceId", "sourceId", "hostId", "hostName", "operation", "outcome", "detail", "recordedAt"];
  const rows = await queryRaw<{
    id: number | string;
    resourceId: number | string;
    sourceId: number | string | null;
    hostId: number | string;
    hostName: string;
    operation: AgentExecutionOperation;
    outcome: AgentExecutionOutcome;
    detail: string | null;
    recordedAt: number | string;
  }>(`SELECT ${columns.map(q).join(", ")} FROM ${q("agent_execution_events")} WHERE ${filters.join(" AND ")} ORDER BY ${q("id")} DESC LIMIT ?`, [...values, AGENT_EXECUTION_EVENT_LIMIT]);
  return rows.reverse().map(row => ({
    ...row, id: Number(row.id), resourceId: Number(row.resourceId), sourceId: row.sourceId === null ? null : Number(row.sourceId),
    hostId: Number(row.hostId), recordedAt: new Date(Number(row.recordedAt) * 1000).toISOString(),
  }));
}

export async function cleanOldAgentExecutionEvents(now = Date.now()) {
  return rawAffectedRows(await executeRaw(`DELETE FROM ${q("agent_execution_events")} WHERE ${q("recordedAt")} < ?`, [retainedSince(now)]));
}
