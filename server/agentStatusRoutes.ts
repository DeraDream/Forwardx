import { Router, Request, Response } from "express";
import * as db from "./db";
import { appendPanelLog } from "./_core/panelLogger";
import { pushAgentRefresh, requestHostTcping } from "./agentEvents";
import * as hopRepo from "./repositories/tunnelRepository";
import {
  getTunnelRuntimeHostStatus,
  getTunnelRuntimeTopologyStatus,
  recordTunnelRuntimeHostStatus,
} from "./tunnelRuntimeStatus";
import { getAgentHostFromRequest } from "./agentAuth";
import { applyLandingMigrationStatus, withLandingServiceLock } from "./landingServiceMigration";
import { notifyForwardRuleError } from "./forwardRuleErrorNotifier";
import { mapWithConcurrency } from "./asyncPool";
import { withKeyedTaskLock } from "./keyedTaskLock";
import { agentStatusOrderGuard, agentStatusOrderingKey, normalizeAgentStatusIssuedAt } from "./agentStatusOrdering";
import { pruneMapEntries, setBoundedMapValue } from "./boundedCache";
import { completeLandingPortCheck } from "./landingPortChecks";
import { parseHy2AccountingStatus, parseHy2RuntimeFingerprint } from "./landingHy2Runtime";
import { parseAgentExecutionResult } from "./repositories/agentExecutionEventRepository";
import { readPendingSwitch } from "./landingSwitchPending";
import { applyFullChainLandingStatus, applyFullChainRuleStatus, applyFullChainRuntimeStatus } from "./fullChainRuntime";

function isForwardXTunnel(tunnel: any) {
  return String(tunnel?.mode || "").toLowerCase() === "forwardx";
}

const STATUS_IMPORTANT_LOG_INTERVAL_MS = 5 * 60 * 1000;
const PROTOCOL_BLOCK_LOG_INTERVAL_MS = 30 * 60 * 1000;
const STATUS_LOG_CACHE_MAX_SIZE = 5000;
const STATUS_LOG_CACHE_RETENTION_MS = 60 * 60 * 1000;
const statusLogCache = new Map<string, { value: string; loggedAt: number }>();

const statusLogCacheCleanupTimer = setInterval(() => {
  const now = Date.now();
  pruneMapEntries(statusLogCache, (cached) => !Number.isFinite(cached.loggedAt) || now - cached.loggedAt >= STATUS_LOG_CACHE_RETENTION_MS);
}, 10 * 60 * 1000);
statusLogCacheCleanupTimer.unref?.();

function shouldLogStatus(key: string, value: string, important = false, minIntervalMs = STATUS_IMPORTANT_LOG_INTERVAL_MS) {
  const now = Date.now();

  const cached = statusLogCache.get(key);
  if (cached == null || cached.value !== value) {
    setBoundedMapValue(statusLogCache, key, { value, loggedAt: now }, STATUS_LOG_CACHE_MAX_SIZE);
    return true;
  }
  if (important && now - cached.loggedAt >= minIntervalMs) {
    cached.loggedAt = now;
    return true;
  }
  return false;
}

// Keep action receipts separate from periodic state reports: a prior “not running”
// must not hide the subsequent remove acknowledgement for the same listener.
function logActionReceipt(key: string, subject: string, payload: Record<string, unknown>, removeLabel = "remove") {
  const result = parseAgentExecutionResult(payload);
  if (!result) return false;
  const { operation, outcome, detail } = result;
  const issuedAt = Number(payload.issuedAt) || 0;
  if (shouldLogStatus(`${key}:action:${operation}:${issuedAt}`, `${outcome}:${detail || ""}`)) {
    appendPanelLog(outcome === "failed" ? "warn" : "info", `${subject} running=${!!payload.isRunning} actionOp=${operation} outcome=${outcome} issuedAt=${issuedAt}${removeLabel === "stop" ? " effect=stop" : ""}${detail ? ` detail=${detail}` : ""}`);
  }
  return true;
}

function hostBlocksProtocol(host: any, protocol: string) {
  if (!host) return false;
  if (protocol === "http") return !!(host as any).blockHttp;
  if (protocol === "socks") return !!(host as any).blockSocks;
  if (protocol === "tls") return !!(host as any).blockTls;
  return false;
}

async function updateDirectTunnelRunningStatus(tunnel: any, isRunning: boolean) {
  const tunnelId = Number(tunnel.id);
  const exitHostId = Number(tunnel.exitHostId);
  if (tunnelId > 0 && exitHostId > 0) recordTunnelRuntimeHostStatus(tunnelId, exitHostId, !!isRunning);
  const nextRunning = !!isRunning;
  await db.updateTunnelRunningStatus(tunnelId, nextRunning);
  return nextRunning;
}

function requestTunnelTcpingRefresh(hostIds: number[], reason: string) {
  const uniqueHostIds = Array.from(new Set(hostIds
    .map((hostId) => Number(hostId))
    .filter((hostId) => Number.isFinite(hostId) && hostId > 0)));
  for (const hostId of uniqueHostIds) {
    requestHostTcping(hostId);
    pushAgentRefresh(hostId, reason);
  }
}

async function maybeMarkForwardXTunnelRunningFromRule(tunnel: any) {
  const tunnelId = Number(tunnel?.id || 0);
  if (!tunnelId || !isForwardXTunnel(tunnel)) return false;
  await db.updateTunnelRunningStatus(tunnelId, true);
  return true;
}

function getTunnelListenerPortsForHost(tunnel: any, hops: any[], extraExitNodes: any[], hostId: number) {
  const ports = new Set<number>();
  for (const hop of hops || []) {
    if (Number(hop?.hostId) !== Number(hostId)) continue;
    const port = Number(hop?.listenPort || 0);
    if (port > 0) ports.add(port);
  }
  for (const exitNode of extraExitNodes || []) {
    if (exitNode?.isEnabled === false || Number(exitNode?.hostId) !== Number(hostId)) continue;
    const port = Number(exitNode?.listenPort || 0);
    if (port > 0) ports.add(port);
  }
  if (Number(tunnel?.exitHostId) === Number(hostId)) {
    const port = Number(tunnel?.listenPort || 0);
    if (port > 0) ports.add(port);
  }
  return Array.from(ports).sort((a, b) => a - b);
}

function getTunnelExtraExitHostIdsFromNodes(rows: any[]) {
  return (rows || [])
    .filter((row: any) => row?.isEnabled !== false)
    .map((row: any) => Number(row.hostId || 0))
    .filter((hostId: number) => Number.isFinite(hostId) && hostId > 0);
}

async function getTunnelExtraExitHostIds(tunnelId: number) {
  return getTunnelExtraExitHostIdsFromNodes(await hopRepo.getTunnelExitNodes(Number(tunnelId)));
}

async function getTunnelEntryHostIds(tunnel: any) {
  const hostIds = new Set<number>();
  const primaryEntryHostId = Number(tunnel?.entryHostId || 0);
  if (Number.isFinite(primaryEntryHostId) && primaryEntryHostId > 0) hostIds.add(primaryEntryHostId);
  const entryGroupId = Number(tunnel?.entryGroupId || 0);
  if (entryGroupId > 0) {
    const entryGroup = await db.getForwardGroupById(entryGroupId) as any;
    if (entryGroup && entryGroup.isEnabled && String(entryGroup.groupMode || "") === "entry") {
      for (const member of entryGroup.members || []) {
        if (!member || member.isEnabled === false || member.memberType !== "host") continue;
        const memberHostId = Number(member.hostId || 0);
        if (Number.isFinite(memberHostId) && memberHostId > 0) hostIds.add(memberHostId);
      }
    }
  }
  return Array.from(hostIds);
}

const AGENT_STATUS_BATCH_MAX_SIZE = 200;

type AgentStatusApplyResult = {
  status: number;
  body: Record<string, any>;
  execution?: db.AgentExecutionSubject;
  releasedReservation?: boolean;
};

function safeStatusLogText(value: unknown, limit = 96) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, limit) || "-";
}

async function applyAgentRuleStatus(host: any, payload: any): Promise<AgentStatusApplyResult> {
  const { ruleId, tunnelId, statusType, isRunning } = payload || {};
  const rawMessage = typeof payload?.message === "string" ? payload.message.trim() : "";
  const message = rawMessage.length > 300 ? `${rawMessage.slice(0, 300)}...` : rawMessage;
  const logMessage = safeStatusLogText(message, 300);
  const hostLogText = `host=${host.id} name=${safeStatusLogText(host.name)}`;
  const statusOrderKey = agentStatusOrderingKey(host.id, payload || {});
  if (!agentStatusOrderGuard.accept(statusOrderKey, payload?.issuedAt)) {
    if (shouldLogStatus(`${statusOrderKey}:stale-epoch`, `issuedAt=${Number(payload?.issuedAt || 0)}`)) {
      appendPanelLog("info", `[AgentStatus] ignored stale result ${hostLogText} key=${statusOrderKey} issuedAt=${Number(payload?.issuedAt || 0)}`);
    }
    return { status: 200, body: { success: true, ignored: true, stale: true } };
  }
  if (statusType === "runtime") {
    const runtimeType = String(payload?.forwardType || "runtime").trim() || "runtime";
    const landingPortCheckId = String(payload?.landingPortCheckId || "").trim();
    if (runtimeType.startsWith("landing-port-check-") && landingPortCheckId) {
      const result = completeLandingPortCheck(Number(host.id), landingPortCheckId, !!isRunning, message || (isRunning ? "Agent 确认端口可用" : "Agent 检测到端口已占用"));
      return result ? { status: 200, body: { success: true } } : { status: 404, body: { error: "landing port check not found" } };
    }
    if (await applyFullChainRuntimeStatus(Number(host.id), runtimeType, !!isRunning, message)) {
      return { status: 200, body: { success: true } };
    }
    const landingServiceId = Number(payload?.landingServiceId || 0);
    const hy2Report = runtimeType === `landing-hy2-service-${landingServiceId}`;
    if ((hy2Report || runtimeType === `landing-ss-service-${landingServiceId}`) && Number.isInteger(landingServiceId) && landingServiceId > 0) {
      const current = await db.getLandingServiceById(landingServiceId);
      if (!current || Number(current.hostId) !== Number(host.id) || (current.protocol === "hy2") !== hy2Report) {
        return { status: 404, body: { error: "landing service not found" } };
      }
      const reportedPort = Number(payload?.sourcePort || 0);
      const execution: db.AgentExecutionSubject | undefined = current.isFullChainManaged || (reportedPort && reportedPort !== Number(current.port))
        ? undefined
        : { resourceType: "landing", resourceId: landingServiceId, sourceId: landingServiceId, userId: Number(current.userId), groupId: 0 };
      if (current.migrationSourceId && current.status !== "removing") {
        await applyLandingMigrationStatus(Number(current.migrationSourceId), landingServiceId, Number(host.id), !!isRunning, message);
        return { status: 200, body: { success: true, migration: true }, execution: payload?.actionOp === "apply" ? execution : undefined };
      }
      return withLandingServiceLock(Number(current.migrationSourceId || landingServiceId), async () => {
      const service = await db.getLandingServiceById(landingServiceId);
      if (!service || Number(service.hostId) !== Number(host.id)) {
        return { status: 404, body: { error: "landing service not found" } };
      }
      if (String(service.status) === "removing") {
        // A delayed success report from an older apply action must never
        // resurrect a service that the user has explicitly deleted.
        if (!isRunning && payload?.actionSucceeded === true && payload?.actionOp === "remove") {
          await db.deleteLandingService(landingServiceId);
        } else if (message || payload?.actionSucceeded === false) {
          await db.updateLandingService(landingServiceId, { statusMessage: message || "Agent 清理失败，等待重试" });
        }
        return { status: 200, body: { success: true, removing: true }, execution: payload?.actionOp === "remove" ? execution : undefined };
      }
      const hostPaused = (await db.getLandingHostByHostId(Number(host.id)))?.isEnabled === false;
      const shouldStop = !service.isEnabled || hostPaused;
      if (payload?.actionOp === "remove") {
        if (!shouldStop) return { status: 200, body: { success: true, ignored: true } };
        if (!isRunning && payload?.actionSucceeded === true) {
          await db.updateLandingService(landingServiceId, {
            status: "disabled", statusMessage: "Agent 已停止服务", previousPort: null, recreatePending: false,
          });
        } else if (payload?.actionSucceeded === false) {
          await db.updateLandingService(landingServiceId, { status: "error", statusMessage: message || "Agent 停止服务失败，等待重试" });
        }
        return { status: 200, body: { success: true }, execution };
      }
      if (shouldStop) return { status: 200, body: { success: true, ignored: true } };
      if (hy2Report) {
        const fingerprint = isRunning ? parseHy2RuntimeFingerprint(rawMessage) : null;
        const oldFingerprint = String(service.hy2Fingerprint || "").toLowerCase();
        const mismatch = !!fingerprint && !!oldFingerprint && fingerprint !== oldFingerprint;
        const priorMismatch = String(service.statusMessage || "").startsWith("TLS 证书指纹已变化");
        const healthy = !!isRunning && !!(fingerprint || oldFingerprint) && !mismatch && !(priorMismatch && !fingerprint);
        const accounting = parseHy2AccountingStatus(rawMessage);
        const accountingWarning = accounting === "unavailable" || (!accounting && String(service.statusMessage || "").includes("流量计数不可用"));
        await db.updateLandingService(landingServiceId, {
          status: healthy ? "running" : "error",
          statusMessage: mismatch || (priorMismatch && !fingerprint) ? "TLS 证书指纹已变化，已保留原指纹；请检查落地机证书" : healthy
            ? `Agent 已启动 Hysteria2 服务；请确认防火墙及云安全组放行 UDP ${service.port}${accountingWarning ? "；流量计数不可用或不完整，请检查 iptables/ip6tables" : ""}`
            : isRunning ? "Agent 未回报 TLS 证书指纹" : message || "Agent 未能启动 Hysteria2 服务",
          ...(fingerprint && !mismatch ? { hy2Fingerprint: fingerprint } : {}),
        });
        return { status: 200, body: { success: true }, execution };
      }
      await db.updateLandingService(landingServiceId, {
        status: isRunning ? "running" : "error",
        statusMessage: message || (isRunning ? "Agent 已启动 Shadowsocks 服务" : "Agent 未能启动 Shadowsocks 服务"),
        ...(isRunning ? { previousPort: null, recreatePending: false } : {}),
      });
      await applyFullChainLandingStatus(landingServiceId, !!isRunning, message);
      if (!(execution && parseAgentExecutionResult(payload)) && shouldLogStatus(`landing:${landingServiceId}:${host.id}`, `running=${!!isRunning}`, !isRunning || !!message)) {
        appendPanelLog(isRunning ? "info" : "warn", `[Landing] service=${landingServiceId} host=${host.id} running=${!!isRunning}`);
      }
      return { status: 200, body: { success: true }, execution };
      });
    }
    // Error details can contain dynamic errno/addresses. Use the runtime state
    // as the throttling signature so changing diagnostics do not bypass the
    // five-minute warning interval; the latest message is still included when
    // a status transition or interval allows a log.
    if (shouldLogStatus(`runtime:${runtimeType}:${host.id}`, `running=${!!isRunning}`, !isRunning || !!message)) {
      appendPanelLog(
        !!isRunning ? "info" : "warn",
        `[Runtime] status type=${safeStatusLogText(runtimeType, 64)} ${hostLogText} running=${!!isRunning}${logMessage !== "-" ? ` message=${logMessage}` : ""}`,
      );
    }
    if (runtimeType.startsWith("plugin-") && runtimeType.endsWith("-sync")) {
      pushAgentRefresh(Number(host.id), `${runtimeType}-${isRunning ? "complete" : "failed"}`, { urgent: true });
    }
    return { status: 200, body: { success: true } };
  }
  if (statusType === "tunnel") {
    if (typeof tunnelId !== "number") {
      return { status: 400, body: { error: "tunnelId is required" } };
    }
    const tunnel = await db.getTunnelById(tunnelId);
    const hops = tunnel ? await hopRepo.getTunnelHops(Number(tunnel.id)) : [];
    const extraExitNodes = tunnel ? await hopRepo.getTunnelExitNodes(Number(tunnel.id)) : [];
    const extraExitHostIds = getTunnelExtraExitHostIdsFromNodes(extraExitNodes || []);
    const isTunnelHop = Array.isArray(hops)
      && hops.some((hop: any) => Number(hop.hostId) === Number(host.id));
    const isExtraExit = extraExitHostIds.includes(Number(host.id));
    const tunnelEntryHostIds = tunnel ? await getTunnelEntryHostIds(tunnel) : [];
    const isEntryHost = tunnelEntryHostIds.includes(Number(host.id));
    if (!tunnel || (!isEntryHost && Number(tunnel.exitHostId) !== Number(host.id) && !isTunnelHop && !isExtraExit)) {
      return { status: 404, body: { error: "tunnel not found" } };
    }
    const reportedPort = Number(payload?.sourcePort || 0);
    const expectedPorts = getTunnelListenerPortsForHost(tunnel, hops || [], extraExitNodes || [], Number(host.id));
    if (reportedPort > 0 && expectedPorts.length > 0 && !expectedPorts.includes(reportedPort)) {
      const expectedText = expectedPorts.join(",");
      if (shouldLogStatus(`tunnel:${tunnelId}:stale-port:${host.id}`, `reported=${reportedPort}:expected=${expectedText}`)) {
        appendPanelLog(
          "info",
          `[Tunnel] status ignored stale listener tunnel=${tunnelId} name=${safeStatusLogText((tunnel as any)?.name)} ${hostLogText} reportedPort=${reportedPort} expectedPorts=${expectedText}`,
        );
      }
      return { status: 200, body: { success: true, ignored: true, stale: true } };
    }
    const hopHostIds = Array.isArray(hops)
      ? hops.map((hop: any) => Number(hop.hostId)).filter((id: number) => Number.isFinite(id) && id > 0)
      : [];
    const usesExitCandidates = !!(tunnel as any).loadBalanceEnabled
      && String((tunnel as any).loadBalanceStrategy || "").toLowerCase() !== "none";
    const aggregateRuntime = hopHostIds.length >= 3 || isExtraExit || (usesExitCandidates && Number(tunnel.exitHostId) === Number(host.id));
    if (aggregateRuntime) {
      recordTunnelRuntimeHostStatus(tunnelId, host.id, !!isRunning);
      const topology = getTunnelRuntimeTopologyStatus(tunnelId, {
        entryHostIds: tunnelEntryHostIds,
        hopHostIds,
        primaryExitHostId: Number(tunnel.exitHostId),
        extraExitHostIds,
        relayMode: String((tunnel as any).relayMode || "chain"),
        loadBalanceEnabled: !!(tunnel as any).loadBalanceEnabled,
        loadBalanceStrategy: String((tunnel as any).loadBalanceStrategy || "none"),
      });
      const nextRunning = topology.running;
      await db.updateTunnelRunningStatus(tunnelId, nextRunning);
      if (isRunning) {
        requestTunnelTcpingRefresh(tunnelEntryHostIds, nextRunning ? "tunnel-tcping-refresh" : "tunnel-runtime-probe-refresh");
      }
      if (!nextRunning && isRunning) {
        for (const hostId of topology.missingHostIds) {
          if (Number(hostId) !== Number(host.id) && getTunnelRuntimeHostStatus(tunnelId, hostId) !== true) {
            pushAgentRefresh(hostId, "tunnel-runtime-sync");
          }
        }
      }
      if (shouldLogStatus(`tunnel:${tunnelId}:host:${host.id}`, `running=${!!isRunning}:effective=${nextRunning}:ready=${topology.readyCount}/${topology.hostCount}`, !nextRunning || !!message)) {
        appendPanelLog(
          nextRunning ? "info" : "warn",
          `[Tunnel] status tunnel=${tunnelId} name=${safeStatusLogText((tunnel as any)?.name)} ${isExtraExit ? "extraExit=" : ""}${hostLogText} running=${!!isRunning} effective=${nextRunning} ready=${topology.readyCount}/${topology.hostCount}${logMessage !== "-" ? ` message=${logMessage}` : ""}`,
        );
      }
      return { status: 200, body: { success: true } };
    }
    if (isForwardXTunnel(tunnel) && Number(tunnel.exitHostId) !== Number(host.id) && !isExtraExit) {
      if (shouldLogStatus(`tunnel:${tunnelId}:ignored:${host.id}`, `running=${!!isRunning}`, !!message)) {
        appendPanelLog("info", `[Tunnel] status ignored non-exit ForwardX tunnel=${tunnelId} name=${safeStatusLogText((tunnel as any)?.name)} ${hostLogText} running=${!!isRunning}${logMessage !== "-" ? ` message=${logMessage}` : ""}`);
      }
      return { status: 200, body: { success: true, ignored: true } };
    }
    const nextRunning = await updateDirectTunnelRunningStatus(tunnel, !!isRunning);
    if (nextRunning) {
      requestTunnelTcpingRefresh(tunnelEntryHostIds, "tunnel-tcping-refresh");
    }
    if (shouldLogStatus(`tunnel:${tunnelId}:direct:${host.id}`, `running=${!!isRunning}:effective=${nextRunning}`, !nextRunning || !!message)) {
      appendPanelLog(
        nextRunning ? "info" : "warn",
        `[Tunnel] status tunnel=${tunnelId} name=${safeStatusLogText((tunnel as any)?.name)} ${hostLogText} running=${!!isRunning} effective=${nextRunning}${logMessage !== "-" ? ` message=${logMessage}` : ""}`,
      );
    }
    return { status: 200, body: { success: true } };
  }
  if (typeof ruleId !== "number") {
    return { status: 400, body: { error: "ruleId is required" } };
  }

  const rule = await db.getForwardRuleById(ruleId);
  if (!rule) {
    return { status: 404, body: { error: "rule not found" } };
  }
  let ruleTunnel: any = null;
  let ruleTunnelEntryHostIds: number[] = [];
  let allowed = Number((rule as any).hostId) === Number(host.id);
  if ((rule as any).tunnelId) {
    ruleTunnel = await db.getTunnelById(Number((rule as any).tunnelId));
    if (ruleTunnel) {
      ruleTunnelEntryHostIds = await getTunnelEntryHostIds(ruleTunnel);
      const extraExitHostIds = await getTunnelExtraExitHostIds(Number(ruleTunnel.id));
      allowed = allowed
        || ruleTunnelEntryHostIds.includes(Number(host.id))
        || Number((ruleTunnel as any).exitHostId) === Number(host.id)
        || extraExitHostIds.includes(Number(host.id));
    }
  }
  if (!allowed) {
    return { status: 403, body: { error: "forbidden" } };
  }

  const currentRuleTunnelId = Number((rule as any).tunnelId || 0);
  const reportedRuleTunnelId = Number(tunnelId || 0);
  if (currentRuleTunnelId !== reportedRuleTunnelId && (currentRuleTunnelId > 0 || reportedRuleTunnelId > 0)) {
    if (shouldLogStatus(`rule:${ruleId}:stale-tunnel:${host.id}`, `reported=${reportedRuleTunnelId}:current=${currentRuleTunnelId}`, true)) {
      appendPanelLog(
        "info",
        `[Rule] status ignored stale tunnel rule=${ruleId} name=${safeStatusLogText((rule as any).name)} reportedTunnel=${reportedRuleTunnelId || "-"} currentTunnel=${currentRuleTunnelId || "-"} ${hostLogText} running=${!!isRunning}${logMessage !== "-" ? ` message=${logMessage}` : ""}`,
      );
    }
    return { status: 200, body: { success: true, ignored: true } };
  }

  const reportedRulePort = Number(payload?.sourcePort || 0);
  const currentRulePort = Number((rule as any).sourcePort || 0);
  if (reportedRulePort > 0 && currentRulePort > 0 && reportedRulePort !== currentRulePort) {
    if (shouldLogStatus(`rule:${ruleId}:stale-port:${host.id}`, `reported=${reportedRulePort}:current=${currentRulePort}`)) {
      appendPanelLog(
        "info",
        `[Rule] status ignored stale listener rule=${ruleId} name=${safeStatusLogText((rule as any).name)} ${hostLogText} reportedPort=${reportedRulePort} currentPort=${currentRulePort}`,
      );
    }
    return { status: 200, body: { success: true, ignored: true, stale: true } };
  }

  const reportedProtocol = String(payload?.protocol || "").trim().toLowerCase();
  const currentProtocol = String((rule as any).protocol || "").trim().toLowerCase();
  if (reportedProtocol && currentProtocol && reportedProtocol !== currentProtocol) {
    if (shouldLogStatus(`rule:${ruleId}:stale-protocol:${host.id}`, `reported=${reportedProtocol}:current=${currentProtocol}`)) {
      appendPanelLog(
        "info",
        `[Rule] status ignored stale protocol rule=${ruleId} name=${safeStatusLogText((rule as any).name)} ${hostLogText} reportedProtocol=${reportedProtocol} currentProtocol=${currentProtocol}`,
      );
    }
    return { status: 200, body: { success: true, ignored: true, stale: true } };
  }

  const reportedTargetPort = Number(payload?.targetPort || 0);
  const currentTargetPort = Number((rule as any).targetPort || 0);
  if (reportedTargetPort > 0 && currentTargetPort > 0 && reportedTargetPort !== currentTargetPort) {
    if (shouldLogStatus(`rule:${ruleId}:stale-target-port:${host.id}`, `reported=${reportedTargetPort}:current=${currentTargetPort}`)) {
      appendPanelLog(
        "info",
        `[Rule] status ignored stale target rule=${ruleId} name=${safeStatusLogText((rule as any).name)} ${hostLogText} reportedTargetPort=${reportedTargetPort} currentTargetPort=${currentTargetPort}`,
      );
    }
    return { status: 200, body: { success: true, ignored: true, stale: true } };
  }

  const groupId = Number(rule.forwardGroupId || 0);
  const execution: db.AgentExecutionSubject | undefined = Number(rule.hostId) === Number(host.id)
    && !rule.isForwardGroupTemplate && (!statusType || statusType === "rule") && (groupId > 0 || !currentRuleTunnelId)
    ? { resourceType: "rule", resourceId: Number(rule.forwardGroupRuleId || rule.id), sourceId: rule.id, userId: rule.userId, groupId }
    : undefined;
  const pendingSince = Number(rule.pendingDeleteSinceMs || 0);
  if (payload?.actionOp === "remove" && execution && execution.sourceId !== execution.resourceId && !currentRuleTunnelId
    && rule.pendingDelete && pendingSince > 0) {
    const issuedAt = normalizeAgentStatusIssuedAt(payload.issuedAt);
    // Keep the runtime fence even after the seven-day journal expires. Old
    // Agents without an action timestamp cannot confirm this new retirement.
    if (!issuedAt || issuedAt <= pendingSince) return { status: 200, body: { success: true, stale: true, ignored: true } };
  }
  if (payload?.actionOp === "apply" && execution && execution.sourceId !== execution.resourceId && !currentRuleTunnelId
    && await db.isEarlierRuleDeploymentApply(Number(host.id), rule, payload.issuedAt).catch(() => false)) {
    return { status: 200, body: { success: true, stale: true, ignored: true } };
  }
  const pendingSwitch = readPendingSwitch(rule as any);
  if (pendingSwitch && (rule as any).isEnabled && !(rule as any).pendingDelete) {
    if (Number(host.id) !== Number(rule.hostId) || Number(payload?.issuedAt) !== pendingSwitch.issuedAt || payload?.actionOp !== "apply") {
      return { status: 200, body: { success: true, ignored: true, stale: true } };
    }
    if (isRunning && payload?.actionSucceeded === true) {
      await db.acknowledgeLandingSwitch(ruleId, (rule as any).landingSwitchPending);
      return { status: 200, body: { success: true }, execution };
    }
    if (isRunning) return { status: 200, body: { success: true, ignored: true } }; // No positive action confirmation.
  }
  const wasRunning = !!(rule as any).isRunning;
  const releasedReservation = await db.updateRuleRunningStatus(
    ruleId, !!isRunning, !isRunning && payload?.actionSucceeded === true && payload?.actionOp === "remove",
  );
  await applyFullChainRuleStatus(ruleId, !!isRunning, message);
  // Probe only after the new/changed listener has actually been applied.
  // An immediate probe from the create/update handler can race deployment and
  // store a spurious timeout. This also covers every child of a forward chain.
  if (!wasRunning && isRunning && payload?.actionOp === "apply" && payload?.actionSucceeded === true
    && (rule as any).isEnabled && !(rule as any).pendingDelete) {
    requestHostTcping(Number(host.id));
    pushAgentRefresh(Number(host.id), "forward-rule-applied-tcping", { urgent: true });
  }
  if (
    (wasRunning || !!message)
    && !isRunning
    && !!(rule as any).isEnabled
    && !(rule as any).pendingDelete
    && !!(rule as any).telegramErrorNotifyEnabled
  ) {
    void (async () => {
      const forwardGroupId = Number((rule as any).forwardGroupId || 0);
      const forwardGroup = forwardGroupId > 0
        ? await db.getForwardGroupById(forwardGroupId).catch(() => null)
        : null;
      await notifyForwardRuleError({ rule, host, forwardGroup, message });
    })().catch((error) => {
      console.warn(`[Telegram] Forward rule error notify failed rule=${ruleId}: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  if (ruleTunnel && ruleTunnelEntryHostIds.includes(Number(host.id))) {
    recordTunnelRuntimeHostStatus(Number(ruleTunnel.id), Number(host.id), !!isRunning);
  }
  if (
    !!isRunning
    && ruleTunnel
    && isForwardXTunnel(ruleTunnel)
    && Number((rule as any).tunnelId) > 0
  ) {
    const hops = await hopRepo.getTunnelHops(Number(ruleTunnel.id));
    if (!Array.isArray(hops) || hops.length < 3) {
      await maybeMarkForwardXTunnelRunningFromRule(ruleTunnel);
    }
  }
  const key = `rule:${ruleId}:host:${host.id}`;
  const subject = `[Rule] status rule=${ruleId} name=${safeStatusLogText(rule.name)} tunnel=${Number(rule.tunnelId || tunnelId || 0) || "-"} ${hostLogText} port=${Number(rule.sourcePort) || "-"} type=${safeStatusLogText(rule.forwardType, 32)} proto=${safeStatusLogText(rule.protocol, 32)} target=${safeStatusLogText(rule.targetIp)}:${Number(rule.targetPort) || "-"}`;
  if (!logActionReceipt(key, subject, payload) && shouldLogStatus(key, `running=${!!isRunning}`, !isRunning || !!message)) {
    const unexpectedStop = !isRunning && rule.isEnabled && !rule.pendingDelete;
    appendPanelLog(unexpectedStop ? "warn" : "info", `${subject} running=${!!isRunning}${logMessage !== "-" ? ` message=${logMessage}` : ""}`);
  }
  return { status: 200, body: { success: true }, execution, releasedReservation };
}

async function acceptAgentRuleStatus(host: any, payload: Record<string, any>, receivedAt: number, receivedOrder: number) {
  const result = await applyAgentRuleStatus(host, payload);
  const execution = result.execution;
  if (execution && result.status === 200 && !result.body.ignored) {
    if (execution.resourceType === "landing") {
      logActionReceipt(`landing:${execution.sourceId}:${host.id}`, `[Landing] service=${execution.sourceId} host=${host.id} name=${safeStatusLogText(host.name)} port=${Number(payload.sourcePort) || "-"}`, payload, result.body.removing ? "remove" : "stop");
    }
    if (execution.resourceType === "rule" && execution.sourceId !== execution.resourceId && !payload.tunnelId) {
      const hostId = Number(host.id);
      await db.withRuleDeploymentDelivery(hostId, () => db.recordRuleDeploymentResult({
        hostId, payload, releasedReservation: result.releasedReservation, now: receivedAt, order: receivedOrder,
      })).catch(() => {
        if (shouldLogStatus("rule-deployment:result", "failed", true, 60_000)) {
          appendPanelLog("warn", "[RuleDeployment] Failed to record Agent task outcome");
        }
      });
    }
    // The event viewer must never make an already applied status fail or make
    // an Agent retry its action because an optional history write failed.
    await db.recordAgentExecutionEvent(execution, { id: Number(host.id), name: host.name }, payload).catch(() => {
      if (shouldLogStatus("agent-execution-history:write", "failed", true, 60_000)) {
        appendPanelLog("warn", "[AgentExecutionHistory] Failed to save accepted Agent result");
      }
    });
  } else if (result.status === 200 && result.body.ignored && Number(payload.ruleId) > 0 && !Number(payload.tunnelId || 0)) {
    // A late or mismatched runtime status must not alter the current rule,
    // but an exact issuedAt/endpoint match can still complete its old trace.
    const hostId = Number(host.id);
    await db.withRuleDeploymentDelivery(hostId, () => db.recordRuleDeploymentResult({
      hostId, payload, ignoredForRuntime: true, now: receivedAt, order: receivedOrder,
    })).catch(() => {
      if (shouldLogStatus("rule-deployment:result", "failed", true, 60_000)) {
        appendPanelLog("warn", "[RuleDeployment] Failed to record Agent task outcome");
      }
    });
  }
  return result;
}

export function registerAgentStatusRoutes(agentRouter: Router) {
agentRouter.post("/api/agent/protocol-block", async (req: Request, res: Response) => {
  try {
    const host = await getAgentHostFromRequest(req);
    if (!host) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }

    const ruleId = Number(req.body?.ruleId);
    const tunnelId = Number(req.body?.tunnelId || 0);
    const protocol = String(req.body?.protocol || "").toLowerCase();
    const sourcePort = Number(req.body?.sourcePort || 0);
    if (!ruleId || !["http", "socks", "tls"].includes(protocol)) {
      res.status(400).json({ error: "ruleId and protocol are required" });
      return;
    }

    const rule = await db.getForwardRuleById(ruleId);
    if (!rule) {
      appendPanelLog("info", `[ProtocolBlock] ignored missing rule=${ruleId} tunnel=${Number(tunnelId || 0) || "-"} host=${host.id} protocol=${protocol}`);
      res.json({ success: true, ignored: true });
      return;
    }
    const tunnel = tunnelId ? await db.getTunnelById(tunnelId) : ((rule as any).tunnelId ? await db.getTunnelById((rule as any).tunnelId) : null);
    const tunnelEntryHostIds = tunnel ? await getTunnelEntryHostIds(tunnel) : [];
    const isTunnelEntryHost = tunnelEntryHostIds.includes(Number(host.id));
    const entryHostId = tunnel
      ? (isTunnelEntryHost ? Number(host.id) : Number((tunnel as any).entryHostId))
      : Number((rule as any).hostId);
    const entryHost = entryHostId === Number(host.id) ? host : await db.getHostById(entryHostId);
    const policyAllowsBlock = hostBlocksProtocol(entryHost, protocol);
    const isTunnelRule = !!tunnel
      && Number((rule as any).tunnelId) === Number((tunnel as any).id)
      && (isTunnelEntryHost || Number((tunnel as any).exitHostId) === Number(host.id))
      && policyAllowsBlock;
    const isDirectRule = !tunnel
      && Number((rule as any).hostId) === Number(host.id)
      && policyAllowsBlock;
    const allowed = isTunnelRule || isDirectRule;
    if (!allowed) {
      res.status(403).json({ error: "forbidden" });
      return;
    }

    // The Agent already rejected this connection. Keeping the rule enabled is
    // essential because an unauthenticated Internet scanner must not be able
    // to disable an entire forwarding rule by sending one forbidden request.
    const logKey = `protocol-block:${ruleId}:${host.id}:${protocol}`;
    const logValue = `port=${sourcePort || (rule as any).sourcePort}`;
    if (shouldLogStatus(logKey, logValue, true, PROTOCOL_BLOCK_LOG_INTERVAL_MS)) {
      appendPanelLog(
        "warn",
        `[ProtocolBlock] connection rejected rule=${ruleId} tunnel=${tunnel ? (tunnel as any).id : "-"} host=${host.id} port=${sourcePort || (rule as any).sourcePort} protocol=${protocol} ruleKeptEnabled=true`,
      );
    }
    res.json({ success: true, connectionRejected: true, ruleKeptEnabled: true });
  } catch (error) {
    console.error("[Agent Protocol Block] Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

agentRouter.post("/api/agent/rule-status-batch", async (req: Request, res: Response) => {
  const requestStartedAt = Date.now();
  try {
    const host = await getAgentHostFromRequest(req);
    if (!host) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }
    const statuses = Array.isArray(req.body?.statuses) ? req.body.statuses : [];
    if (statuses.length === 0 || statuses.length > AGENT_STATUS_BATCH_MAX_SIZE) {
      res.status(400).json({ error: `statuses must contain 1-${AGENT_STATUS_BATCH_MAX_SIZE} items` });
      return;
    }
    const outcomes = await mapWithConcurrency(statuses, 16, async (payload, index) => {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return { index, result: { status: 400, body: { error: "invalid status payload" } } as AgentStatusApplyResult };
      }
      const statusPayload = payload as Record<string, any>;
      const receivedOrder = db.nextRuleDeploymentStepOrder();
      const result = await withKeyedTaskLock(
        agentStatusOrderingKey(host.id, statusPayload),
        () => acceptAgentRuleStatus(host, statusPayload, requestStartedAt, receivedOrder),
      );
      return { index, result };
    });
    let accepted = 0;
    let ignored = 0;
    const rejected: Array<{ index: number; status: number; error: string }> = [];
    for (const { index, result } of outcomes) {
      if (result.status >= 400) {
        rejected.push({ index, status: result.status, error: String(result.body?.error || "status rejected") });
        continue;
      }
      accepted += 1;
      if (result.body?.ignored) ignored += 1;
    }
    // Batch callbacks can contain a mixture of stale/unauthorized entries.
    // Keep one aggregate diagnostic per host every five minutes so operators
    // can distinguish a noisy but healthy Agent from a consistently rejected
    // status stream without persisting any payload details.
    if ((ignored > 0 || rejected.length > 0)
      && shouldLogStatus(
        `batch:${host.id}`,
        "ignored-or-rejected",
        true,
        STATUS_IMPORTANT_LOG_INTERVAL_MS,
      )) {
      appendPanelLog(
        rejected.length > 0 ? "warn" : "info",
        `[AgentStatusBatch] host=${host.id} received=${statuses.length} accepted=${accepted} ignored=${ignored} rejected=${rejected.length} duration=${Math.max(0, Date.now() - requestStartedAt)}ms`,
      );
    }
    res.json({ success: true, accepted, ignored, rejected });
  } catch (error) {
    console.error("[Agent Rule Status Batch] Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

agentRouter.post("/api/agent/rule-status", async (req: Request, res: Response) => {
  const requestStartedAt = Date.now();
  const receivedOrder = db.nextRuleDeploymentStepOrder();
  try {
    const host = await getAgentHostFromRequest(req);
    if (!host) {
      res.status(401).json({ error: "Invalid token" });
      return;
    }

    const statusPayload = req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? req.body as Record<string, any>
      : {};
    const result = await withKeyedTaskLock(
      agentStatusOrderingKey(host.id, statusPayload),
      () => acceptAgentRuleStatus(host, statusPayload, requestStartedAt, receivedOrder),
    );
    res.status(result.status).json(result.body);
  } catch (error) {
    console.error("[Agent Rule Status] Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Agent 上报转发自测结果

}
