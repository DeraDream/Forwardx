import { z } from "zod";
import {
  getAllSettings,
  getSetting,
  setSetting,
} from "./repositories/settingsRepository";
import {
  getUserById,
  getTelegramAdminRecipients,
} from "./repositories/userRepository";
import { getHostById, getHostOptions } from "./repositories/hostRepository";
import { getFullChainIngressNodes } from "./repositories/fullChainRepository";
import { getForwardRules } from "./repositories/forwardRuleRepository";
import { getTunnelsByIds } from "./repositories/tunnelRepository";
import { getForwardGroups } from "./repositories/forwardGroupRepository";
import { visibleHostQueryScope } from "./routers/hosts";
import { isAgentVersionAtLeast } from "./agentRouteUtils";
import { realtimeEdges, endpointSample } from "./endpointRealtime";
import {
  advanceEndpointIncident,
  type EndpointIncident,
  type EndpointTransition,
} from "./endpointIncident";
import { sendTelegramMessage } from "./telegramBot";
import { isTelegramBotReadyFromSettings } from "./telegramReady";
import { resolveForwardChainRange } from "../shared/forwardChainRange";
import { isIP } from "node:net";
import { isRestrictedOutboundIp } from "./ssrf";

type User = NonNullable<Awaited<ReturnType<typeof getUserById>>>;
type Entry = { id: number; name: string; ip: string };
type Plan = { sourceId: number; user: User; entries: Entry[] };
const stateKey = "userEndpointIncidents";
const stateSchema = z.record(
  z.object({
    lastAt: z.number(),
    since: z.number(),
    failures: z.number(),
    blocked: z.boolean(),
  }),
);
let states: Record<string, EndpointIncident> = {};

/** Infer actual rule ingress, including multi-entry groups and chain ranges. */
export function endpointIngressIds(
  rules: any[],
  tunnels: any[],
  groups: any[],
) {
  const ids = new Set<number>();
  const groupById = new Map(groups.map((g) => [Number(g.id), g]));
  const tunnelById = new Map(tunnels.map((t) => [Number(t.id), t]));
  const members = (group: any) =>
    group?.isEnabled === false || group?.isEnabled === 0
      ? []
      : (group?.members || []).filter(
          (m: any) => m.isEnabled !== false && m.isEnabled !== 0,
        );
  const addGroup = (id: number) => {
    const group = groupById.get(id);
    const rows = members(group);
    for (const member of rows) ids.add(Number(member.hostId));
    return rows.length > 0;
  };
  for (const rule of rules) {
    if (rule.pendingDelete || rule.isEnabled === false || rule.isEnabled === 0)
      continue;
    const group = groupById.get(Number(rule.forwardGroupId));
    if (group && (group.isEnabled === false || group.isEnabled === 0)) continue;
    if (group?.groupMode === "chain") {
      if (group.isEnabled === false) continue;
      const path = resolveForwardChainRange<any>(group, rule);
      if (path.error) continue;
      if (path.entryGroupId) addGroup(path.entryGroupId);
      else ids.add(Number(path.members[0]?.hostId));
      continue;
    }
    if (group?.groupMode === "entry") {
      addGroup(group.id);
      continue;
    }
    const tunnel = tunnelById.get(Number(rule.tunnelId));
    if (tunnel) {
      if (tunnel.isEnabled === false || tunnel.isEnabled === 0) continue;
      if (Number(tunnel.entryGroupId)) addGroup(Number(tunnel.entryGroupId));
      else ids.add(Number(tunnel.entryHostId));
    } else ids.add(Number(rule.hostId));
  }
  return [...ids].filter((id) => Number.isInteger(id) && id > 0);
}
export async function buildEndpointPlans(
  settings: Record<string, string | null>,
) {
  const plans: Plan[] = [];
  for (const [key, value] of Object.entries(settings)) {
    const match = /^userEndpointHost:(\d+)$/.exec(key);
    const sourceId = Number(value);
    if (!match || !sourceId) continue;
    const user = await getUserById(Number(match[1]));
    if (
      !user ||
      user.accountEnabled === false ||
      (user.role !== "admin" && settings.lookingGlassUserEnabled === "false")
    )
      continue;
    const source = await getHostById(sourceId);
    if (
      !source?.agentVersion ||
      source.agentVersion.includes("iptables-only") ||
      !isAgentVersionAtLeast(source.agentVersion, "2.2.258") ||
      (user.role !== "admin" && source.userId !== user.id)
    )
      continue;
    const ownerId = user.role === "admin" ? undefined : user.id;
    const rules = [
      ...(await getForwardRules(ownerId)),
      ...(await getFullChainIngressNodes(ownerId)),
    ] as any[];
    const tunnelIds = [
      ...new Set(rules.map((r) => Number(r.tunnelId)).filter((id) => id > 0)),
    ];
    const tunnels = tunnelIds.length ? await getTunnelsByIds(tunnelIds) : [];
    const groups = (await getForwardGroups(undefined, {
      includeRuntime: false,
    })) as any[];
    const ids = new Set(endpointIngressIds(rules, tunnels as any[], groups));
    const scope = await visibleHostQueryScope(user);
    const hosts = (await getHostOptions(
      scope.ownerUserId,
      scope.allowedHostIds,
      scope.sortUserId,
    )) as any[];
    const entries = hosts
      .filter((h) => ids.has(h.id) && h.id !== sourceId)
      .map((h) => ({
        id: h.id,
        name: String(h.name),
        ip: String(h.entryIp || h.ipv4 || h.ip || h.ipv6 || "").trim(),
      }))
      .filter((e) => isIP(e.ip) && !isRestrictedOutboundIp(e.ip));
    if (entries.length) plans.push({ sourceId, user, entries });
  }
  return plans;
}
const escape = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
async function notify(
  settings: Record<string, string | null>,
  event: {
    type: EndpointTransition;
    source: string;
    target: string;
    ip: string;
    since: number;
    ms: number | null;
    users: User[];
  },
) {
  if (
    settings.telegramTopologyBlockNotify !== "true" ||
    !isTelegramBotReadyFromSettings(settings)
  )
    return;
  const recipients = new Set<string>(
    (
      (await getTelegramAdminRecipients()) as { telegramId: string | null }[]
    ).flatMap((u) => (u.telegramId ? [u.telegramId] : [])),
  );
  for (const user of event.users)
    if (user.telegramId) recipients.add(user.telegramId);
  const text = [
    `<b>${event.type === "blocked" ? "🔴 用户端 ICMP · 持续无响应" : "🟢 用户端 ICMP · 已恢复"}</b>`,
    `${escape(event.source)} → ${escape(event.target)}`,
    `目标：<code>${escape(event.ip)}</code>`,
    `持续：${Math.max(0, Math.floor((Date.now() - event.since) / 1000))} 秒`,
    event.ms === null ? "" : `RTT：${event.ms} ms`,
    "仅表示 ICMP 可达性，不等同业务中断。",
  ]
    .filter(Boolean)
    .join("\n");
  for (const recipient of recipients)
    try {
      await sendTelegramMessage(recipient, text);
    } catch (error) {
      console.warn("[EndpointMonitor] Telegram notification failed", error);
    }
}

let started = false;
export function startEndpointMonitoring() {
  if (started) return;
  started = true;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const settings = await getAllSettings();
      const plans = await buildEndpointPlans(settings);
      const active = new Map<
        string,
        { sourceId: number; entry: Entry; users: User[] }
      >();
      for (const plan of plans) {
        const source = await getHostById(plan.sourceId);
        // No stale/offline Agent sample can create a failure or recovery.
        if (!source?.isOnline) continue;
        for (const entry of plan.entries) {
          const key = `${plan.sourceId}:${entry.ip}`;
          const edge = active.get(key);
          if (edge) edge.users.push(plan.user);
          else
            active.set(key, {
              sourceId: plan.sourceId,
              entry,
              users: [plan.user],
            });
        }
      }
      const batches = new Map<number, Entry[]>();
      for (const edge of active.values()) {
        const batch = batches.get(edge.sourceId) || [];
        batch.push(edge.entry);
        batches.set(edge.sourceId, batch);
      }
      for (const [source, entries] of batches)
        realtimeEdges(source, entries, "", Date.now(), undefined, 5000);
      // Keep confirmed incidents while their source is offline; remove only
      // when the observation is disabled, revoked or the rule/target changes.
      const configured = new Set(
        plans.flatMap((p) => p.entries.map((e) => `${p.sourceId}:${e.ip}`)),
      );
      let changed = false;
      for (const key of Object.keys(states))
        if (!configured.has(key)) {
          delete states[key];
          changed = true;
        }
      const events: Parameters<typeof notify>[1][] = [];
      for (const [key, edge] of active) {
        const sample = endpointSample(edge.sourceId, edge.entry.ip);
        if (!sample) continue;
        const { state, transition } = advanceEndpointIncident(
          states[key],
          sample,
          Date.now(),
        );
        if (state) states[key] = state;
        if (transition && state) {
          changed = true;
          const source = await getHostById(edge.sourceId);
          events.push({
            type: transition,
            source: source?.name || "用户端",
            target: edge.entry.name,
            ip: edge.entry.ip,
            since: state.since,
            ms: sample.ms,
            users: edge.users,
          });
        }
      }
      // Persist transitions before notification to avoid repeat alerts on restart.
      if (changed)
        await setSetting(
          stateKey,
          JSON.stringify(
            Object.fromEntries(
              Object.entries(states).filter(([, s]) => s.blocked),
            ),
          ),
        );
      for (const event of events) await notify(settings, event);
    } catch (error) {
      console.warn("[EndpointMonitor] Background cycle failed", error);
    } finally {
      busy = false;
    }
  };
  void (async () => {
    try {
      const parsed = stateSchema.safeParse(
        JSON.parse((await getSetting(stateKey)) || "{}"),
      );
      if (parsed.success) states = parsed.data;
    } catch (error) {
      console.warn("[EndpointMonitor] Incident restore failed", error);
    }
    await tick();
    const timer = setInterval(() => void tick(), 5000);
    timer.unref();
  })();
}
