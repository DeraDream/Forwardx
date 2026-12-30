import * as db from "./db";
import { pushAgentRefresh } from "./agentEvents";
import { withDatabaseTransaction } from "./dbRuntime";
import { withKeyedTaskLock } from "./keyedTaskLock";
import { pushTunnelEndpointRefresh } from "./routers/helpers";

export const withLandingServiceLock = <T>(id: number, task: () => Promise<T>) =>
  withKeyedTaskLock(`landing-service-edit:${id}`, task);

export async function assertLandingServiceNotMigrating(service: { id: number; migrationSourceId?: number | null }) {
  if (service.migrationSourceId || await db.getLandingMigrationTarget(service.id)) {
    throw new Error("该落地 SS 正在迁移，请等待完成或先取消迁移");
  }
}

export async function getLandingRuleReferences(sourceId: number) {
  return (await db.getForwardRules()).filter((rule: { targetLandingServiceId?: number | null; pendingDelete?: boolean }) => Number(rule.targetLandingServiceId) === sourceId && !rule.pendingDelete);
}

export async function updateLandingRuleReferences(sourceId: number, target: { id: number; endpoint: string; port: number }) {
  const rules = await getLandingRuleReferences(sourceId);
  for (const rule of rules) {
    await db.updateForwardRule(Number(rule.id), {
      targetLandingServiceId: target.id, targetRuleId: null, targetIp: target.endpoint, targetPort: target.port, isRunning: false,
    });
  }
  return rules;
}

export async function refreshLandingRuleAgents(rules: Awaited<ReturnType<typeof updateLandingRuleReferences>>) {
  // Group templates are not deployed themselves. Their managed children must be
  // regenerated from the updated target before notifying the actual Agents.
  // This runs after the landing update transaction: group sync acquires its own
  // lock and dispatches only after its transaction commits.
  const groups = new Set<number>();
  for (const rule of rules) {
    const groupId = Number(rule.forwardGroupId || 0);
    if (groupId > 0) {
      groups.add(groupId);
    } else if (rule.tunnelId) {
      const tunnel = await db.getTunnelById(Number(rule.tunnelId));
      if (tunnel) await pushTunnelEndpointRefresh(tunnel, "landing-service-updated");
    } else {
      pushAgentRefresh(Number(rule.hostId), "landing-service-updated");
    }
  }
  for (const groupId of groups) await db.syncForwardGroupRules(groupId, { preserveRuntime: true });
}

export async function applyLandingMigrationStatus(sourceId: number, targetId: number, hostId: number, running: boolean, message?: string) {
  return withLandingServiceLock(sourceId, async () => {
    const transition = await withDatabaseTransaction(async () => {
      const target = await db.getLandingServiceById(targetId);
      if (!target || Number(target.migrationSourceId) !== sourceId || Number(target.hostId) !== hostId || target.status === "removing") return null;
      if (!running) {
        await db.updateLandingService(targetId, { status: "error", statusMessage: message || "目标主机部署失败，旧服务仍保留" });
        return null;
      }
      const source = await db.getLandingServiceById(sourceId);
      if (!source || !source.isEnabled || source.status === "removing" || source.userId !== target.userId) {
        await db.updateLandingService(targetId, { isEnabled: false, status: "removing", statusMessage: "原服务不可用，正在清理迁移目标" });
        return { cleanupHostId: hostId, rules: [] };
      }
      const rules = await updateLandingRuleReferences(sourceId, { id: targetId, endpoint: String(target.endpoint || ""), port: Number(target.port) });
      await db.updateLandingService(targetId, { migrationSourceId: null, status: "running", statusMessage: "迁移完成：目标主机已启动" });
      await db.updateLandingService(sourceId, { isEnabled: false, status: "removing", statusMessage: "迁移完成：等待旧主机清理" });
      return { cleanupHostId: Number(source.hostId), rules };
    });
    if (transition) {
      try {
        await refreshLandingRuleAgents(transition.rules);
      } finally {
        pushAgentRefresh(transition.cleanupHostId, "landing-service-migration-cleanup", { urgent: true });
      }
    }
  });
}
