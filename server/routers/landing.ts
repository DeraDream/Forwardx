import { applyDependencyCleanup, landingCleanupPlan } from '../dependencyCleanup';
import { randomBytes, randomInt } from "node:crypto";
import { protectedProcedure, router } from "../_core/trpc";
import { hy2DraftInput, hy2ManagedInput, hy2Port, renderHy2ServerConfig } from "../landingHy2";
import { z } from "zod";
import * as db from "../db";
import { pushAgentRefresh, requestHostTcping } from "../agentEvents";
import { reserveSpecificHostPort } from "../portReservations";
import { getLandingPortCheck, requestLandingPortCheck } from "../landingPortChecks";
import { assertPortNotSystemReserved, getSystemReservedPort } from "../systemReservedPorts";
import { supportsManagedLandingSS } from "../landingHostEligibility";
import { canUseForwardRuleResource, getLinkAccessScope } from "../linkAccessView";
import { isManagedForwardGroupChildRule } from "../forwardRuleVisibility";
import { getLandingGroup, listLandingGroups, removeLandingGroup, saveLandingGroup } from "../repositories/landingGroupRepository";
import { resolveLandingGroupActiveService } from "../landingGroupTarget";
import { landingGroupPathHealthAt } from "../landingGroupProbes";
import { getDb, withDatabaseTransaction } from "../dbRuntime";
import { forwardRules, landingServices, landingGroupProbeLatest } from "../../drizzle/schema";
import { assertLandingSSCredentials, generateLandingSSPassword } from "../landingSSCredentials";
import { LANDING_SS_METHODS as METHODS, landingSSCoreChanged } from "../../shared/landingSSMethods";
import { assertLandingServiceNotMigrating, getLandingRuleReferences, refreshLandingRuleAgents, updateLandingRuleReferences, withLandingServiceLock } from "../landingServiceMigration";

const isAdmin = (user: any) => String(user?.role) === "admin";
const DEFAULT_LANDING_LATENCY_TARGET = "https://www.gstatic.com/generate_204";

function parseLandingLatencyTarget(raw: string, requestedPort?: number) {
  const value = String(raw || "").trim() || DEFAULT_LANDING_LATENCY_TARGET;
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `tcp://${value}`);
  } catch {
    throw new Error("延迟测试地址格式无效，请填写域名、IP 或 https:// 地址");
  }
  if (!parsed.hostname) throw new Error("延迟测试地址缺少主机名");
  const embeddedPort = Number(parsed.port || 0);
  const port = embeddedPort || (parsed.protocol === "https:" ? 443 : Number(requestedPort || 443));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("延迟测试端口无效");
  return { host: parsed.hostname, port };
}

async function requireEligibleHost(user: any, hostId: number) {
  const host = await db.getHostById(hostId) as any;
  if (!host) throw new Error("主机不存在");
  if (!isAdmin(user) && Number(host.userId) !== Number(user.id)) throw new Error("无权使用该主机");
  if (!supportsManagedLandingSS(host)) throw new Error("该主机需要安装标准 Agent 才能部署落地 SS");
  return host;
}

function assertHy2PortCheck(id: string, hostId: number, port: number) {
  const check = getLandingPortCheck(id);
  if (!check?.completedAt || !check.available || check.protocol !== "udp" || check.hostId !== hostId || check.port !== port) {
    throw new Error("请先通过当前落地机的 UDP 端口检测");
  }
}

function publicEndpoint(host: any) {
  return String(host?.entryIp || host?.ipv4 || host?.ip || "").trim();
}
function exitEndpoint(host: any) {
  return String(host?.ipv4 || host?.ip || host?.entryIp || "").trim();
}

function landingReferenceKind(rule: any, groupModes: Map<number, string>) {
  const groupMode = groupModes.get(Number(rule?.forwardGroupId || 0)) || "";
  if (groupMode === "port") return "port";
  if (groupMode === "chain") return "chain";
  if (groupMode) return "group";
  return String(rule?.forwardType || "") === "gost" && Number(rule?.tunnelId || 0) > 0 ? "tunnel" : "port";
}

const landingGroupInput = z.object({
  id: z.number().int().positive().optional(),
  name: z.string().trim().min(1).max(128),
  hostIds: z.array(z.number().int().positive()).min(1).max(10),
});

export const landingRouter = router({
  groups: protectedProcedure.query(async ({ ctx }) => {
    const groups = await listLandingGroups(isAdmin(ctx.user) ? undefined : Number(ctx.user.id));
    if (!groups.length) return [];
    const database = await getDb();
    if (!database) return groups.map((group: any) => ({ ...group, memberHealth: [] }));
    const [services, rules, probes] = await Promise.all([
      database.select({ id: landingServices.id, hostId: landingServices.hostId, landingGroupId: landingServices.landingGroupId, endpoint: landingServices.endpoint, port: landingServices.port, status: landingServices.status }).from(landingServices),
      database.select({ hostId: forwardRules.hostId, targetLandingGroupId: forwardRules.targetLandingGroupId, isEnabled: forwardRules.isEnabled, pendingDelete: forwardRules.pendingDelete }).from(forwardRules),
      database.select().from(landingGroupProbeLatest),
    ]);
    return groups.map((group: any) => {
      const sources: number[] = Array.from(new Set(rules.filter((rule: any) => Number(rule.targetLandingGroupId) === group.id && rule.isEnabled && !rule.pendingDelete).map((rule: any) => Number(rule.hostId))));
      const memberHealth = group.hostIds.map((hostId: number) => {
        const service = services.find((item: any) => item.landingGroupId === group.id && item.hostId === hostId);
        const path = service && sources.length ? landingGroupPathHealthAt(probes.filter((probe: any) => probe.groupId === group.id), service, sources) : null;
        return { hostId, serviceId: service?.id || null, serviceStatus: service?.status || "missing", pathHealth: !sources.length ? "unbound" : path === true ? "reachable" : path === false ? "blocked" : "pending" };
      });
      return { ...group, memberHealth };
    });
  }),
  saveGroup: protectedProcedure.input(landingGroupInput).mutation(async ({ input, ctx }) => {
    if (new Set(input.hostIds).size !== input.hostIds.length) throw new Error("落地组成员不可重复");
    const existing = input.id ? await getLandingGroup(input.id) : null;
    if (input.id && (!existing || (!isAdmin(ctx.user) && existing.userId !== Number(ctx.user.id)))) throw new Error("无权编辑该落地组");
    if (existing && existing.hostIds.some((id: number) => !input.hostIds.includes(id))) {
      const services = await db.getLandingServices(existing.userId, true);
      if (services.some((service: any) => Number(service.landingGroupId) === existing.id && !input.hostIds.includes(Number(service.hostId)))) {
        throw new Error("移除成员前请先处理其落地组 SS 服务");
      }
    }
    for (const hostId of input.hostIds) {
      const host = await requireEligibleHost(ctx.user, hostId);
      if (Number(host.userId) !== Number(existing?.userId || ctx.user.id)) throw new Error("落地组只能包含同一用户的主机");
    }
    return { id: await saveLandingGroup({ id: input.id, name: input.name, userId: Number(existing?.userId || ctx.user.id), hostIds: input.hostIds }) };
  }),
  removeGroup: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ input, ctx }) => {
    const group = await getLandingGroup(input.id);
    if (!group || (!isAdmin(ctx.user) && group.userId !== Number(ctx.user.id))) throw new Error("无权删除该落地组");
    await removeLandingGroup(input.id);
    return { success: true };
  }),
  bindGroupRule: protectedProcedure.input(z.object({ groupId: z.number().int().positive(), ruleId: z.number().int().positive() })).mutation(async ({ input, ctx }) => {
    const group = await getLandingGroup(input.groupId);
    const rule = await db.getForwardRuleById(input.ruleId) as any;
    if (!group || !rule || (!isAdmin(ctx.user) && (group.userId !== Number(ctx.user.id) || Number(rule.userId) !== Number(ctx.user.id)))) throw new Error("无权绑定落地组或转发规则");
    if (group.userId !== Number(rule.userId)) throw new Error("落地组与规则必须属于同一用户");
    if (group.hostIds.includes(Number(rule.hostId))) throw new Error("规则入口不能与落地组成员使用同一台主机，避免自转发回环");
    if (rule.pendingDelete || rule.forwardGroupId || rule.isForwardGroupTemplate || rule.tunnelId || rule.targetRuleId || rule.failoverEnabled) throw new Error("当前仅支持未启用其他主备模式的独立直达转发规则绑定落地组");
    if (rule.targetLandingGroupId && Number(rule.targetLandingGroupId) !== group.id) throw new Error("请先解绑原落地组");
    const { service } = await resolveLandingGroupActiveService(group.id, group.userId);
    await db.updateForwardRule(input.ruleId, { targetLandingGroupId: group.id, copySsHostMode: "entry" });
    pushAgentRefresh(Number(rule.hostId), "landing-group-bind", { urgent: true });
    return { activeServiceId: Number(service.id) };
  }),
  unbindGroupRule: protectedProcedure.input(z.object({ ruleId: z.number().int().positive() })).mutation(async ({ input, ctx }) => {
    const rule = await db.getForwardRuleById(input.ruleId) as any;
    if (!rule || (!isAdmin(ctx.user) && Number(rule.userId) !== Number(ctx.user.id))) throw new Error("无权修改此规则");
    await db.updateForwardRule(input.ruleId, { targetLandingGroupId: null });
    // The rule retains its last selected SS and target after unbinding.
    return { success: true };
  }),
  deployableHosts: protectedProcedure.query(async ({ ctx }) => {
    const ownerId = isAdmin(ctx.user) ? undefined : Number(ctx.user.id);
    const [hosts, markers] = await Promise.all([db.getHosts(ownerId), db.getLandingHosts(ownerId)]);
    const disabledIds = new Set(markers.filter((marker: any) => marker.isEnabled === false).map((marker: any) => Number(marker.hostId)));
    return (hosts as any[]).filter(supportsManagedLandingSS).map((host) => ({
      hostId: Number(host.id),
      hostDisabled: disabledIds.has(Number(host.id)),
      host: { id: Number(host.id), userId: Number(host.userId), name: host.name, ip: publicEndpoint(host), exitIp: exitEndpoint(host), isOnline: !!host.isOnline },
    }));
  }),
  eligibleHosts: protectedProcedure.query(async ({ ctx }) => {
    const ownerUserId = isAdmin(ctx.user) ? undefined : ctx.user.id;
    const [markers, services, rules, groups] = await Promise.all([
      db.getLandingHosts(ownerUserId),
      db.getLandingServices(ownerUserId),
      db.getForwardRules(ownerUserId),
      db.getForwardGroups(ownerUserId),
    ]);
    const servicesByHost = new Map<number, any[]>();
    for (const service of services) {
      const hostId = Number((service as any).hostId || 0);
      if (!hostId) continue;
      const items = servicesByHost.get(hostId) || [];
      items.push(service);
      servicesByHost.set(hostId, items);
    }
    const groupModes = new Map<number, string>(groups.map((group: any) => [Number(group.id), String(group.groupMode || "").toLowerCase()]));
    const result = [] as any[];
    for (const marker of markers) {
      const host = await db.getHostById(marker.hostId) as any;
      if (!host) continue;
      const hostServices = servicesByHost.get(Number(marker.hostId)) || [];
      const serviceIds = new Set(hostServices.map((service: any) => Number(service.id)));
      let portForwardReferenceCount = 0;
      let forwardChainReferenceCount = 0;
      for (const rule of rules) {
        if (!serviceIds.has(Number(rule.targetLandingServiceId || 0)) || rule.pendingDelete || isManagedForwardGroupChildRule(rule)) continue;
        const kind = landingReferenceKind(rule, groupModes);
        if (kind === "port") portForwardReferenceCount += 1;
        if (kind === "chain") forwardChainReferenceCount += 1;
      }
      result.push({
        ...marker,
        host: { id: Number(host.id), name: host.name, ip: publicEndpoint(host), exitIp: exitEndpoint(host), isOnline: !!host.isOnline, agentVersion: host.agentVersion || "" },
        landingServiceCount: hostServices.length,
        portForwardReferenceCount,
        forwardChainReferenceCount,
      });
    }
    return result;
  }),
  references: protectedProcedure.input(z.object({ hostId: z.number().int().positive() })).query(async ({ input, ctx }) => {
    const marker = await db.getLandingHostByHostId(input.hostId) as any;
    if (!marker) throw new Error("该主机尚未标记为落地机");
    if (!isAdmin(ctx.user) && Number(marker.userId) !== Number(ctx.user.id)) throw new Error("无权查看该落地机");
    const [allServices, rules, groups, scope] = await Promise.all([
      db.getLandingServices(isAdmin(ctx.user) ? undefined : ctx.user.id),
      db.getForwardRules(isAdmin(ctx.user) ? undefined : ctx.user.id),
      db.getForwardGroups(isAdmin(ctx.user) ? undefined : ctx.user.id),
      getLinkAccessScope(ctx.user),
    ]);
    const services = allServices.filter((service: any) => Number(service.hostId) === input.hostId);
    const groupModes = new Map<number, string>(groups.map((group: any) => [Number(group.id), String(group.groupMode || "").toLowerCase()]));
    const groupsById = new Map<number, any>(groups.map((group: any) => [Number(group.id), group]));
    const serviceIds = new Set(services.map((service: any) => Number(service.id)));
    const referenced = rules.filter((rule: any) => serviceIds.has(Number(rule.targetLandingServiceId || 0)) && !rule.pendingDelete && !isManagedForwardGroupChildRule(rule));
    const hostIds: number[] = [...new Set<number>([input.hostId, ...referenced.map((rule: any) => Number(rule.hostId)).filter(Boolean)])];
    const [hosts, groupRuntime] = await Promise.all([
      Promise.all(hostIds.map(async (id) => [id, await db.getHostById(id)] as const)),
      db.getForwardGroupRuntimeForTemplates(referenced.filter((rule: any) => canUseForwardRuleResource(rule, scope))),
    ]);
    const hostById = new Map(hosts);
    const landingHost = hostById.get(input.hostId);
    const ruleDetail = (rule: any) => ({
      id: Number(rule.id), name: String(rule.name || `转发 #${rule.id}`), isEnabled: !!rule.isEnabled, isRunning: !!rule.isRunning,
      protocol: String(rule.protocol || "both").toUpperCase(), sourcePort: Number(rule.sourcePort), targetIp: String(rule.targetIp || "-"), targetPort: Number(rule.targetPort || 0),
      sourceHost: hostById.get(Number(rule.hostId))?.name || `主机 #${rule.hostId}`,
      sourceAgentOnline: hostById.get(Number(rule.hostId))?.isOnline ?? null,
      groupName: Number(rule.forwardGroupId || 0) ? String(groupsById.get(Number(rule.forwardGroupId))?.name || `转发组 #${rule.forwardGroupId}`) : "",
      resourceAccessAllowed: canUseForwardRuleResource(rule, scope),
      protocolBlockReason: rule.protocolBlockReason,
      groupRuntime: groupRuntime.get(Number(rule.id)) || null,
    });
    return {
      services: services.map((service: any) => ({
        id: Number(service.id), name: service.name, protocol: String(service.protocol || "ss").toUpperCase(), method: service.method,
        port: Number(service.port), endpoint: service.endpoint, isEnabled: !!service.isEnabled, status: service.status, statusMessage: service.statusMessage,
        latestLatencyMs: service.latestLatencyMs, agentOnline: landingHost?.isOnline ?? null, hostPaused: marker.isEnabled === false,
      })),
      portForwards: referenced.filter((rule: any) => landingReferenceKind(rule, groupModes) === "port").map(ruleDetail),
      forwardChains: referenced.filter((rule: any) => landingReferenceKind(rule, groupModes) === "chain").map(ruleDetail),
    };
  }),
  markHost: protectedProcedure.input(z.object({ hostId: z.number().int().positive() })).mutation(async ({ input, ctx }) => {
    const host = await db.getHostById(input.hostId) as any;
    if (!host) throw new Error("主机不存在");
    if (!isAdmin(ctx.user) && Number(host.userId) !== Number(ctx.user.id)) throw new Error("无权标记该主机");
    const existing = await db.getLandingHostByHostId(input.hostId);
    if (existing) return existing;
    const id = await db.createLandingHost({ hostId: input.hostId, userId: Number(host.userId) });
    return { id, hostId: input.hostId };
  }),
  setHostEnabled: protectedProcedure.input(z.object({ hostId: z.number().int().positive(), isEnabled: z.boolean() })).mutation(async ({ input, ctx }) => {
    const marker = await db.getLandingHostByHostId(input.hostId) as any;
    if (!marker) throw new Error("该主机尚未标记为落地机");
    if (!isAdmin(ctx.user) && Number(marker.userId) !== Number(ctx.user.id)) throw new Error("无权修改该落地机");
    await db.updateLandingHost(input.hostId, { isEnabled: input.isEnabled });
    pushAgentRefresh(input.hostId, input.isEnabled ? "landing-host-enable" : "landing-host-disable", { urgent: true });
    return { success: true, isEnabled: input.isEnabled };
  }),
  unmarkHost: protectedProcedure.input(z.object({ hostId: z.number().int().positive() })).mutation(async ({ input, ctx }) => {
    const marker = await db.getLandingHostByHostId(input.hostId) as any;
    if (!marker) return { success: true };
    if (!isAdmin(ctx.user) && Number(marker.userId) !== Number(ctx.user.id)) throw new Error("无权取消标记该主机");
    const services = await db.getLandingServicesForHost(input.hostId);
    if (services.length) throw new Error("该落地机仍有 Shadowsocks 服务，请先删除服务");
    await db.deleteLandingHost(input.hostId);
    return { success: true };
  }),
  list: protectedProcedure.query(async ({ ctx }) => db.getLandingServices(isAdmin(ctx.user) ? undefined : ctx.user.id, true)),
  resetTraffic: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ input, ctx }) => {
    const service = await db.getLandingServiceById(input.id, false) as any;
    if (!service) throw new Error("落地服务不存在");
    if (!isAdmin(ctx.user) && Number(service.userId) !== Number(ctx.user.id)) throw new Error("无权重置此服务流量");
    if (service.isFullChainManaged) return db.resetFullChainHistoryForLandingService(input.id);
    return db.resetLandingServiceTraffic(input.id);
  }),
  latencySeries: protectedProcedure.input(z.object({ id: z.number().int().positive(), hours: z.number().min(0.5).max(72).default(24) })).query(async ({ input, ctx }) => {
    const service = await db.getLandingServiceById(input.id, false) as any;
    if (!service) throw new Error("落地服务不存在");
    if (!isAdmin(ctx.user) && Number(service.userId) !== Number(ctx.user.id)) throw new Error("无权查看此服务");
    return db.getLandingServiceLatencySeries(Number(service.id), new Date(Date.now() - input.hours * 3600 * 1000));
  }),
  startLatencyTest: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ input, ctx }) => {
    const service = await db.getLandingServiceById(input.id, false) as any;
    if (!service) throw new Error("落地服务不存在");
    if (!isAdmin(ctx.user) && Number(service.userId) !== Number(ctx.user.id)) throw new Error("无权测试此服务");
    if (service.isExternal) throw new Error("外部服务不支持面板发起的出口 TCP 延迟探测");
    if (service.isEnabled === false || service.status !== "running") throw new Error("该落地服务未确认运行，无法探测");
    const host = await db.getHostById(Number(service.hostId));
    const marker = await db.getLandingHostByHostId(Number(service.hostId));
    if (!host?.isOnline || marker?.isEnabled === false) throw new Error("落地机离线或已暂停，无法探测");
    requestHostTcping(Number(service.hostId));
    pushAgentRefresh(Number(service.hostId), "landing-service-tcping", { urgent: true });
    return { queued: true };
  }),
  hy2DraftDefaults: protectedProcedure.input(z.object({ hostId: z.number().int().positive() })).mutation(async ({ input, ctx }) => {
    await requireEligibleHost(ctx.user, input.hostId);
    for (let attempt = 0; attempt < 24; attempt++) {
      const port = randomInt(20000, 49152);
      if (await getSystemReservedPort(input.hostId, port) || await db.isPortUsedOnHost(input.hostId, port, undefined, "udp")) continue;
      return { port, password: randomBytes(24).toString("base64url"), obfsPassword: randomBytes(24).toString("base64url") };
    }
    throw new Error("没有找到可用的候选 UDP 端口，请重试或手动填写");
  }),
  previewHy2: protectedProcedure.input(z.object({ draft: hy2DraftInput, portCheckId: z.string().uuid() })).mutation(async ({ input, ctx }) => {
    const { draft, portCheckId } = input;
    await requireEligibleHost(ctx.user, draft.hostId);
    assertHy2PortCheck(portCheckId, draft.hostId, draft.port);
    await assertPortNotSystemReserved(draft.hostId, draft.port);
    if (await db.isPortUsedOnHost(draft.hostId, draft.port, undefined, "udp")) throw new Error("UDP 端口已被占用，请重新检测");
    return { config: renderHy2ServerConfig(draft) };
  }),
  createHy2: protectedProcedure.input(z.object({ service: hy2ManagedInput, portCheckId: z.string().uuid() })).mutation(async ({ input, ctx }) => {
    const { hostId, name, port, password, obfsPassword } = input.service;
    const host = await requireEligibleHost(ctx.user, hostId);
    if (!host.isOnline) throw new Error("落地机不在线");
    if ((await db.getLandingHostByHostId(hostId))?.isEnabled === false) throw new Error("该主机的落地服务总开关已关闭");
    const endpoint = exitEndpoint(host);
    if (!endpoint) throw new Error("落地机未配置可转发到的地址");
    assertHy2PortCheck(input.portCheckId, hostId, port);
    await assertPortNotSystemReserved(hostId, port);
    const reservation = await reserveSpecificHostPort({ hostId, port, protocol: "udp", isUsed: candidate => db.isPortUsedOnHost(hostId, candidate, undefined, "udp") });
    if (!reservation) throw new Error("UDP 端口已被其他转发或落地服务占用");
    try {
      const id = await db.createLandingService({ hostId, userId: Number(host.userId), name, port, password, endpoint,
        protocol: "hy2", method: "self-signed", hy2ObfsPassword: obfsPassword ?? null,
        isEnabled: true, status: "pending", statusMessage: "等待 Agent 部署 Hysteria2",
      });
      pushAgentRefresh(hostId, "landing-hy2-create", { urgent: true });
      return { id };
    } finally { reservation.release(); }
  }),
  checkPort: protectedProcedure.input(z.object({ hostId: z.number().int().positive(), port: hy2Port, excludeId: z.number().int().positive().optional(), protocol: z.enum(["udp", "both"]).default("both") })).query(async ({ input, ctx }) => {
    await requireEligibleHost(ctx.user, input.hostId);
    const reserved = await getSystemReservedPort(input.hostId, input.port);
    if (reserved) return { available: false, complete: true, message: reserved.message };
    const services = await db.getLandingServicesForHost(input.hostId);
    const occupied = services.some((item: any) => Number(item.port) === input.port && Number(item.id) !== Number(input.excludeId || 0));
    if (occupied) return { available: false, complete: true, message: "端口已被另一个落地服务使用" };
    if (input.protocol === "udp" && await db.isPortUsedOnHost(input.hostId, input.port, undefined, "udp")) {
      return { available: false, complete: true, message: "UDP 端口已被其他服务或转发规则占用" };
    }
    const check = requestLandingPortCheck(input.hostId, input.port, input.protocol);
    pushAgentRefresh(input.hostId, "landing-port-check", { urgent: true });
    return { available: null, complete: false, checkId: check.id, message: "正在请求 Agent 检测端口" };
  }),
  portCheckStatus: protectedProcedure.input(z.object({ checkId: z.string().uuid() })).query(async ({ input, ctx }) => {
    const check = getLandingPortCheck(input.checkId);
    if (!check) return { complete: true, available: false, message: "端口检测已过期，请重新检测" };
    await requireEligibleHost(ctx.user, check.hostId);
    return { complete: !!check.completedAt, available: check.completedAt ? !!check.available : null, message: check.message || "Agent 正在检测端口" };
  }),
  create: protectedProcedure.input(z.object({
    hostId: z.number().int().positive().optional(), name: z.string().trim().min(1).max(80), protocol: z.enum(["ss", "ss2022"]),
    method: z.enum(METHODS), password: z.string().trim().min(8).max(256), port: z.number().int().min(1).max(65535),
    endpoint: z.string().trim().min(1).max(255), latencyTargetHost: z.string().trim().min(1).max(255).default(DEFAULT_LANDING_LATENCY_TARGET), latencyTargetPort: z.number().int().min(1).max(65535).default(443),
  })).mutation(async ({ input, ctx }) => {
    assertLandingSSCredentials(input.protocol, input.method, input.password, !!input.hostId);
    const host = input.hostId ? await requireEligibleHost(ctx.user, input.hostId) : null;
    if (host && (await db.getLandingHostByHostId(input.hostId!))?.isEnabled === false) throw new Error("该主机的落地 SS 总开关已关闭，请先开启");
    if (host) await assertPortNotSystemReserved(input.hostId!, input.port);
    const reservation = host ? await reserveSpecificHostPort({ hostId: input.hostId!, port: input.port, protocol: "both", isUsed: (port) => db.isPortUsedOnHost(input.hostId!, port, undefined, "both") }) : null;
    if (host && !reservation) throw new Error("端口已被转发、落地或待清理服务占用");
    try {
    const latencyTarget = parseLandingLatencyTarget(input.latencyTargetHost, input.latencyTargetPort);
    const external = !host;
    const id = await db.createLandingService({ ...input, hostId: host ? input.hostId : -Math.floor(1 + Math.random() * 2_000_000_000), latencyTargetHost: latencyTarget.host, latencyTargetPort: latencyTarget.port, endpoint: input.endpoint || exitEndpoint(host), userId: Number(host?.userId || ctx.user.id), isEnabled: true, status: external ? "external" : "pending", statusMessage: external ? "外部 SS，未由本面板托管" : "等待 Agent 部署" });
    if (host) pushAgentRefresh(input.hostId!, "landing-service-create", { urgent: true });
    return { id, status: external ? "external" : "pending", external };
    } finally { reservation?.release(); }
  }),
  deployGroup: protectedProcedure.input(z.object({
    groupId: z.number().int().positive(), name: z.string().trim().min(1).max(80),
    protocol: z.enum(["ss", "ss2022"]), method: z.enum(METHODS), password: z.string().trim().min(8).max(256),
    port: z.number().int().min(1).max(65535),
    latencyTargetHost: z.string().trim().min(1).max(255).default(DEFAULT_LANDING_LATENCY_TARGET),
    latencyTargetPort: z.number().int().min(1).max(65535).default(443),
  })).mutation(async ({ input, ctx }) => {
    const group = await getLandingGroup(input.groupId);
    if (!group || (!isAdmin(ctx.user) && group.userId !== Number(ctx.user.id))) throw new Error("无权使用该落地组");
    assertLandingSSCredentials(input.protocol, input.method, input.password, true);
    const results: Array<{ hostId: number; status: "created" | "existing" | "failed"; serviceId?: number; message?: string }> = [];
    for (const hostId of group.hostIds) {
      try {
        const host = await requireEligibleHost(ctx.user, hostId);
        if (Number(host.userId) !== group.userId) throw new Error("组内主机所属用户不一致");
        const existing = (await db.getLandingServicesForHost(hostId, true, true) as any[]).find(service => Number(service.landingGroupId) === group.id);
        if (existing) {
          if (existing.protocol !== input.protocol || existing.method !== input.method || existing.password !== input.password || Number(existing.port) !== input.port) {
            throw new Error("该成员已有落地组 SS，但配置与本次批量部署不一致；不会覆盖");
          }
          results.push({ hostId, status: "existing", serviceId: Number(existing.id), message: `已有落地组 SS（${existing.status}）` });
          continue;
        }
        const endpoint = exitEndpoint(host);
        if (!endpoint) throw new Error("主机缺少公网 IP");
        // Reuse the single-host creation path for ownership, port reservations,
        // method validation and Agent dispatch. Failures never overwrite a service.
        const created = await landingRouter.createCaller(ctx).create({
          hostId, name: input.name, protocol: input.protocol, method: input.method,
          password: input.password, port: input.port, endpoint,
          latencyTargetHost: input.latencyTargetHost, latencyTargetPort: input.latencyTargetPort,
        });
        await db.updateLandingService(created.id, { landingGroupId: group.id });
        results.push({ hostId, status: "created", serviceId: created.id });
      } catch (error) {
        results.push({ hostId, status: "failed", message: error instanceof Error ? error.message : "部署失败" });
      }
    }
    return { results };
  }),
  update: protectedProcedure.input(z.object({
    id: z.number().int().positive(), hostId: z.number().int().positive().optional(), name: z.string().trim().min(1).max(80), protocol: z.enum(["ss", "ss2022"]), method: z.enum(METHODS), password: z.string().trim().min(8).max(256), port: z.number().int().min(1).max(65535), endpoint: z.string().trim().min(1).max(255), latencyTargetHost: z.string().trim().min(1).max(255), latencyTargetPort: z.number().int().min(1).max(65535),
  })).mutation(({ input, ctx }) => withLandingServiceLock(input.id, async () => {
    const service = await db.getLandingServiceById(input.id, true);
    if (!service) throw new Error("落地服务不存在");
    if (!isAdmin(ctx.user) && Number(service.userId) !== Number(ctx.user.id)) throw new Error("无权编辑该服务");
    if (service.status === "removing") throw new Error("落地服务正在删除，请等待清理完成");
    if (service.protocol === "hy2") throw new Error("不能通过 Shadowsocks 表单修改 Hysteria2 服务");
    await assertLandingServiceNotMigrating(service);
    const targetHostId = input.hostId ?? Number(service.hostId);
    const moving = targetHostId !== Number(service.hostId);
    const coreChanged = landingSSCoreChanged(service, input);
    const targetChanged = Number(service.port) !== input.port || service.endpoint !== input.endpoint;
    if (service.landingGroupId && (moving || coreChanged || targetChanged)) {
      throw new Error("落地组 SS 的主机、地址、端口及认证配置不能单独修改成员；请先解绑主备");
    }
    assertLandingSSCredentials(input.protocol, input.method, input.password, !service.isExternal || moving);
    const latencyTarget = parseLandingLatencyTarget(input.latencyTargetHost, input.latencyTargetPort);
    const { id, hostId: _requestedHost, ...fields } = input;
    const patch = { ...fields, latencyTargetHost: latencyTarget.host, latencyTargetPort: latencyTarget.port };
    if (moving) {
      if (service.isExternal || service.isFullChainManaged || !service.isEnabled) throw new Error("仅可迁移已启用、非全链路托管的独立落地 SS");
      const host = await requireEligibleHost(ctx.user, targetHostId);
      if (Number(host.userId) !== Number(service.userId)) throw new Error("不能将落地 SS 迁移到不同用户的主机");
      if ((await db.getLandingHostByHostId(targetHostId))?.isEnabled === false) throw new Error("目标主机的落地 SS 总开关已关闭");
    }
    const needsPortReservation = !service.isExternal && (moving || Number(service.port) !== input.port);
    if (needsPortReservation) await assertPortNotSystemReserved(targetHostId, input.port);
    const reservation = needsPortReservation ? await reserveSpecificHostPort({
      hostId: targetHostId, port: input.port, protocol: "both",
      isUsed: (port) => db.isPortUsedOnHost(targetHostId, port, undefined, "both"),
    }) : null;
    if (needsPortReservation && !reservation) throw new Error("端口已被转发、落地或待清理服务占用");
    try {
      if (moving) {
        const serviceId = await db.createLandingService({ ...patch, hostId: targetHostId, userId: service.userId,
          migrationSourceId: id, isEnabled: true, status: "pending", statusMessage: "等待目标主机部署，旧服务仍保留" });
        pushAgentRefresh(targetHostId, "landing-service-migration", { urgent: true });
        return { success: true, action: "migration" as const, serviceId };
      }
      const rebuild = !service.isExternal && coreChanged;
      const rules = await withDatabaseTransaction(async () => {
        await db.updateLandingService(id, { ...patch, ...(rebuild ? {
          previousPort: Number(service.previousPort || service.port), recreatePending: !!service.isEnabled,
          status: service.isEnabled ? "pending" : "disabled",
          statusMessage: service.isEnabled ? "等待 Agent 重建服务" : "服务保持停用",
        } : {}) });
        // Even an unchanged save reconciles group children. This repairs older
        // stale deployments and lets a failed post-commit sync be retried.
        return targetChanged ? updateLandingRuleReferences(id, { id, endpoint: input.endpoint, port: input.port }) : getLandingRuleReferences(id);
      });
      await refreshLandingRuleAgents(rules);
      if (!service.isExternal && (rebuild || latencyTarget.host !== service.latencyTargetHost || latencyTarget.port !== Number(service.latencyTargetPort))) {
        pushAgentRefresh(Number(service.hostId), "landing-service-update", { urgent: true });
      }
      return { success: true, action: rebuild ? "rebuild" as const : "saved" as const };
    } finally { reservation?.release(); }
  })),
  cancelMigration: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(({ input, ctx }) => withLandingServiceLock(input.id, async () => {
    const source = await db.getLandingServiceById(input.id);
    if (!source || (!isAdmin(ctx.user) && Number(source.userId) !== Number(ctx.user.id))) throw new Error("无权管理该落地 SS");
    const target = await db.getLandingMigrationTarget(input.id);
    if (!target) throw new Error("没有可取消的迁移");
    await db.updateLandingService(target.id, { isEnabled: false, status: "removing", statusMessage: "已取消迁移，等待清理目标服务" });
    pushAgentRefresh(Number(target.hostId), "landing-service-migration-cancel", { urgent: true });
    return { success: true };
  })),
  toggle: protectedProcedure.input(z.object({ id: z.number().int().positive(), isEnabled: z.boolean() })).mutation(({ input, ctx }) => withLandingServiceLock(input.id, async () => {
    const service = await db.getLandingServiceById(input.id, true) as any;
    if (!service) throw new Error("落地服务不存在");
    if (!isAdmin(ctx.user) && Number(service.userId) !== Number(ctx.user.id)) throw new Error("无权操作此服务");
    if (service.status === "removing") throw new Error("落地服务正在删除，请等待清理完成");
    await assertLandingServiceNotMigrating(service);
    await db.updateLandingService(input.id, {
      isEnabled: input.isEnabled,
      status: service.isExternal ? (input.isEnabled ? "external" : "disabled") : input.isEnabled ? "pending" : "stopping",
      statusMessage: service.isExternal ? "外部 SS，未由本面板托管" : input.isEnabled ? "等待 Agent 启动服务" : "等待 Agent 停止服务",
    });
    if (!service.isExternal) pushAgentRefresh(Number(service.hostId), input.isEnabled ? "landing-service-enable" : "landing-service-disable", { urgent: true });
    return { success: true };
  })),
  random: protectedProcedure.input(z.object({ method: z.enum(METHODS) }).optional()).query(({ input }) => ({
    password: generateLandingSSPassword(input?.method), port: Math.floor(20000 + Math.random() * 30000),
  })),
  removeImpact: protectedProcedure.input(z.object({ id: z.number().int().positive() })).query(async ({input,ctx}) => {
    const service = await db.getLandingServiceById(input.id, true) as any;
    if (!service || (!isAdmin(ctx.user) && Number(service.userId)!==Number(ctx.user.id))) throw new Error('无权删除该服务');
    const plan = await landingCleanupPlan(input.id);
    return {rules:plan.rules.filter(rule=>!rule.pendingDelete).map(rule=>({id:Number(rule.id),name:String(rule.name),hostId:Number(rule.hostId),port:Number(rule.sourcePort)})),preservedGroups:plan.landingSwitches.map(change=>change.groupId)};
  }),
  remove: protectedProcedure.input(z.object({ id: z.number().int().positive(), expectedRuleIds: z.array(z.number().int().positive()).optional() })).mutation(({ input, ctx }) => withLandingServiceLock(input.id, async () => {
    const service = await db.getLandingServiceById(input.id, true) as any;
    if (!service) return { success: true };
    if (!isAdmin(ctx.user) && Number(service.userId) !== Number(ctx.user.id)) throw new Error("无权删除该服务");
    await assertLandingServiceNotMigrating(service);
    await withDatabaseTransaction(async () => {
      const plan = await landingCleanupPlan(input.id);
      if (input.expectedRuleIds && JSON.stringify([...new Set(input.expectedRuleIds)].sort((a,b)=>a-b))!==JSON.stringify(plan.rules.filter(rule=>!rule.pendingDelete).map(rule=>Number(rule.id)).sort((a,b)=>a-b))) throw new Error('引用关系已变更，请重新确认删除范围');
      await applyDependencyCleanup(plan, 'landing-service-remove');
      if (service.isExternal) await db.deleteLandingService(input.id);
      else await db.updateLandingService(input.id, { isEnabled: false, status: "removing", statusMessage: "等待 Agent 清理" });
    });
    if (!service.isExternal) pushAgentRefresh(Number(service.hostId), "landing-service-remove", { urgent: true });
    return { success: true, removing: !service.isExternal };
  })),
  forceRemove: protectedProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ input, ctx }) => {
    const service = await db.getLandingServiceById(input.id, true) as any;
    if (!service) return { success: true };
    if (!isAdmin(ctx.user) && Number(service.userId) !== Number(ctx.user.id)) throw new Error("无权删除该服务");
    if (service.isExternal || service.status !== "removing") throw new Error("仅可强制移除等待清理的托管落地 SS");
    const host = await db.getHostById(Number(service.hostId)) as any;
    if (host?.isOnline) throw new Error("主机仍在线，请等待 Agent 完成清理");
    // The host is offline (or no longer exists), so it cannot acknowledge the
    // remove action.  Removing the desired-state row prevents a permanently
    // disabled UI; if this machine later returns, its old local SS unit must
    // be cleaned manually because the panel no longer manages it.
    await withDatabaseTransaction(async () => {
      await applyDependencyCleanup(await landingCleanupPlan(input.id), 'landing-service-force-remove');
      await db.deleteLandingService(input.id);
    });
    return { success: true, forced: true };
  }),
});
