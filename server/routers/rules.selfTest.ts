import { protectedProcedure, router } from "../_core/trpc";
import { z } from "zod";
import * as db from "../db";
import { appendPanelLog } from "../_core/panelLogger";
import { pushAgentRefresh, pushAgentSelfTest } from "../agentEvents";
import { pushTunnelEndpointRefresh } from "./helpers";
import { requireRuleProtocolEnabled } from "../forwardProtocolSettings";
import { createHopTestBatch, registerHopTest } from "../hopTestState";
import { linkProbeMethodForRule } from "@shared/latencyProbe";
import { ruleLatencySeriesQueryCache as selfTestQueryCache } from "../ruleLatencyQueryCache";
import { selectTopologyTotalTarget } from "../topologyTotalTarget";
import { canDispatchAgentSelfTest, canRunTopologyTcpTest, LIGHTWEIGHT_CHAIN_TCP_VERSION } from "../topologyTcpAgentCapability";

async function requireChainSelfTestAgents(probes: readonly { fromHostId: number; method: string }[]) {
  const hostIds = [...new Set(probes.map(probe => probe.fromHostId))];
  const hosts = await Promise.all(hostIds.map(id => db.getHostById(id)));
  const incompatible = hosts.flatMap((host, index) => {
    if (!host) return [];
    const methods = probes.filter(probe => probe.fromHostId === hostIds[index]).map(probe => probe.method);
    if (methods.every(method => canDispatchAgentSelfTest(host.agentVersion, "forward-chain", method))) return [];
    return [methods.some(method => method !== "tcp")
      ? `${host.name}（轻量 Agent 不支持逐跳 Ping）`
      : `${host.name}（逐跳 TCP 需要轻量 Agent v${LIGHTWEIGHT_CHAIN_TCP_VERSION} 及以上）`];
  });
  if (incompatible.length > 0) throw new Error(`无法执行转发链逐跳探测：${incompatible.join("、")}`);
}

export const selfTestRulesRouter = router({
  // Network topology: one TCP handshake from the selected entrance through
  // the actual first forwarding listener, never a batch of per-hop TCP tests.
  startTopologyTotalTest: protectedProcedure
    .input(z.object({ ruleId: z.number().int().positive(), entryHostId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const rule = await db.getForwardRuleById(input.ruleId) as any;
      if (!rule) throw new Error("规则不存在");
      if (ctx.user.role !== "admin" && Number(rule.userId) !== Number(ctx.user.id)) throw new Error("无权操作此规则");
      await requireRuleProtocolEnabled(rule);
      if (Number(rule.tunnelId || 0) > 0) throw new Error("隧道入口没有可直接探测的 TCP 转发目标");
      if (linkProbeMethodForRule(rule) !== "tcp") throw new Error("纯 UDP 规则无法进行端到端 TCP 自测");
      const { diagnosticSegments } = await import("./diagnostics");
      const segments = await diagnosticSegments("rule", rule);
      const target = selectTopologyTotalTarget(segments, input.entryHostId);
      if (!target) throw new Error("选中入口没有有效的 TCP 首跳监听端口");
      const { targetIp, targetPort } = target;
      const entryHost = await db.getHostById(input.entryHostId);
      if (!entryHost || !canRunTopologyTcpTest(entryHost.agentVersion)) {
        throw new Error("入口轻量 Agent 不支持 TCP 延迟探测，请升级独立轻量 Agent 至 v1.0.9");
      }
      const id = await db.createForwardTest({
        ruleId: rule.id, hostId: input.entryHostId, userId: rule.userId, status: "pending",
        listenOk: false, targetReachable: false, forwardOk: false,
        message: JSON.stringify({ kind: "topology-total", targetIp, targetPort }),
      });
      pushAgentRefresh(input.entryHostId, "topology-total-selftest", { urgent: true });
      pushAgentSelfTest(input.entryHostId, `topology-total-${id}`);
      appendPanelLog("info", `[SelfTest] topology-total rule=${rule.id} test=${id} host=${input.entryHostId} target=${targetIp}:${targetPort}`);
      return { id: Number(id) };
    }),
  tcpingSeries: protectedProcedure
      .input(z.object({
        ruleId: z.number(),
        hours: z.number().min(0.5).max(24 * 7).default(24),
      }))
    .query(async ({ input, ctx }) => {
      const rule = await db.getForwardRuleById(input.ruleId);
      if (!rule) throw new Error("规则不存在");
      if (ctx.user.role !== "admin" && rule.userId !== ctx.user.id) {
        throw new Error("无权查看此规则");
      }
      const since = new Date(Date.now() - input.hours * 3600 * 1000);
      return selfTestQueryCache.get(
        `tcpingSeries:${ctx.user.id}:${input.ruleId}:${input.hours}`,
        { ttlMs: 5_000, staleMs: 0 },
        () => db.getTcpingSeriesByRule(input.ruleId, { since }),
      );
    }),

  startSelfTest: protectedProcedure
    .input(z.object({ ruleId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const rule = await db.getForwardRuleById(input.ruleId);
      if (!rule) throw new Error("规则不存在");
      if (ctx.user.role !== "admin" && rule.userId !== ctx.user.id) {
        throw new Error("无权操作此规则");
      }
      await requireRuleProtocolEnabled(rule);
      const savedTargetRuleId = Number((rule as any).targetRuleId || 0);
      if (savedTargetRuleId > 0) {
        const savedTargetRule = await db.getForwardRuleById(savedTargetRuleId) as any;
        const savedChain = savedTargetRule?.forwardGroupId
          ? await db.getForwardGroupById(Number(savedTargetRule.forwardGroupId)) as any
          : null;
        if (savedTargetRule && String(savedChain?.groupMode || "") === "chain") {
          const probes = await db.getForwardGroupChainProbes(Number(savedChain.id), { includeFinalTarget: true, templateRule: savedTargetRule });
          if (probes.length === 0) throw new Error("引用的转发链没有可测试的有效链路");
          const batchId = createHopTestBatch("saved-forward", Number(rule.id));
          const testHostIds = new Set<number>();
          const sourceGroup = (rule as any).forwardGroupId
            ? await db.getForwardGroupById(Number((rule as any).forwardGroupId)) as any
            : null;
          const sourceHostIds = String(sourceGroup?.groupMode || "") === "port"
            ? await db.getForwardGroupRuleEntryHostIds(Number(sourceGroup.id))
            : [Number(rule.hostId)];
          if (sourceHostIds.length === 0 || sourceHostIds.some((hostId) => hostId <= 0)) {
            throw new Error("当前端口转发没有可测试的入口主机");
          }
          await requireChainSelfTestAgents([
            ...sourceHostIds.map(fromHostId => ({ fromHostId, method: linkProbeMethodForRule(rule) })),
            ...probes,
          ]);
          const hopCount = probes.length + sourceHostIds.length;
          const baseLatencyMode = probes.some((probe) => probe.method === "tcp")
            && ["iptables", "nftables"].includes(String(savedChain.forwardType || "").trim().toLowerCase())
            ? Number(savedChain.entryGroupId || 0) > 0
              ? "multi-source-remaining-path"
              : "remaining-path"
            : "sum";
          const chainLatencyMode = sourceHostIds.length > 1
            ? "multi-source-remaining-path"
            : baseLatencyMode;
          const entryHost = await db.getHostById(Number(probes[0].fromHostId));
          const entryName = String((entryHost as any)?.name || `主机${probes[0].fromHostId}`).trim();
          let outerTestId = 0;
          for (const [index, sourceHostId] of sourceHostIds.entries()) {
            const sourceHost = await db.getHostById(sourceHostId);
            const sourceName = String((sourceHost as any)?.name || `主机${sourceHostId}`).trim();
            const testId = await db.createForwardTest({
              ruleId: rule.id, hostId: sourceHostId, userId: rule.userId, status: "pending",
              listenOk: false, targetReachable: false, forwardOk: false,
              message: JSON.stringify({ kind: "forward-chain", groupId: savedChain.id, ruleId: rule.id,
                entryIp: rule.targetIp, entrySourcePort: rule.targetPort, targetIp: rule.targetIp, targetPort: rule.targetPort,
                method: linkProbeMethodForRule(rule), hopLabel: `${index + 1}/${hopCount} ${sourceName}->${entryName}`,
                routeLabel: `${sourceName} -> ${entryName}`, fromHostId: sourceHostId, toHostId: Number(probes[0].fromHostId), batchId, latencyMode: chainLatencyMode, runtimeDependent: true }),
            });
            if (!outerTestId) outerTestId = Number(testId);
            registerHopTest(batchId, Number(testId));
            testHostIds.add(sourceHostId);
          }
          for (const [index, probe] of probes.entries()) {
            const testId = await db.createForwardTest({
              ruleId: rule.id, hostId: probe.fromHostId, userId: rule.userId, status: "pending",
              listenOk: false, targetReachable: false, forwardOk: false,
              message: JSON.stringify({ kind: "forward-chain", groupId: savedChain.id, ruleId: rule.id,
                entryIp: probe.targetIp, entrySourcePort: probe.targetPort, targetIp: probe.targetIp, targetPort: probe.targetPort,
                method: probe.method, hopLabel: `${sourceHostIds.length + index + 1}/${hopCount} ${probe.hopLabel}`, routeLabel: probe.routeLabel,
                fromHostId: probe.fromHostId, toHostId: probe.toHostId, batchId, latencyMode: chainLatencyMode, runtimeDependent: probe.runtimeDependent }),
            });
            registerHopTest(batchId, Number(testId));
            testHostIds.add(Number(probe.fromHostId));
          }
          for (const hostId of testHostIds) {
            pushAgentRefresh(hostId, "saved-forward-chain-selftest", { urgent: true });
            // A heartbeat can defer self-tests while it requests the Agent's local
            // runtime snapshot. With SSE connected the fallback poller is idle,
            // so wake the independent self-test pull path as well.
            pushAgentSelfTest(hostId, `rule-${rule.id}-${batchId}`);
          }
          return { id: Number(outerTestId), queued: hopCount };
        }
      }
      let hostId = rule.hostId;
      let message: string | null = null;
      if ((rule as any).isForwardGroupTemplate && (rule as any).forwardGroupId) {
        const group = await db.getForwardGroupById(Number((rule as any).forwardGroupId)) as any;
        if (String(group?.groupMode || "failover") === "chain") {
          await db.syncForwardGroupRules(Number(group.id));
          const probes = await db.getForwardGroupChainProbes(Number(group.id), { includeFinalTarget: true, templateRule: rule });
          const chainLatencyMode = probes.some((probe) => probe.method === "tcp")
            && ["iptables", "nftables"].includes(String(group.forwardType || "").trim().toLowerCase())
            ? Number(group.entryGroupId || 0) > 0
              ? "multi-source-remaining-path"
              : "remaining-path"
            : "sum";
          if (probes.length === 0) throw new Error("转发链没有可测试的有效链路");
          await requireChainSelfTestAgents(probes);
          const batchId = createHopTestBatch("fgr", Number(group.id));
          const testHostIds = new Set<number>();
          let firstTestId = 0;
          let queued = 0;
          for (const probe of probes) {
            const probeMessage = JSON.stringify({
              kind: "forward-chain",
              groupId: group.id,
              ruleId: rule.id,
              entryIp: probe.targetIp,
              entrySourcePort: probe.targetPort,
              targetIp: probe.targetIp,
              targetPort: probe.targetPort,
              method: probe.method,
              hopLabel: probe.hopLabel,
              routeLabel: probe.routeLabel,
              fromHostId: probe.fromHostId,
              toHostId: probe.toHostId,
              batchId,
              latencyMode: chainLatencyMode,
              runtimeDependent: probe.runtimeDependent,
            });
            const testId = await db.createForwardTest({
              ruleId: rule.id,
              hostId: probe.fromHostId,
              userId: rule.userId,
              status: "pending",
              listenOk: false,
              targetReachable: false,
              forwardOk: false,
              message: probeMessage,
            });
            if (!firstTestId) firstTestId = Number(testId);
            registerHopTest(batchId, Number(testId));
            testHostIds.add(probe.fromHostId);
            queued += 1;
            appendPanelLog("info", `[SelfTest] rule=${rule.id} forward-chain=${group.id} queued hop=${probe.hopLabel} method=${probe.method} target=${probe.targetIp}:${probe.targetPort}`);
          }
          for (const hostId of testHostIds) {
            pushAgentRefresh(hostId, "forward-chain-rule-selftest", { urgent: true });
            pushAgentSelfTest(hostId, `rule-${rule.id}-${batchId}`);
          }
          return { id: firstTestId, queued };
        }
      }
      if ((rule as any).tunnelId) {
        const tunnel = await db.getTunnelById((rule as any).tunnelId);
        if (!tunnel) throw new Error("隧道不存在");
        hostId = tunnel.exitHostId;
        const targetIp = rule.targetIp;
        if (!targetIp) throw new Error("目标地址不可用，请检查规则目标地址");
        const tunnelLatencyBaseline = await db.getLatestTunnelLatency(Number(tunnel.id));
        const pushed = await pushTunnelEndpointRefresh(tunnel, "forward-selftest-via-tunnel", {
          urgent: true,
          forceTcping: true,
        });
        message = JSON.stringify({
          kind: "forward-via-tunnel",
          tunnelId: tunnel.id,
          entryHostId: tunnel.entryHostId,
          exitHostId: tunnel.exitHostId,
          targetIp,
          targetPort: rule.targetPort,
          method: linkProbeMethodForRule(rule),
          tunnelLatencyBaselineId: Number((tunnelLatencyBaseline as any)?.id || 0),
          refreshPushed: pushed,
        });
        appendPanelLog("info", `[SelfTest] rule=${rule.id} tunnel=${tunnel.id} queued tunnel+target test from exitHost=${tunnel.exitHostId} to target=${targetIp}:${rule.targetPort}`);
      }
      const id = await db.createForwardTest({
        ruleId: rule.id,
        hostId,
        userId: rule.userId,
        status: "pending",
        listenOk: false,
        targetReachable: false,
        forwardOk: false,
        message,
      });
      pushAgentRefresh(hostId, "forward-selftest", { urgent: true });
      pushAgentSelfTest(hostId, `rule-${rule.id}-${id}`);
      if (!(rule as any).tunnelId) {
        appendPanelLog("info", `[SelfTest] rule=${rule.id} queued direct test=${id} from host=${hostId} to target=${rule.targetIp}:${rule.targetPort}`);
      }
      return { id };
    }),

  latestTopologyTests: protectedProcedure
    .input(z.object({ entries: z.array(z.object({ ruleId: z.number().int().positive(), entryHostId: z.number().int().positive() })).max(100) }))
    .query(async ({ input, ctx }) => {
      const started = Date.now();
      const entries = Array.from(new Map(input.entries.map((entry) => [`${entry.ruleId}:${entry.entryHostId}`, entry])).values());
      const ruleIds = Array.from(new Set(entries.map((entry) => entry.ruleId)));
      const rules = new Map((await db.getForwardRulesByIds(ruleIds)).map((rule: any) => [Number(rule.id), rule] as const));
      const allowed = entries.filter(({ ruleId }) => {
        const rule = rules.get(ruleId);
        return rule && (ctx.user.role === "admin" || Number(rule.userId) === Number(ctx.user.id));
      });
      const authorizedMs = Date.now() - started;
      const stored = await db.getLatestTopologyTestsForEntries(allowed);
      if (Date.now() - started > 500) console.warn(`[Topology] slow TCP totals: entries=${allowed.length} results=${stored.size} authorization=${authorizedMs}ms total=${Date.now() - started}ms`);
      return allowed.map(({ ruleId, entryHostId }) => ({
        ruleId, entryHostId, test: stored.get(`${ruleId}:${entryHostId}`) || null,
      }));
    }),
  latestTests: protectedProcedure
    .input(z.object({ ruleIds: z.array(z.number().int().positive()).max(100), includeActive: z.boolean().optional().default(true) }))
    .query(async ({ input, ctx }) => {
      const ids = Array.from(new Set(input.ruleIds));
      const rules = await Promise.all(ids.map((id) => db.getForwardRuleById(id)));
      const allowed = ids.filter((id, index) => rules[index] && (ctx.user.role === "admin" || Number((rules[index] as any).userId) === Number(ctx.user.id)));
      const rows = await Promise.all(allowed.map(async (ruleId) => ({ ruleId, test: await db.getLatestForwardTest(ruleId, { includeActive: input.includeActive }) })));
      return rows;
    }),

  latestTest: protectedProcedure
    .input(z.object({ ruleId: z.number(), includeActive: z.boolean().optional().default(true) }))
    .query(async ({ input, ctx }) => {
      const rule = await db.getForwardRuleById(input.ruleId);
      if (!rule) return null;
      if (ctx.user.role !== "admin" && rule.userId !== ctx.user.id) {
        return null;
      }
      const t = await db.getLatestForwardTest(input.ruleId, { includeActive: input.includeActive });
      return t || null;
    })
});
