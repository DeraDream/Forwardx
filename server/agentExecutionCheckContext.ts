import { isIP } from "node:net";
import { and, asc, eq, inArray, max } from "drizzle-orm";
import { configAuditEvents, forwardRules, hosts } from "../drizzle/schema";
import {
  READ_ONLY_CHECK_AGENT_VERSION,
  type AgentDispatchProgress,
  type AgentExecutionCheckTarget,
  type ReadOnlyCheckResult,
} from "../shared/agentReadOnlyChecks";
import { getAgentDispatchReceipt, getAgentLocalRuntimeStateSnapshot, normalizeAgentRuntimeBoolean, type AgentDispatchReceipt } from "./agentHeartbeatRoute";
import { isAgentVersionAtLeast, isIptablesOnlyAgentVersion } from "./agentRouteUtils";
import { startLightweightConflictCheck, startStandardReadOnlyCheck, type ReadOnlyRuleCheck } from "./agentReadOnlyCheckTasks";
import { getDb } from "./dbRuntime";
import { getForwardProtocolSettings, isRuleProtocolEnabled } from "./forwardProtocolSettings";
import { gateForwardRulesForRuntime } from "./linkAccessView";
import { getLandingHostByHostId } from "./repositories/landingRepository";
import { createSavedForwardChainRuntimeGate } from "./repositories/forwardGroupRepository";

export const CHECK_TARGET_LIMIT = 100;
const SNAPSHOT_FRESHNESS_MS = 120_000;

type Rule = typeof forwardRules.$inferSelect;
type ManagedLanding = { id: number; hostId: number; userId: number; name: string; port: number; isEnabled: boolean; protocol: string };
export type ExecutionCheckScope =
  | { kind: "rule"; rule: Rule; groupId: number }
  | { kind: "forward_group"; groupId: number }
  | { kind: "landing"; service: ManagedLanding };

type CheckSource = AgentExecutionCheckTarget & ({ type: "rule"; rule: Rule } | { type: "landing"; service: ManagedLanding });
type DispatchHost = Pick<typeof hosts.$inferSelect, "id" | "name" | "agentVersion"> & AgentDispatchReceipt;

function int(value: unknown) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}
function hash(value: unknown) {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value) ? value.toLowerCase() : null;
}
function label(value: string, fallback: string) {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 128) || fallback;
}
function isCheckForwardType(value: string): value is ReadOnlyRuleCheck["forwardType"] {
  return value === "iptables" || value === "nftables" || value === "gost" || value === "socat" || value === "realm" || value === "nginx";
}
function checkProtocol(value: unknown): ReadOnlyRuleCheck["protocol"] | null {
  return value === "tcp" || value === "udp" || value === "both" ? value : null;
}

export function describeAgentDispatch(
  host: DispatchHost,
  dispatch: { revision: number; hash: string; time: string } | null,
): AgentDispatchProgress {
  const receivedRevision = int(host.agentLastReceivedRevision) || null;
  const appliedRevision = int(host.agentLastAppliedRevision) || null;
  const receivedHash = hash(host.agentLastReceivedHash);
  const appliedHash = hash(host.agentLastAppliedHash);
  let phase: AgentDispatchProgress["phase"] = "unknown";
  if (dispatch) {
    const receivedMatches = receivedRevision === dispatch.revision && receivedHash === dispatch.hash;
    const appliedMatches = appliedRevision === dispatch.revision && appliedHash === dispatch.hash;
    // A newer report (or a different plan under a reused revision) cannot be
    // interpreted as a receipt or failure of this particular dispatch.
    if (receivedMatches && appliedMatches) phase = "applied";
    else if (receivedMatches) phase = "awaiting_apply";
    else if ((!receivedRevision || receivedRevision < dispatch.revision) && (!appliedRevision || appliedRevision <= dispatch.revision)) phase = "awaiting_receipt";
  }
  return { hostId: host.id, hostName: label(host.name, `主机 #${host.id}`), revision: dispatch?.revision ?? null, dispatchedAt: dispatch?.time ?? null, receivedRevision, appliedRevision, phase };
}

async function readCurrentSources(scope: ExecutionCheckScope): Promise<{ sources: CheckSource[]; hostRows: DispatchHost[]; truncated: boolean }> {
  const database = await getDb();
  if (!database) return { sources: [] as CheckSource[], hostRows: [] as DispatchHost[], truncated: false };
  let rows: Array<{ type: "rule"; rule: Rule } | { type: "landing"; service: ManagedLanding }>;
  if (scope.kind === "landing") rows = [{ type: "landing", service: scope.service }];
  else if (scope.kind === "rule" && !scope.rule.isForwardGroupTemplate) rows = [{ type: "rule", rule: scope.rule }];
  else {
    const byTemplate = scope.kind === "rule" ? and(eq(forwardRules.forwardGroupRuleId, scope.rule.id), eq(forwardRules.userId, scope.rule.userId)) : undefined;
    const rules: Rule[] = await database.select().from(forwardRules).where(and(
      eq(forwardRules.forwardGroupId, scope.groupId), eq(forwardRules.isForwardGroupTemplate, false), byTemplate,
    )).orderBy(asc(forwardRules.id)).limit(CHECK_TARGET_LIMIT + 1);
    rows = rules.map(rule => ({ type: "rule", rule }));
  }
  const truncated = rows.length > CHECK_TARGET_LIMIT;
  rows = rows.slice(0, CHECK_TARGET_LIMIT);
  const ids = Array.from(new Set(rows.map(row => int(row.type === "rule" ? row.rule.hostId : row.service.hostId)).filter(Boolean)));
  if (!ids.length) return { sources: [] as CheckSource[], hostRows: [] as DispatchHost[], truncated };
  const hostRows: DispatchHost[] = await database.select({ id: hosts.id, name: hosts.name, agentVersion: hosts.agentVersion,
    agentLastReceivedRevision: hosts.agentLastReceivedRevision, agentLastReceivedHash: hosts.agentLastReceivedHash,
    agentLastAppliedRevision: hosts.agentLastAppliedRevision, agentLastAppliedHash: hosts.agentLastAppliedHash,
  }).from(hosts).where(inArray(hosts.id, ids));
  const byHostId = new Map(hostRows.map(host => [host.id, host]));
  const sources: CheckSource[] = [];
  for (const row of rows) {
    const host = byHostId.get(row.type === "rule" ? row.rule.hostId : row.service.hostId);
    if (!host) continue;
    const light = isIptablesOnlyAgentVersion(host.agentVersion);
    const standard = !light && isAgentVersionAtLeast(host.agentVersion, READ_ONLY_CHECK_AGENT_VERSION);
    const hostName = label(host.name, `主机 #${host.id}`);
    if (row.type === "landing") {
      const service = row.service;
      const presets: AgentExecutionCheckTarget["presets"] = standard && service.port >= 1 && service.port <= 65535 && ["ss", "ss2022", "hy2"].includes(service.protocol)
        ? [{ id: "service_status", source: "standard" }, { id: "service_errors", source: "standard" }] : [];
      sources.push({ ...row, sourceId: service.id, resourceId: service.id, hostId: host.id, hostName, light, label: `${hostName} · ${label(service.name, `落地 #${service.id}`)}`, presets });
    } else {
      const rule = row.rule;
      const presets: AgentExecutionCheckTarget["presets"] = [];
      // These presets do not expose arbitrary targets or other jobs' processes.
      // Tunnel runtimes/forwarder types outside this allowlist are not inspected.
      if (isCheckForwardType(rule.forwardType) && !rule.tunnelId && checkProtocol(rule.protocol) && rule.sourcePort >= 1 && rule.sourcePort <= 65535) {
        presets.push({ id: "verify_rule", source: standard ? "standard" : "snapshot" });
        if (standard) presets.push({ id: "port_conflict", source: "standard" });
        else if (light) presets.push({ id: "port_conflict", source: "lightweight" });
      }
      sources.push({ ...row, sourceId: rule.id, resourceId: Number(rule.forwardGroupRuleId || rule.id), hostId: host.id, hostName, light,
        label: `${hostName} · ${label(rule.name, `规则 #${rule.id}`)} :${rule.sourcePort}/${rule.protocol}`, presets });
    }
  }
  return { sources, hostRows, truncated };
}

async function lastDispatches(hostIds: number[]) {
  const result = new Map<number, { revision: number; hash: string; time: string }>();
  if (!hostIds.length) return result;
  const database = await getDb();
  if (!database) return result;
  const heads: Array<{ id: number | null }> = await database.select({ id: max(configAuditEvents.id) }).from(configAuditEvents).where(and(
    inArray(configAuditEvents.hostId, hostIds), eq(configAuditEvents.resourceType, "runtime"), eq(configAuditEvents.action, "dispatch"),
  )).groupBy(configAuditEvents.hostId);
  const ids = heads.map(row => int(row.id)).filter(Boolean);
  if (!ids.length) return result;
  const rows: Array<{ hostId: number | null; detail: string | null; at: Date }> = await database.select({ hostId: configAuditEvents.hostId, detail: configAuditEvents.afterJson, at: configAuditEvents.createdAt }).from(configAuditEvents).where(inArray(configAuditEvents.id, ids));
  for (const row of rows) {
    try {
      const detail = JSON.parse(row.detail || "null");
      const revision = int(detail?.configRevision);
      const configHash = hash(detail?.configHash);
      if (row.hostId && revision && configHash) result.set(row.hostId, { revision, hash: configHash, time: row.at.toISOString() });
    } catch { /* old dispatch records may not include revision and hash */ }
  }
  return result;
}

export async function getExecutionCheckOverview(scope: ExecutionCheckScope, admin: boolean) {
  const { sources, hostRows, truncated } = await readCurrentSources(scope);
  const dispatches = await lastDispatches(hostRows.map(host => host.id));
  return {
    truncated,
    canRunChecks: admin,
    hosts: hostRows.map(host => describeAgentDispatch({ ...host, ...getAgentDispatchReceipt(host.id) }, dispatches.get(host.id) ?? null)),
    // Do not return the saved rule/landing row, which may include credentials.
    targets: sources.map(({ sourceId, resourceId, hostId, hostName, label, light, presets }): AgentExecutionCheckTarget => ({
      sourceId, resourceId, hostId, hostName, label, light, presets: admin ? presets : [],
    })),
  };
}

function knownTargetIp(value: string) {
  const normalized = value.trim().replace(/^\[|\]$/g, "");
  return normalized.length <= 253 && /^[a-z\d\-_.:]+$/i.test(normalized) ? normalized : "";
}

function ruleCheckInput(rule: Rule, protocolEnabled: boolean): ReadOnlyRuleCheck | null {
  const protocol = checkProtocol(rule.protocol);
  if (!protocol || !isCheckForwardType(rule.forwardType)) return null;
  const enabledFlag = (value: unknown) => normalizeAgentRuntimeBoolean(value) === true;
  const dynamic = !!rule.targetLandingGroupId || enabledFlag(rule.failoverEnabled) || !!rule.landingSwitchPending;
  return {
    id: rule.id, port: rule.sourcePort, protocol, forwardType: rule.forwardType,
    enabled: protocolEnabled && enabledFlag(rule.isEnabled) && ![rule.pendingDelete, rule.disabledByGroup, rule.disabledByTunnel, rule.disabledByUser].some(enabledFlag),
    targetIp: dynamic ? "" : knownTargetIp(rule.targetIp), targetPort: dynamic ? 0 : rule.targetPort,
  };
}

function comparableIp(value: string | undefined) {
  const address = String(value ?? "").trim().replace(/^\[|\]$/g, "");
  if (isIP(address) === 6) {
    try { return new URL(`http://[${address}]/`).hostname; } catch { return null; } // scoped IPv6 cannot be compared safely here
  }
  return isIP(address) === 4 ? address : null;
}

function readSnapshotRule(source: CheckSource, rule: ReadOnlyRuleCheck): ReadOnlyCheckResult {
  const snapshot = getAgentLocalRuntimeStateSnapshot(source.hostId);
  const base: ReadOnlyCheckResult = { id: "snapshot", preset: "verify_rule", hostName: source.hostName, resourceLabel: source.label,
    source: "snapshot", status: "warning", observedAt: snapshot ? new Date(snapshot.updatedAt).toISOString() : null,
    lines: ["使用面板收到的 Agent 运行快照，没有重新执行命令。"],
  };
  if (!snapshot) return { ...base, status: "error", lines: [...base.lines, "暂无该主机的运行快照；不能判断规则是否在本机。"] };
  const stale = Date.now() - snapshot.updatedAt > SNAPSHOT_FRESHNESS_MS;
  const reported = snapshot.state.rules.find(row => row.ruleId === rule.id && row.port === rule.port);
  const lines = [...base.lines];
  if (reported) {
    const protocol = checkProtocol(reported.protocol) ?? "未回报协议";
    lines.push(`快照记录：入口 ${reported.port}/${protocol}，目标端口 ${int(reported.targetPort) || "未回报"}。`);
  }
  if (stale) return { ...base, lines: [...lines, "最近快照已超过 2 分钟；仅供参考，无法确认当前状态。请等下一次完整心跳。"] };
  if (!reported) return { ...base, lines: [...lines, "最近快照没有这条规则的本地记录，不能据此确认已应用或已清理。"] };
  const observedProtocol = checkProtocol(reported.protocol);
  if (!rule.enabled) return { ...base, lines: [...lines, "面板期望停用；快照中仍能看到该规则的本地记录。"] };
  if (reported.forwardType === "guard") return { ...base, lines: [...lines, "快照上报的是守卫运行模式；本预设无法用普通转发配置核对该模式。"] };
  if ((observedProtocol && observedProtocol !== rule.protocol) || reported.forwardType !== rule.forwardType || (rule.targetPort && reported.targetPort && rule.targetPort !== reported.targetPort)) {
    return { ...base, lines: [...lines, "快照记录与面板配置的工具、协议或目标端口不一致。"] };
  }
  const expectedIp = comparableIp(rule.targetIp);
  const reportedIp = comparableIp(reported.targetIp);
  if (expectedIp && reportedIp && expectedIp !== reportedIp) return { ...base, lines: [...lines, "快照中的目标地址与面板配置不同。"] };
  if (!observedProtocol || (rule.targetPort > 0 && !reported.targetPort) || (expectedIp && !reportedIp)) return { ...base, lines: [...lines, "快照字段不完整，无法确认配置一致。"] };
  if (reported.ready !== true) return { ...base, lines: [...lines, "快照未确认对应转发已就绪。"] };
  if (!expectedIp) lines.push("域名或动态目标的地址未参与比对。");
  return { ...base, status: "success", lines: [...lines, "快照中的已核对字段一致，Agent 当时回报已就绪；未验证链路。"] };
}

export async function runExecutionPreset(scope: ExecutionCheckScope, sourceId: number, presetId: AgentExecutionCheckTarget["presets"][number]["id"], userId: number) {
  const { sources } = await readCurrentSources(scope);
  const source = sources.find(item => item.sourceId === sourceId);
  const preset = source?.presets.find(item => item.id === presetId);
  if (!source || !preset) return null;
  const jobInput = { hostId: source.hostId, hostName: source.hostName, resourceLabel: source.label, userId };
  if (source.type === "landing" && (presetId === "service_status" || presetId === "service_errors")) {
    const service = source.service;
    const landingHost = await getLandingHostByHostId(source.hostId);
    const enabled = service.isEnabled && landingHost?.isEnabled !== false;
    return startStandardReadOnlyCheck(jobInput, { preset: presetId, service: { id: service.id, port: service.port, protocol: service.protocol === "hy2" ? "hy2" : "ss", enabled } });
  }
  if (source.type !== "rule" || (presetId !== "verify_rule" && presetId !== "port_conflict")) return null;
  const [[authorizedRule], settings] = await Promise.all([gateForwardRulesForRuntime([source.rule]), getForwardProtocolSettings()]);
  const gatedRule = await createSavedForwardChainRuntimeGate()(authorizedRule);
  const rule = ruleCheckInput(gatedRule, isRuleProtocolEnabled(settings, gatedRule));
  if (!rule) return null;
  if (preset.source === "snapshot") return readSnapshotRule(source, rule);
  if (preset.source === "lightweight") return startLightweightConflictCheck(jobInput, rule);
  return startStandardReadOnlyCheck(jobInput, { preset: presetId, rule });
}
