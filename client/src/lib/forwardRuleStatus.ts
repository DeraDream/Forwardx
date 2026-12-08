import {
  LINK_PROBE_FRESH_MS,
  LINK_PROBE_MAX_FUTURE_SKEW_MS,
} from "@shared/linkProbePolicy";
import { isUdpOnlyProtocol } from "@shared/latencyProbe";

export type ForwardRuleVisualState = "disabled" | "running" | "pending" | "error";

export type ForwardGroupConfigStatus = "available" | "pending" | "unavailable" | "error" | "disabled";

export type ForwardRuleVisualStatus = {
  state: ForwardRuleVisualState;
  title: string;
};

/**
 * Keep the last confirmed colour while a new status snapshot is still
 * pending. Explicit disabled/error/running results remain authoritative;
 * this helper only bridges the transient pending state seen while queries
 * reconnect after the rules page is revisited.
 */
export function preferLastKnownForwardRuleVisualStatus(
  current: ForwardRuleVisualStatus,
  lastKnown?: { state?: ForwardRuleVisualState; title?: string | null } | null,
): ForwardRuleVisualStatus {
  if (current.state !== "pending" || !lastKnown || lastKnown.state === "pending") return current;
  if (lastKnown.state !== "running" && lastKnown.state !== "error" && lastKnown.state !== "disabled") return current;
  const title = String(lastKnown.title || "").trim();
  return {
    state: lastKnown.state,
    title: title ? `${title}（上次状态，等待新的上报）` : "上次状态，等待新的上报",
  };
}

function timestampMillis(value: unknown) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 0 && value < 1_000_000_000_000 ? value * 1000 : value;
  }
  const timestamp = new Date(String(value || "")).getTime();
  return Number.isFinite(timestamp) ? timestamp : 0;
}

export function resolveForwardRuleVisualStatus(input: {
  ruleEnabled: boolean;
  ruleRunning?: boolean;
  ruleProtocol?: unknown;
  pendingDelete?: boolean;
  protocolBlockReason?: string | null;
  sourceAgentOnline?: boolean | null;
  resourceAccessAllowed?: boolean;
  groupEnabled: boolean;
  groupConfigStatus: ForwardGroupConfigStatus;
  runtimeStatus?: string | null;
  rangeError?: string | null;
  runningCount?: number;
  expectedCount?: number;
  latestLatencyMs?: number | null;
  latestLatencyIsTimeout?: boolean;
  latestLatencyAt?: Date | string | number | null;
}, now = Date.now()): ForwardRuleVisualStatus {
  if (input.resourceAccessAllowed === false) {
    return { state: "error", title: "资源授权失效" };
  }
  if (input.pendingDelete) return { state: "pending", title: "等待 Agent 清理转发规则" };
  if (input.protocolBlockReason) return { state: "error", title: input.protocolBlockReason };
  if (!input.ruleEnabled || !input.groupEnabled || input.groupConfigStatus === "disabled") {
    return { state: "disabled", title: "规则已停用" };
  }
  if (input.rangeError) return { state: "error", title: input.rangeError };
  if (input.sourceAgentOnline === false) {
    return { state: "pending", title: "Agent 离线，当前部署状态无法确认" };
  }

  const runtimeStatus = String(input.runtimeStatus || "").toLowerCase();
  if (runtimeStatus === "disabled") {
    return { state: "disabled", title: "托管规则已停用" };
  }
  const probeAt = timestampMillis(input.latestLatencyAt);
  // UDP-only rules record an ICMP Ping, not a probe of the forwarded UDP
  // socket. Keep that result in the latency column, never in deployment state.
  const probeIsRecent = !isUdpOnlyProtocol(input.ruleProtocol) && probeAt > 0
    && probeAt <= now + LINK_PROBE_MAX_FUTURE_SKEW_MS
    && now - probeAt <= LINK_PROBE_FRESH_MS;
  if (probeIsRecent && input.latestLatencyIsTimeout) {
    return { state: "error", title: "最近一次端到端探测超时" };
  }
  if (input.groupConfigStatus === "error" || input.groupConfigStatus === "unavailable") {
    return { state: "error", title: "转发资源配置不可用" };
  }
  const hasLatency = input.latestLatencyMs !== null && input.latestLatencyMs !== undefined;
  const latencyMs = Number(input.latestLatencyMs);
  if (probeIsRecent && hasLatency && !input.latestLatencyIsTimeout && Number.isFinite(latencyMs) && latencyMs >= 0) {
    return { state: "running", title: `最近一次端到端探测可达（${Math.round(latencyMs)}ms）` };
  }

  const running = Math.max(0, Number(input.runningCount) || 0);
  const expected = Math.max(0, Number(input.expectedCount) || 0);
  if (runtimeStatus === "running") {
    return { state: "running", title: `Agent 已确认全部 ${running || expected} 个托管转发规则生效` };
  }
  if (runtimeStatus === "degraded") {
    return { state: "pending", title: `Agent 已确认 ${running} / ${expected} 个托管转发规则生效，其余待确认` };
  }
  if (runtimeStatus === "pending") {
    return { state: "pending", title: `等待 Agent 确认托管转发规则（${running} / ${expected}）` };
  }
  if (input.groupConfigStatus === "pending") {
    return { state: "pending", title: "等待转发资源完成检测" };
  }
  if (input.ruleRunning) return { state: "running", title: "Agent 已确认规则运行" };
  if (input.groupConfigStatus === "available") {
    return { state: "pending", title: "转发资源可用，等待 Agent 确认规则监听" };
  }
  return { state: "pending", title: "等待 Agent 上报运行状态" };
}

type RuleDeploymentRecord = {
  isEnabled?: unknown;
  isRunning?: unknown;
  pendingDelete?: unknown;
  resourceAccessAllowed?: boolean;
  protocolBlockReason?: string | null;
  groupRuntime?: { status?: string; runningRuleCount?: number; expectedRuleCount?: number; rangeError?: string } | null;
};

function deploymentFlag(value: unknown) {
  return value === true || value === 1 || value === "1" || value === "true";
}

export function resolveReportedRuleDeployment(rule?: RuleDeploymentRecord | null, sourceAgentOnline?: boolean | null): ForwardRuleVisualStatus {
  if (!rule) return { state: "pending", title: "尚无转发规则的部署回报" };
  return resolveForwardRuleVisualStatus({
    ruleEnabled: deploymentFlag(rule.isEnabled),
    ruleRunning: deploymentFlag(rule.isRunning),
    pendingDelete: deploymentFlag(rule.pendingDelete),
    protocolBlockReason: rule.protocolBlockReason,
    resourceAccessAllowed: rule.resourceAccessAllowed,
    sourceAgentOnline,
    groupEnabled: true,
    groupConfigStatus: "available",
    runtimeStatus: rule.groupRuntime?.status,
    rangeError: rule.groupRuntime?.rangeError,
    runningCount: rule.groupRuntime?.runningRuleCount,
    expectedCount: rule.groupRuntime?.expectedRuleCount,
  });
}

export function ruleDeploymentLabel(visual: ForwardRuleVisualStatus) {
  if (visual.state === "running") return "已确认运行";
  if (visual.state === "disabled") return "已停用";
  if (visual.state === "error") return "部署异常";
  return "待确认";
}
