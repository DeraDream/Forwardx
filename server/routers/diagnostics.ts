import { z } from "zod";
import { reconcileOrphanedTopologyIncidents } from '../topologyIncidentLifecycle';
import { requireSelfTestCapability } from "../selfTestCapability";
import { protectedProcedure, router } from "../_core/trpc";
import * as db from "../db";
import { pushAgentSelfTest, requestTopologyHostTcping } from "../agentEvents";
import { isAgentVersionAtLeast } from "../agentRouteUtils";
import {
  getForwardGroupChildRulesForTemplate,
  getForwardGroupTemplateRules,
} from "../repositories/forwardRuleRepository";
import { adjustHopTestDetailsForLatencyMode, type HopTestLatencyMode, type HopTestResult } from "../hopTestState";

const DIAGNOSTIC_AGENT_VERSION = "2.2.211";

function hostAddress(host: any) {
  return String(host?.entryIp || host?.ipv4 || host?.ip || host?.publicIp || "").trim();
}

function enabled(value: any) {
  return value !== false && Number(value ?? 1) !== 0;
}

async function tunnelHostIds(tunnel: any) {
  const ids: number[] = [];
  const hops = await db.getTunnelHops(Number(tunnel?.id || 0)).catch(() => []) as any[];
  if (hops.length > 0) {
    for (const hop of hops) {
      const id = Number(hop?.hostId || 0);
      if (id > 0 && !ids.includes(id)) ids.push(id);
    }
  } else {
    for (const value of [tunnel?.entryHostId, tunnel?.exitHostId]) {
      const id = Number(value || 0);
      if (id > 0 && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

async function groupHostIds(group: any) {
  const ids: number[] = [];
  const entryGroupId = Number(group?.entryGroupId || 0);
  if (entryGroupId > 0) {
    const entryGroup = await db.getForwardGroupById(entryGroupId) as any;
    for (const member of entryGroup?.members || []) {
      if (!enabled(member?.isEnabled)) continue;
      const hostId = Number(member?.hostId || 0);
      if (hostId > 0 && !ids.includes(hostId)) ids.push(hostId);
    }
  }
  for (const member of group?.members || []) {
    if (!enabled(member?.isEnabled)) continue;
    if (String(member?.memberType || "host") === "tunnel" && Number(member?.tunnelId || 0) > 0) {
      const tunnel = await db.getTunnelById(Number(member.tunnelId)) as any;
      for (const hostId of await tunnelHostIds(tunnel)) {
        if (!ids.includes(hostId)) ids.push(hostId);
      }
      continue;
    }
    const hostId = Number(member?.hostId || 0);
    if (hostId > 0 && !ids.includes(hostId)) ids.push(hostId);
  }
  return ids;
}

async function ensureAccess(scope: string, id: number, user: any) {
  const admin = String(user?.role) === "admin";
  if (scope === "rule") {
    const resource = await db.getForwardRuleById(id) as any;
    if (!resource) throw new Error("规则不存在");
    if (!admin && Number(resource.userId) !== Number(user.id)) throw new Error("无权查看此规则");
    return resource;
  }
  if (scope === "tunnel") {
    const resource = await db.getTunnelById(id) as any;
    if (!resource) throw new Error("隧道不存在");
    if (!admin && Number(resource.userId) !== Number(user.id)) throw new Error("无权查看此隧道");
    return resource;
  }
  if (scope === "chain") {
    const resource = await db.getForwardGroupById(id) as any;
    if (!resource || String(resource.groupMode || "") !== "chain") throw new Error("转发链不存在");
    if (!admin && Number(resource.userId) !== Number(user.id)) {
      const allowed = await db.checkUserForwardGroupPermission(Number(user.id), id);
      if (!allowed) throw new Error("无权查看此转发链");
    }
    return resource;
  }
  const resource = await db.getFullChainById(id) as any;
  if (!resource) throw new Error("全链路不存在");
  if (!admin && Number(resource.userId) !== Number(user.id)) throw new Error("无权查看此全链路");
  return resource;
}


type DiagnosticSegment = {
  fromHostId: number;
  targetIp: string;
  targetPort: number;
  method: "tcp" | "ping";
  routeLabel: string;
  sourcePort?: number;
  sourceProtocol?: "tcp" | "udp" | "both";
  expectedRuleId?: number;
  expectedForwardType?: string;
  isFinalTarget?: boolean;
};

async function hostTarget(hostId: number) {
  const host = await db.getHostById(hostId) as any;
  return { host, address: hostAddress(host) };
}

async function tunnelSegments(tunnel: any, finalTarget?: { ip: string; port: number } | null): Promise<DiagnosticSegment[]> {
  const segments: DiagnosticSegment[] = [];
  const hops = await db.getTunnelHops(Number(tunnel?.id || 0)).catch(() => []) as any[];
  if (hops.length >= 2) {
    for (let index = 0; index < hops.length - 1; index += 1) {
      const current = hops[index];
      const next = hops[index + 1];
      const fromHostId = Number(current?.hostId || 0);
      const { host: currentHost } = await hostTarget(fromHostId);
      const { host: nextHost, address } = await hostTarget(Number(next?.hostId || 0));
      const targetIp = String(next?.connectHost || address || "").trim();
      const targetPort = Number(next?.listenPort || 0);
      if (fromHostId > 0 && targetIp && targetPort > 0) {
        segments.push({
          fromHostId,
          targetIp,
          targetPort,
          method: "tcp",
          routeLabel: `${currentHost?.name || "主机" + fromHostId} -> ${nextHost?.name || targetIp}`,
        });
      }
    }
  } else {
    const entryHostId = Number(tunnel?.entryHostId || 0);
    const exitHostId = Number(tunnel?.exitHostId || 0);
    const { host: entryHost } = await hostTarget(entryHostId);
    const { host: exitHost, address } = await hostTarget(exitHostId);
    const targetIp = String(tunnel?.connectHost || address || "").trim();
    const targetPort = Number(tunnel?.listenPort || 0);
    if (entryHostId > 0 && targetIp && targetPort > 0) {
      segments.push({
        fromHostId: entryHostId,
        targetIp,
        targetPort,
        method: "tcp",
        routeLabel: `${entryHost?.name || "主机" + entryHostId} -> ${exitHost?.name || targetIp}`,
      });
    }
  }

  if (finalTarget?.ip && finalTarget.port > 0) {
    const exitHostId = Number((hops.at(-1) as any)?.hostId || tunnel?.exitHostId || 0);
    const { host: exitHost } = await hostTarget(exitHostId);
    if (exitHostId > 0) {
      segments.push({
        fromHostId: exitHostId,
        targetIp: finalTarget.ip,
        targetPort: finalTarget.port,
        method: "tcp",
        routeLabel: `${exitHost?.name || "出口"} -> ${finalTarget.ip}:${finalTarget.port}`,
        isFinalTarget: true,
      });
    }
  }
  return segments;
}

export async function diagnosticSegments(scope: "rule" | "tunnel" | "chain" | "full-chain", resource: any): Promise<DiagnosticSegment[]> {
  if (scope === "chain") {
    const probes = await db.getForwardGroupChainProbes(Number(resource.id), { includeFinalTarget: false });
    return probes.map((probe: any) => ({
      fromHostId: Number(probe.fromHostId),
      targetIp: String(probe.targetIp || ""),
      targetPort: Number(probe.targetPort || 0),
      method: (probe.method === "ping" ? "ping" : "tcp") as "ping" | "tcp",
      routeLabel: String(probe.routeLabel || probe.hopLabel || "链路"),
      isFinalTarget: probe.runtimeDependent === false,
    })).filter((item: DiagnosticSegment) => item.fromHostId > 0 && !!item.targetIp && (item.method === "ping" || item.targetPort > 0));
  }

  if (scope === "tunnel") {
    return tunnelSegments(resource);
  }

  if (scope === "rule") {
    const rule = resource as any;
    const targetRuleId = Number(rule.targetRuleId || 0);
    if (targetRuleId > 0) {
      const referenced = await db.getForwardRuleById(targetRuleId) as any;
      const savedGroup = referenced?.forwardGroupId
        ? await db.getForwardGroupById(Number(referenced.forwardGroupId)) as any
        : null;
      if (referenced && String(savedGroup?.groupMode || "") === "chain") {
        const segments: DiagnosticSegment[] = [];
        let sourceHostIds: number[] = [];
        if (Number(rule.forwardGroupId || 0) > 0) {
          const sourceGroup = await db.getForwardGroupById(Number(rule.forwardGroupId)) as any;
          sourceHostIds = String(sourceGroup?.groupMode || "") === "port"
            ? await db.getForwardGroupRuleEntryHostIds(Number(sourceGroup.id))
            : await groupHostIds(sourceGroup);
        } else if (Number(rule.hostId || 0) > 0) {
          sourceHostIds = [Number(rule.hostId)];
        }
        const entryHostId = await db.getForwardGroupDefaultHostId(Number(savedGroup.id));
        const entryHost = await db.getHostById(entryHostId) as any;
        for (const sourceHostId of sourceHostIds) {
          const sourceHost = await db.getHostById(sourceHostId) as any;
          if (String(rule.targetIp || "") && Number(rule.targetPort || 0) > 0) {
            segments.push({
              fromHostId: sourceHostId,
              targetIp: String(rule.targetIp),
              targetPort: Number(rule.targetPort),
              method: "tcp",
              routeLabel: `${sourceHost?.name || "入口"} -> ${entryHost?.name || "引用转发链"}`,
            });
          }
        }
        const probes = await db.getForwardGroupChainProbes(Number(savedGroup.id), { includeFinalTarget: true, templateRule: referenced });
        for (const probe of probes as any[]) {
          segments.push({
            fromHostId: Number(probe.fromHostId),
            targetIp: String(probe.targetIp || ""),
            targetPort: Number(probe.targetPort || 0),
            method: (probe.method === "ping" ? "ping" : "tcp") as "ping" | "tcp",
            routeLabel: String(probe.routeLabel || probe.hopLabel || "链路"),
            isFinalTarget: probe.runtimeDependent === false,
          });
        }
        return segments.filter((item) => item.fromHostId > 0 && item.targetIp && (item.method === "ping" || item.targetPort > 0));
      }
    }

    if (Number(rule.tunnelId || 0) > 0) {
      const tunnel = await db.getTunnelById(Number(rule.tunnelId)) as any;
      if (tunnel) {
        return tunnelSegments(tunnel, {
          ip: String(rule.targetIp || ""),
          port: Number(rule.targetPort || 0),
        });
      }
    }

    if (Number(rule.forwardGroupId || 0) > 0) {
      const group = await db.getForwardGroupById(Number(rule.forwardGroupId)) as any;
      if (String(group?.groupMode || "") === "chain") {
        const probes = await db.getForwardGroupChainProbes(Number(group.id), { includeFinalTarget: true, templateRule: rule });
        return probes.map((probe: any) => ({
          fromHostId: Number(probe.fromHostId),
          targetIp: String(probe.targetIp || ""),
          targetPort: Number(probe.targetPort || 0),
          method: (probe.method === "ping" ? "ping" : "tcp") as "ping" | "tcp",
          routeLabel: String(probe.routeLabel || probe.hopLabel || "链路"),
          isFinalTarget: probe.runtimeDependent === false,
        })).filter((item: DiagnosticSegment) => item.fromHostId > 0 && !!item.targetIp && (item.method === "ping" || item.targetPort > 0));
      }

      const entryHostIds = String(group?.groupMode || "") === "port"
        ? await db.getForwardGroupRuleEntryHostIds(Number(group.id))
        : await groupHostIds(group);
      return Promise.all(entryHostIds.map(async (fromHostId) => {
        const sourceHost = await db.getHostById(fromHostId) as any;
        return {
          fromHostId,
          targetIp: String(rule.targetIp || ""),
          targetPort: Number(rule.targetPort || 0),
          method: "tcp" as const,
          routeLabel: `${sourceHost?.name || "入口"} -> ${String(rule.targetIp || "目标")}:${Number(rule.targetPort || 0)}`,
          isFinalTarget: true,
        };
      }));
    }

    const fromHostId = Number(rule.hostId || 0);
    const sourceHost = await db.getHostById(fromHostId) as any;
    return fromHostId > 0 && String(rule.targetIp || "") && Number(rule.targetPort || 0) > 0
      ? [{
          fromHostId,
          targetIp: String(rule.targetIp),
          targetPort: Number(rule.targetPort),
          method: "tcp",
          routeLabel: `${sourceHost?.name || "入口"} -> ${rule.targetIp}:${rule.targetPort}`,
          isFinalTarget: true,
        }]
      : [];
  }

  const chain = resource as any;
  const nodes = await db.getFullChainNodes(Number(chain.id)) as any[];
  const segments: DiagnosticSegment[] = [];
  let previousExitHostId = 0;
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (String(node?.nodeType || "host") === "forward-chain" && Number(node?.forwardGroupId || 0) > 0) {
      const group = await db.getForwardGroupById(Number(node.forwardGroupId)) as any;
      const templateRule = Number(node.generatedRuleId || 0) > 0
        ? await db.getForwardRuleById(Number(node.generatedRuleId)) as any
        : null;
      const entryHostId = await db.getForwardGroupDefaultHostId(Number(group.id));
      const entryHost = await db.getHostById(entryHostId) as any;
      if (previousExitHostId > 0 && entryHostId > 0) {
        const sourceHost = await db.getHostById(previousExitHostId) as any;
        const targetIp = hostAddress(entryHost);
        if (targetIp && Number(chain.port || 0) > 0) {
          segments.push({
            fromHostId: previousExitHostId,
            targetIp,
            targetPort: Number(chain.port),
            method: "tcp",
            routeLabel: `${sourceHost?.name || "上一跳"} -> ${entryHost?.name || "转发链入口"}`,
          });
        }
      }
      const probes = await db.getForwardGroupChainProbes(Number(group.id), { includeFinalTarget: !!templateRule, templateRule });
      for (const probe of probes as any[]) {
        segments.push({
          fromHostId: Number(probe.fromHostId),
          targetIp: String(probe.targetIp || ""),
          targetPort: Number(probe.targetPort || 0),
          method: (probe.method === "ping" ? "ping" : "tcp") as "ping" | "tcp",
          routeLabel: String(probe.routeLabel || probe.hopLabel || "转发链"),
          isFinalTarget: probe.runtimeDependent === false,
        });
      }
      const memberIds = await groupHostIds(group);
      previousExitHostId = Number(memberIds.at(-1) || entryHostId || 0);
      continue;
    }

    const hostId = Number(node?.hostId || 0);
    if (hostId <= 0) continue;
    if (previousExitHostId > 0) {
      const sourceHost = await db.getHostById(previousExitHostId) as any;
      const targetHost = await db.getHostById(hostId) as any;
      const targetIp = String(node?.ingressIp || hostAddress(targetHost)).trim();
      if (targetIp && Number(chain.port || 0) > 0) {
        segments.push({
          fromHostId: previousExitHostId,
          targetIp,
          targetPort: Number(chain.port),
          method: "tcp",
          routeLabel: `${sourceHost?.name || "上一跳"} -> ${targetHost?.name || targetIp}`,
        });
      }
    }
    previousExitHostId = hostId;
  }
  if (segments.length > 0) segments[segments.length - 1].isFinalTarget = true;
  return segments;
}

export const diagnosticsRouter = router({
  latestSegments: protectedProcedure
    .input(z.object({ ruleIds: z.array(z.number().int().positive()).max(1000), recentSeconds: z.number().int().min(1).max(60).optional(), pollTick: z.number().int().nonnegative().optional() }))
    .query(async ({ input, ctx }) => {
      const started = Date.now();
      const ruleIds = Array.from(new Set(input.ruleIds));
      const rules = await db.getForwardRulesByIds(ruleIds);
      const allowedRules = rules.filter((rule: any) => rule && (String(ctx.user.role) === "admin" || Number(rule.userId) === Number(ctx.user.id))) as any[];
      const allowedRuleIds = allowedRules.map((rule) => Number(rule.id));
      const authorizedMs = Date.now() - started;
      const rows = await db.getLatestTopologySegmentLatency(allowedRuleIds, input.recentSeconds === undefined ? undefined : Math.floor(Date.now() / 1000) - input.recentSeconds);
      if (Date.now() - started > 500) console.warn(`[Topology] slow snapshot: rules=${allowedRuleIds.length} rows=${rows.length} authorization=${authorizedMs}ms total=${Date.now() - started}ms`);
      return rows;
    }),

  topologyBlockLogs: protectedProcedure
    .input(z.object({ limit: z.number().int().min(1).max(500).default(100) }).optional())
    .query(async ({ input, ctx }) => {
      await reconcileOrphanedTopologyIncidents();
      return db.getTopologyBlockLogs({
        userId: Number(ctx.user.id),
        isAdmin: String(ctx.user.role) === "admin",
        limit: input?.limit || 100,
      });
    }),

  refreshSegments: protectedProcedure
    .input(z.object({ ruleId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const rule = await ensureAccess("rule", input.ruleId, ctx.user) as any;
      const segments = await diagnosticSegments("rule", rule);
      const sourceHostIds = Array.from(new Set(segments.map((segment) => Number(segment.fromHostId)).filter((hostId) => hostId > 0)));
      for (const hostId of sourceHostIds) requestTopologyHostTcping(hostId, 0);
      return { requested: sourceHostIds.length, sourceHostIds };
    }),

  startSegment: protectedProcedure
    .input(z.object({ ruleId: z.number().int().positive(), fromHostId: z.number().int().positive(), targetAddress: z.string().trim().min(1).max(253) }))
    .mutation(async ({ input, ctx }) => {
      const rule = await ensureAccess("rule", input.ruleId, ctx.user) as any;
      const targetAddress = input.targetAddress.trim().toLowerCase();
      const segment = (await diagnosticSegments("rule", rule)).find((item) => (
        Number(item.fromHostId) === input.fromHostId
        && String(item.targetIp || "").trim().toLowerCase() === targetAddress
      ));
      if (!segment) throw new Error("所选节点连线不是该规则可探测的实际链路");
      const host = await db.getHostById(segment.fromHostId) as any;
      if (!host?.isOnline) throw new Error(`${host?.name || "源主机"} Agent 离线，无法探测此链路`);
      if (!isAgentVersionAtLeast(host?.agentVersion, DIAGNOSTIC_AGENT_VERSION)) throw new Error(`${host?.name || "源主机"} Agent 版本过低，无法探测此链路`);
      await requireSelfTestCapability(segment.fromHostId, "diagnostic-hop", "ping", true);
      const diagnosticId = `topology-segment-${input.ruleId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      // A topology edge always represents physical RTT. Use ICMP for managed
      // hosts, external IPs and domains alike; forwarding ports are irrelevant.
      const probeMethod = "ping";
      const probePort = 0;
      const testId = await db.createForwardTest({
        ruleId: 0, hostId: segment.fromHostId, userId: Number(ctx.user.id), status: "pending",
        listenOk: false, targetReachable: false, forwardOk: false,
        message: JSON.stringify({ kind: "diagnostic-hop", diagnosticId, targetIp: segment.targetIp, targetPort: probePort,
          method: probeMethod, latencyMode: "sum", sourcePort: Number(segment.sourcePort || 0), sourceProtocol: segment.sourceProtocol || "both",
          expectedRuleId: Number(segment.expectedRuleId || rule.id), expectedForwardType: segment.expectedForwardType || String(rule.forwardType || ""),
          sampleCount: 3, quick: true, isFinalTarget: segment.isFinalTarget === true, hopLabel: "1/1", routeLabel: segment.routeLabel }),
      } as any);
      pushAgentSelfTest(segment.fromHostId, diagnosticId);
      return { diagnosticId, testId: Number(testId) };
    }),

  segmentStatus: protectedProcedure
    .input(z.object({
      testIds: z.array(z.number().int().positive()).min(1).max(64),
    }))
    .query(async ({ input, ctx }) => {
      const rows: Array<{ row: any; meta: any }> = [];
      for (const id of input.testIds) {
        const row = await db.getForwardTestById(id) as any;
        if (!row) continue;
        if (String(ctx.user.role) !== "admin" && Number(row.userId) !== Number(ctx.user.id)) continue;
        let meta: any = null;
        try { meta = JSON.parse(String(row.message || "")); } catch {}
        if (meta?.kind !== 'diagnostic-hop' || !String(meta?.diagnosticId || '').startsWith('topology-segment-')) continue;
        rows.push({ row, meta });
      }

      const latencyMode = (rows.find((item) => item.meta?.latencyMode)?.meta?.latencyMode || "sum") as HopTestLatencyMode;
      const rawDetails: HopTestResult[] = rows.map(({ row, meta }, index) => ({
        success: String(row.status) === "success",
        latencyMs: row.latencyMs == null ? null : Number(row.latencyMs),
        message: typeof meta?.detail === "string" ? meta.detail : null,
        hopLabel: typeof meta?.hopLabel === "string" ? meta.hopLabel : `${index + 1}/${rows.length}`,
        routeLabel: typeof meta?.routeLabel === "string" ? meta.routeLabel : "",
        method: typeof meta?.method === "string" ? meta.method : null,
      }));
      const adjustedDetails = adjustHopTestDetailsForLatencyMode(rawDetails, latencyMode);

      const sampleArrays = rows.map(({ meta }) =>
        Array.isArray(meta?.latencySamples)
          ? meta.latencySamples.map((value: unknown) => Number(value)).filter((value: number) => Number.isFinite(value) && value >= 0).slice(0, 8)
          : []
      );
      const successfulSampleCounts = rows
        .map(({ row }, index) => String(row.status) === "success" ? sampleArrays[index].length : 0)
        .filter((count) => count > 0);
      const commonSampleCount = successfulSampleCounts.length === rows.filter(({ row }) => String(row.status) === "success").length
        && successfulSampleCounts.length > 0
        ? Math.min(...successfulSampleCounts)
        : 0;
      const adjustedSamplesByRow: number[][] = rows.map(() => []);

      for (let sampleIndex = 0; sampleIndex < commonSampleCount; sampleIndex += 1) {
        const sampleDetails: HopTestResult[] = rows.map(({ row, meta }, index) => ({
          success: String(row.status) === "success" && Number.isFinite(sampleArrays[index]?.[sampleIndex]),
          latencyMs: Number.isFinite(sampleArrays[index]?.[sampleIndex]) ? sampleArrays[index][sampleIndex] : null,
          message: null,
          hopLabel: typeof meta?.hopLabel === "string" ? meta.hopLabel : `${index + 1}/${rows.length}`,
          routeLabel: typeof meta?.routeLabel === "string" ? meta.routeLabel : "",
          method: typeof meta?.method === "string" ? meta.method : null,
        }));
        const adjustedSampleDetails = adjustHopTestDetailsForLatencyMode(sampleDetails, latencyMode);
        adjustedSampleDetails.forEach((detail, index) => {
          const value = Number(detail.latencyMs);
          if (detail.success && Number.isFinite(value) && value >= 0) adjustedSamplesByRow[index].push(value);
        });
      }

      const median = (values: number[]) => {
        if (values.length === 0) return null;
        const sorted = [...values].sort((a, b) => a - b);
        const middle = Math.floor(sorted.length / 2);
        return sorted.length % 2 === 0
          ? Math.round((sorted[middle - 1] + sorted[middle]) / 2)
          : Math.round(sorted[middle]);
      };
      const average = (values: number[]) =>
        values.length > 0 ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null;
      const jitter = (values: number[]) => {
        if (values.length < 2) return 0;
        let total = 0;
        for (let index = 1; index < values.length; index += 1) total += Math.abs(values[index] - values[index - 1]);
        return Math.round(total / (values.length - 1));
      };

      return rows.map(({ row, meta }, index) => {
        const adjusted = adjustedDetails[index];
        const rawLatencyMs = row.latencyMs == null ? null : Number(row.latencyMs);
        const samples = adjustedSamplesByRow[index];
        const sampleLatency = median(samples);
        const latencyMs = sampleLatency ?? (adjusted?.latencyMs == null ? null : Number(adjusted.latencyMs));
        const latencyAdjusted = rawLatencyMs !== null
          && latencyMs !== null
          && Math.round(rawLatencyMs) !== Math.round(latencyMs);
        const targetText = String(meta?.targetIp || "").trim()
          ? `${String(meta.targetIp)}${Number(meta?.targetPort || 0) > 0 ? ":" + Number(meta.targetPort) : ""}`
          : "";
        const methodText = String(meta?.method || "tcp").toUpperCase();
        const displayDetail = latencyAdjusted && String(row.status) === "success"
          ? `${targetText ? "目标 " + targetText + " " : ""}${methodText}可达，逐跳延迟 ${Math.round(latencyMs || 0)}ms`
          : typeof meta?.detail === "string" ? meta.detail : "";

        const inspection = meta?.portInspection && typeof meta.portInspection === "object"
          ? meta.portInspection
          : null;
        const issues: Array<{ severity: "warn" | "fail"; message: string }> = [];
        if (inspection?.portConflict === true) {
          issues.push({ severity: "fail", message: "检测到监听端口冲突" });
        }
        if (
          Number(meta?.sourcePort || 0) > 0
          && Number(meta?.expectedRuleId || 0) > 0
          && inspection?.available === true
          && inspection?.runtimeReady !== true
        ) {
          issues.push({ severity: "fail", message: "Agent 实测运行规则未就绪" });
        }
        const attempts = Math.max(0, Number(meta?.sampleAttempts || 0));
        const successes = Math.max(0, Number(meta?.sampleSuccesses || 0));
        if (attempts > 0 && successes < attempts && successes > 0) {
          issues.push({ severity: "warn", message: `稳定性采样 ${successes}/${attempts} 成功` });
        }
        if (meta?.dnsError && meta?.dnsSkipped !== true) {
          issues.push({ severity: "fail", message: `DNS 解析失败：${String(meta.dnsError)}` });
        }

        return {
          id: Number(row.id),
          status: String(row.status || "pending"),
          latencyMs,
          rawLatencyMs,
          latencyAdjusted,
          latencyMode,
          latencySamples: samples,
          minLatencyMs: samples.length ? Math.round(Math.min(...samples)) : latencyMs,
          averageLatencyMs: samples.length ? average(samples) : latencyMs,
          maxLatencyMs: samples.length ? Math.round(Math.max(...samples)) : latencyMs,
          jitterMs: samples.length ? jitter(samples) : Number(meta?.jitterMs || 0),
          sampleAttempts: attempts,
          sampleSuccesses: successes,
          dnsMs: meta?.dnsMs == null ? null : Number(meta.dnsMs),
          dnsAddresses: Array.isArray(meta?.dnsAddresses) ? meta.dnsAddresses : [],
          dnsError: String(meta?.dnsError || ""),
          dnsSkipped: meta?.dnsSkipped === true,
          portInspection: inspection,
          isFinalTarget: meta?.isFinalTarget === true,
          issues,
          success: String(row.status) === "success",
          targetReachable: !!row.targetReachable,
          message: JSON.stringify({
            ...(meta || {}),
            latencyMs,
            rawLatencyMs,
            latencyAdjusted,
            latencySamples: samples,
            minLatencyMs: samples.length ? Math.round(Math.min(...samples)) : latencyMs,
            averageLatencyMs: samples.length ? average(samples) : latencyMs,
            maxLatencyMs: samples.length ? Math.round(Math.max(...samples)) : latencyMs,
            jitterMs: samples.length ? jitter(samples) : Number(meta?.jitterMs || 0),
            issues,
            detail: displayDetail,
          }),
          routeLabel: typeof meta?.routeLabel === "string" ? meta.routeLabel : "",
          hopLabel: typeof meta?.hopLabel === "string" ? meta.hopLabel : "",
          updatedAt: row.updatedAt,
        };
      });
    }),

});
