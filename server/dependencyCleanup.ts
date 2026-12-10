import { isIP } from "node:net";
import { closeRetiredRuleIncidents } from './topologyIncidentLifecycle';
import * as db from "./db";
import {
  afterDatabaseCommit,
  withDatabaseTransaction,
  getDb,
} from "./dbRuntime";
import { landingServices } from "../drizzle/schema";
import {
  listLandingGroups,
  setLandingGroupActive,
} from "./repositories/landingGroupRepository";
import { pushAgentRefresh } from "./agentEvents";
import { trafficBillingUserLockKey, withKeyedTaskLock } from "./keyedTaskLock";
import { pushTunnelEndpointRefresh } from "./routers/helpers";

const flag = (value: unknown) => value === true || value === 1 || value === "1";
function address(value: unknown) {
  const text = String(value || "")
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/\.$/, "");
  // Compare saved literal endpoints only; never resolve DNS or infer a whole
  // subnet. A hostname and its current IP are not proof of ownership.
  return isIP(text)
    ? new URL(
        `http://${text.includes(":") ? "[" + text + "]" : text}`,
      ).hostname.replace(/^\[|\]$/g, "")
    : text;
}
export type CleanupSnapshot = {
  rules: any[];
  groups: any[];
  tunnels: any[];
  hosts: any[];
  services: any[];
  landingGroups?: any[];
};
export type CleanupPlan = {
  rules: any[];
  deletedGroups: any[];
  changedGroups: { group: any; members: any[] }[];
  tunnels: any[];
  landingSwitches: { groupId: number; serviceId: number; rules: any[] }[];
};

export function planDependencyCleanup(
  snapshot: CleanupSnapshot,
  input: { hostId?: number; serviceIds?: number[]; tunnelIds?: number[] },
): CleanupPlan {
  const rules = new Set<number>();
  const tunnels = new Set(input.tunnelIds || []);
  const deletedGroups = new Set<number>();
  const removedServices = new Set(input.serviceIds || []);
  const removedHost = input.hostId || 0;
  const landingSwitches: CleanupPlan["landingSwitches"] = [];
  const survivingLandingGroups = new Set<number>();
  for (const group of snapshot.landingGroups || []) {
    const removed = snapshot.services.filter(
      (s) =>
        removedServices.has(Number(s.id)) &&
        Number(s.landingGroupId) === Number(group.id),
    );
    if (!removed.length) continue;
    const reference = removed[0];
    const candidates = snapshot.services.filter(
      (s) =>
        !removedServices.has(Number(s.id)) &&
        Number(s.hostId) !== removedHost &&
        Number(s.landingGroupId) === Number(group.id) &&
        (group.hostIds || []).includes(Number(s.hostId)) &&
        flag(s.isEnabled) &&
        !["removing", "disabled", "error"].includes(s.status) &&
        ["port", "protocol", "method", "password"].every(
          (k) => s[k] === reference[k],
        ),
    );
    const candidate =
      candidates.find((s) => Number(s.id) === Number(group.activeServiceId)) ||
      candidates.sort(
        (a, b) =>
          (group.hostIds || []).indexOf(Number(a.hostId)) -
          (group.hostIds || []).indexOf(Number(b.hostId)),
      )[0];
    if (candidate) {
      survivingLandingGroups.add(Number(group.id));
      if (removedServices.has(Number(group.activeServiceId)))
        landingSwitches.push({
          groupId: Number(group.id),
          serviceId: Number(candidate.id),
          rules: snapshot.rules.filter(
            (r) => Number(r.targetLandingGroupId) === Number(group.id),
          ),
        });
    }
  }
  const hosts = new Map(snapshot.hosts.map((h) => [Number(h.id), h]));
  const endpoints: {
    owner: number;
    port: number;
    addresses: Set<string>;
    protocol: string;
    ruleId?: number;
  }[] = [];
  const endpointRules = new Set<number>();
  const addEndpoint = (
    owner: number,
    port: number,
    values: unknown[],
    protocol = "both",
    ruleId?: number,
  ) => {
    if (port > 0)
      endpoints.push({
        owner,
        port,
        addresses: new Set(values.map(address).filter(Boolean)),
        protocol,
        ruleId,
      });
  };
  const hostAddresses = (id: number) => {
    const h = hosts.get(id);
    return h ? [h.entryIp, h.ipv4, h.ipv6, h.ip] : [];
  };
  for (const service of snapshot.services)
    if (removedServices.has(Number(service.id))) {
      addEndpoint(
        Number(service.userId),
        Number(service.port),
        [service.endpoint, ...hostAddresses(Number(service.hostId))],
        service.protocol === "hy2" ? "udp" : "both",
      );
    }
  for (const rule of snapshot.rules)
    if (removedHost && Number(rule.hostId) === removedHost) {
      rules.add(Number(rule.id));
      endpointRules.add(Number(rule.id));
      addEndpoint(
        Number(rule.userId),
        Number(rule.sourcePort),
        hostAddresses(removedHost),
        String(rule.protocol || "tcp"),
        Number(rule.id),
      );
    }
  const removedMember = (m: any) =>
    (removedHost > 0 &&
      m.memberType === "host" &&
      Number(m.hostId) === removedHost) ||
    (m.memberType === "tunnel" && tunnels.has(Number(m.tunnelId)));
  let changed = true;
  while (changed) {
    changed = false;
    const add = (set: Set<number>, id: number) => {
      if (id > 0 && !set.has(id)) {
        set.add(id);
        changed = true;
      }
    };
    for (const group of snapshot.groups) {
      const retained = (group.members || []).filter(
        (m: any) => !removedMember(m),
      );
      const lost = retained.length !== (group.members || []).length;
      const minimum =
        group.groupMode === "chain"
          ? Number(group.entryGroupId) > 0 &&
            !deletedGroups.has(Number(group.entryGroupId))
            ? 1
            : 2
          : 1;
      if (
        (lost && retained.length < minimum) ||
        deletedGroups.has(Number(group.entryGroupId)) ||
        deletedGroups.has(Number(group.exitGroupId))
      )
        add(deletedGroups, Number(group.id));
    }
    for (const tunnel of snapshot.tunnels) {
      if (
        (removedHost &&
          (Number(tunnel.entryHostId) === removedHost ||
            Number(tunnel.exitHostId) === removedHost)) ||
        deletedGroups.has(Number(tunnel.entryGroupId)) ||
        deletedGroups.has(Number(tunnel.exitGroupId))
      )
        add(tunnels, Number(tunnel.id));
    }
    for (const rule of snapshot.rules) {
      if (rules.has(Number(rule.id))) continue;
      const groupSurvives = survivingLandingGroups.has(
        Number(rule.targetLandingGroupId),
      );
      const typed =
        (!groupSurvives &&
          (removedServices.has(Number(rule.targetLandingServiceId)) ||
            snapshot.services.some(
              (s) =>
                removedServices.has(Number(s.id)) &&
                Number(s.landingGroupId) > 0 &&
                Number(s.landingGroupId) === Number(rule.targetLandingGroupId),
            ))) ||
        rules.has(Number(rule.targetRuleId)) ||
        rules.has(Number(rule.forwardGroupRuleId));
      const container =
        deletedGroups.has(Number(rule.forwardGroupId)) ||
        tunnels.has(Number(rule.tunnelId));
      // Manual address references are only inferred within the same owner and
      // at an exact saved port. Explicit references always take precedence.
      const raw =
        !Number(rule.targetRuleId) &&
        !Number(rule.targetLandingServiceId) &&
        !Number(rule.targetLandingGroupId) &&
        endpoints.some(
          (e) =>
            e.owner === Number(rule.userId) &&
            e.port === Number(rule.targetPort) &&
            e.addresses.has(address(rule.targetIp)) &&
            (e.protocol === "both" ||
              rule.protocol === "both" ||
              e.protocol === String(rule.protocol || "tcp")),
        );
      if (
        raw &&
        !typed &&
        !container &&
        snapshot.services.some(
          (service) =>
            !removedServices.has(Number(service.id)) &&
            Number(service.hostId) !== removedHost &&
            Number(service.userId) === Number(rule.userId) &&
            Number(service.port) === Number(rule.targetPort) &&
            [service.endpoint, ...hostAddresses(Number(service.hostId))]
              .map(address)
              .includes(address(rule.targetIp)) &&
            (service.protocol !== "hy2" ||
              rule.protocol === "udp" ||
              rule.protocol === "both"),
        )
      )
        throw new Error(
          `规则“${rule.name || rule.id}”的手填目标与其他落地服务重合，请先改成明确的服务引用再删除`,
        );
      if (typed || container || raw) add(rules, Number(rule.id));
    }
    for (const rule of snapshot.rules)
      if (rules.has(Number(rule.id)) && !endpointRules.has(Number(rule.id))) {
        endpointRules.add(Number(rule.id));
        addEndpoint(
          Number(rule.userId),
          Number(rule.sourcePort),
          hostAddresses(Number(rule.hostId)),
          String(rule.protocol || "tcp"),
          Number(rule.id),
        );
        changed = true;
      }
  }
  return {
    rules: snapshot.rules.filter((r) => rules.has(Number(r.id))),
    deletedGroups: snapshot.groups.filter((g) =>
      deletedGroups.has(Number(g.id)),
    ),
    changedGroups: snapshot.groups
      .filter(
        (g) =>
          !deletedGroups.has(Number(g.id)) &&
          (g.members || []).some(removedMember),
      )
      .map((group) => ({
        group,
        members: group.members.filter((m: any) => !removedMember(m)),
      })),
    tunnels: snapshot.tunnels.filter((t) => tunnels.has(Number(t.id))),
    landingSwitches,
  };
}

export async function readCleanupSnapshot(): Promise<CleanupSnapshot> {
  const [visibleRules, agentRules, groups, tunnels, hosts] = await Promise.all([
    db.getForwardRules(),
    db.getForwardRulesForAgent(),
    db.getForwardGroups(undefined, { includeRuntime: true }),
    db.getTunnels(),
    db.getHosts(),
  ]);
  const rules = [
    ...new Map(
      [...visibleRules, ...agentRules].map((r: any) => [Number(r.id), r]),
    ).values(),
  ];
  const database = await getDb();
  const services = database
    ? await database.select().from(landingServices)
    : [];
  return {
    rules,
    groups,
    tunnels,
    hosts,
    services,
    landingGroups: await listLandingGroups(),
  };
}
export async function hostCleanupPlan(hostId: number) {
  const services = (await db.getLandingServicesForHost(
    hostId,
    true,
    true,
  )) as any[];
  const snapshot = await readCleanupSnapshot();
  // Repository lookup includes indirect hop and extra-exit membership.
  const tunnels = (await db.getTunnelsByHost(hostId)) as any[];
  return planDependencyCleanup(snapshot, {
    hostId,
    serviceIds: services.map((s) => Number(s.id)),
    tunnelIds: tunnels.map((t) => Number(t.id)),
  });
}

/** Must run before deleting resources: preserve remote tombstones first. */
export async function applyDependencyCleanup(
  plan: CleanupPlan,
  reason: string,
) {
  return withDatabaseTransaction(async () => {
    for (const change of plan.landingSwitches)
      await setLandingGroupActive(change.groupId, change.serviceId);
    const tunnelHosts = new Set<number>();
    for (const tunnel of plan.tunnels) {
      for (const row of [
        ...(await db.getTunnelHops(Number(tunnel.id))),
        ...(await db.getTunnelExitNodes(Number(tunnel.id))),
      ] as any[])
        if (Number(row.hostId) > 0) tunnelHosts.add(Number(row.hostId));
      tunnelHosts.add(Number(tunnel.entryHostId));
      tunnelHosts.add(Number(tunnel.exitHostId));
      const entry =
        Number(tunnel.entryGroupId) > 0
          ? ((await db.getForwardGroupById(Number(tunnel.entryGroupId))) as any)
          : null;
      for (const member of entry?.members || [])
        if (member.memberType === "host")
          tunnelHosts.add(Number(member.hostId));
    }
    const billing: {
      rule: any;
      resource: { resourceType: any; resourceId: number };
    }[] = [];
    for (const rule of plan.rules)
      if (!flag(rule.pendingDelete)) {
        const resource =
          (await db.findTrafficBillingResourceForRule(rule)) ||
          db.trafficBillingResourceCandidatesForRule(rule)[0];
        if (resource) billing.push({ rule, resource });
        await db.markForwardRulePendingDelete(Number(rule.id), {
          fenceStaleRemoval: true,
        });
      }
    await closeRetiredRuleIncidents(plan.rules.map(rule=>Number(rule.id)));
    // External references are now pending, so group guards no longer abort
    // halfway through a destructive operation.
    for (const group of plan.deletedGroups)
      await db.deleteForwardGroup(Number(group.id), {
        pendingRulesSettledByCaller: true,
      });
    for (const { group, members } of plan.changedGroups)
      await db.replaceForwardGroupMembers(
        Number(group.id),
        members.map((m: any) => ({
          memberType: m.memberType,
          hostId: m.hostId,
          tunnelId: m.tunnelId,
          connectHost: m.connectHost,
          priority: m.priority,
          isEnabled: m.isEnabled,
        })),
        { deferRefresh: true, skipSync: true },
      );
    for (const tunnel of plan.tunnels) await db.deleteTunnel(Number(tunnel.id));
    // Templates never run on an Agent. Their live children keep separate,
    // fenced tombstones; do not wait for an impossible template ACK.
    for (const rule of plan.rules)
      if (flag(rule.isForwardGroupTemplate))
        await db.finalizeForwardRuleDelete(Number(rule.id));
    const hostIds = new Set<number>(tunnelHosts);
    for (const change of plan.landingSwitches)
      for (const rule of change.rules)
        if (!flag(rule.isForwardGroupTemplate))
          hostIds.add(Number(rule.hostId));
    for (const rule of plan.rules)
      if (!flag(rule.isForwardGroupTemplate)) hostIds.add(Number(rule.hostId));
    for (const group of [
      ...plan.deletedGroups,
      ...plan.changedGroups.map((g) => g.group),
    ])
      for (const m of group.members || [])
        if (m.memberType === "host") hostIds.add(Number(m.hostId));
    await afterDatabaseCommit(async () => {
      // Match the lock order used by traffic reporting: never wait for a user
      // billing lock while holding the dependency transaction's DB lock.
      for (const { rule, resource } of billing) {
        const billed = await withKeyedTaskLock(
          trafficBillingUserLockKey(rule.userId),
          () =>
            db.settleTrafficBillingRuleOnDelete({
              userId: Number(rule.userId),
              ruleId: Number(rule.id),
              resourceType: resource.resourceType,
              resourceId: Number(resource.resourceId),
            }),
        );
        if (billed && Number(billed.balanceAfterCents) < 0)
          await db.setUserForwardAccess(
            Number(rule.userId),
            false,
            "traffic_billing_balance",
          );
      }
      // Sync acquires its own group lock before opening a transaction; never
      // call it while the dependency transaction still owns the DB lock.
      for (const { group } of plan.changedGroups) {
        if (group.groupMode === "entry" || group.groupMode === "exit") {
          await db.runForwardGroupFailover(Number(group.id), {
            forceSync: true,
            manual: true,
          });
          await db.refreshForwardGroupReferences(Number(group.id), {
            reason,
            previousHostIds: (group.members || [])
              .filter((m: any) => m.memberType === "host")
              .map((m: any) => Number(m.hostId)),
          });
        } else await db.syncForwardGroupRules(Number(group.id));
      }
      for (const tunnel of plan.tunnels)
        await pushTunnelEndpointRefresh(tunnel, reason, { urgent: true });
      for (const rule of plan.rules) {
        if (
          Number(rule.tunnelId) > 0 &&
          !plan.tunnels.some((t) => t.id === rule.tunnelId)
        ) {
          const tunnel = await db.getTunnelById(Number(rule.tunnelId));
          if (tunnel)
            await pushTunnelEndpointRefresh(tunnel, reason, { urgent: true });
        }
      }
      for (const hostId of hostIds)
        if (hostId > 0) pushAgentRefresh(hostId, reason, { urgent: true });
    });
    return plan;
  });
}
export async function landingCleanupPlan(serviceId: number) {
  return planDependencyCleanup(await readCleanupSnapshot(), {
    serviceIds: [serviceId],
  });
}
