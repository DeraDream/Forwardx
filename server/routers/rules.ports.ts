import { protectedProcedure, router } from "../_core/trpc";
import { z } from "zod";
import * as db from "../db";
import {
  requireHostUseAccess,
  requireRuleAccess,
  requireTrafficBillingAccessIfConfigured,
  requireTunnelUseOrTrafficBillingAccess,
} from "./helpers";
import { combineHostPortPolicyWithRange, combinePortPolicies, isPortAllowedByPolicy, portPolicyErrorMessage, portPolicyFrom } from "../portPolicy";
import { assertExternalForwardPortAvailable } from "../externalForwardPorts";
import { chainRangeForEdit, chainRangeInput, requireChainRangeEntryAccess } from "./chainRuleRange";

const randomPortInputSchema = z.object({
  hostId: z.number().optional(),
  tunnelId: z.number().nullable().optional(),
  forwardGroupId: z.number().optional(),
  ...chainRangeInput,
  excludeRuleId: z.number().optional(),
  protocol: z.enum(["tcp", "udp", "both"]).optional().default("both"),
});

async function requireForwardGroupPortAccess(ctx: { user: { id: number; role: string } }, forwardGroupId: number) {
  if (ctx.user.role === "admin") return;
  const isTrafficBillingResource = await requireTrafficBillingAccessIfConfigured(
    ctx,
    "forward_group",
    forwardGroupId,
  );
  if (isTrafficBillingResource) return;
  const hasPermission = await db.checkUserForwardGroupPermission(ctx.user.id, forwardGroupId);
  if (!hasPermission) throw new Error("无权使用该转发组");
}

export const portsRulesRouter = router({
  checkPort: protectedProcedure
    .input(z.object({
      hostId: z.number().int().positive().optional(),
      forwardGroupId: z.number().int().positive().optional(),
      ...chainRangeInput,
      tunnelId: z.number().nullable().optional(),
      sourcePort: z.number().int().min(1).max(65535),
      excludeRuleId: z.number().optional(),
      protocol: z.enum(["tcp", "udp", "both"]).optional().default("both"),
    }).refine(
      (input) => !!input.hostId !== !!input.forwardGroupId,
      { message: "请选择一个主机、隧道或转发组" },
    ))
    .query(async ({ input, ctx }) => {
      const original = input.excludeRuleId ? await requireRuleAccess(ctx, input.excludeRuleId) : null;
      if (input.forwardGroupId) {
        const range = chainRangeForEdit(input, original ?? {}, input.forwardGroupId);
        if (ctx.user.role !== "admin") {
          await requireForwardGroupPortAccess(ctx, input.forwardGroupId);
          const planRange = await db.getUserForwardGroupPlanPortRange(ctx.user.id, input.forwardGroupId);
          if (planRange && !db.isPortAllowedByUserPlanRange(input.sourcePort, planRange)) {
            const ranges = planRange.ranges.map((range) => `${range.start}-${range.end}`).join(",");
            return { used: true, reason: `套餐端口必须在 ${ranges} 范围内` };
          }
        }
        try {
          await requireChainRangeEntryAccess(ctx, input.forwardGroupId, range);
          await db.validateForwardGroupRuleConfig(input.forwardGroupId, { ...input, ...range, excludeTemplateRuleId: input.excludeRuleId });
          for (const hostId of await db.getForwardGroupRuleEntryHostIds(input.forwardGroupId, range)) {
            await assertExternalForwardPortAvailable(hostId, input.sourcePort, input.protocol);
          }
          return { used: false };
        } catch (error) {
          const reason = error instanceof Error ? error.message : "";
          const specificError = /必须在.*(?:范围|区间)|must be.*range|重新选择|不能在出站|关联入口组|没有使用该主机/i.test(reason);
          return { used: true, ...(specificError ? { reason } : {}) };
        }
      }

      const hostId = Number(input.hostId);
      let policy = portPolicyFrom(null);
      if (input.tunnelId) {
        const { tunnel } = await requireTunnelUseOrTrafficBillingAccess(ctx, input.tunnelId);
        if (tunnel.entryHostId !== hostId) throw new Error("隧道入口主机与规则主机不一致");
        const host = await db.getHostById(hostId);
        policy = combineHostPortPolicyWithRange(
          host as any,
          (tunnel as any).portRangeStart,
          (tunnel as any).portRangeEnd,
        );
      } else {
        const { host } = await requireHostUseAccess(ctx, hostId);
        policy = portPolicyFrom(host as any);
      }
      if (!isPortAllowedByPolicy(input.sourcePort, policy)) {
        return { used: true, reason: portPolicyErrorMessage(policy) };
      }
      if (ctx.user.role !== "admin") {
        const planRange = await db.getUserPlanPortRange(ctx.user.id, hostId, input.tunnelId ?? undefined);
        if (planRange) {
          policy = combinePortPolicies(policy, portPolicyFrom({
            portRanges: planRange.ranges,
          }));
        }
        if (planRange && !isPortAllowedByPolicy(input.sourcePort, policy)) {
          return { used: true, reason: portPolicyErrorMessage(policy, "套餐端口") };
        }
      }
      const excludeRuleIds = input.excludeRuleId
        ? [
            input.excludeRuleId,
            ...((await db.getForwardGroupChildRulesForTemplate(input.excludeRuleId)) as any[]).map((rule: any) => Number(rule.id)),
          ]
        : [];
      const used = await db.isPortUsedOnHost(hostId, input.sourcePort, excludeRuleIds, input.protocol, undefined, false);
      if (used) return { used: true };
      try {
        await assertExternalForwardPortAvailable(hostId, input.sourcePort, input.protocol);
      } catch (error) {
        return { used: true, reason: error instanceof Error ? error.message : "节点端口检查失败" };
      }
      return { used: false };
    }),
  randomPort: protectedProcedure
    .input(randomPortInputSchema)
    .query(async ({ input, ctx }) => {
      const original = input.excludeRuleId ? await requireRuleAccess(ctx, input.excludeRuleId) : null;
      if (input.forwardGroupId) {
        const range = chainRangeForEdit(input, original ?? {}, input.forwardGroupId);
        let planRange: Awaited<ReturnType<typeof db.getUserForwardGroupPlanPortRange>> = null;
        if (ctx.user.role !== "admin") {
          await requireForwardGroupPortAccess(ctx, input.forwardGroupId);
          planRange = await db.getUserForwardGroupPlanPortRange(ctx.user.id, input.forwardGroupId);
        }
        await requireChainRangeEntryAccess(ctx, input.forwardGroupId, range);
        const port = await db.findAvailableForwardGroupPort(input.forwardGroupId, input.excludeRuleId, planRange, input.protocol, [], range);
        if (!port) throw new Error("转发组入口端口区间内已无可用端口");
        return { port };
      }
      if (!input.hostId) throw new Error("请选择主机");
      let rangeStart: number | null | undefined;
      let rangeEnd: number | null | undefined;
      let planRange: Awaited<ReturnType<typeof db.getUserPlanPortRange>> = null;
      if (input.tunnelId) {
        const { tunnel } = await requireTunnelUseOrTrafficBillingAccess(ctx, input.tunnelId);
        if (tunnel.entryHostId !== input.hostId) throw new Error("隧道入口主机与规则主机不一致");
        rangeStart = (tunnel as any).portRangeStart;
        rangeEnd = (tunnel as any).portRangeEnd;
      } else {
        await requireHostUseAccess(ctx, input.hostId);
      }
      if (ctx.user.role !== "admin") {
        planRange = await db.getUserPlanPortRange(ctx.user.id, input.hostId, input.tunnelId ?? undefined);
        // Keep the subscription's disjoint ranges intact. The repository
        // intersects them with the host/tunnel policy when selecting a port.
      }
      const excludeRuleIds = input.excludeRuleId
        ? [
            input.excludeRuleId,
            ...((await db.getForwardGroupChildRulesForTemplate(input.excludeRuleId)) as any[]).map((rule: any) => Number(rule.id)),
          ]
        : [];
      const excludedPorts: number[] = [];
      for (let attempt = 0; attempt < 64; attempt += 1) {
        const port = await db.findAvailablePort(
          input.hostId,
          rangeStart,
          rangeEnd,
          input.protocol,
          excludedPorts,
          excludeRuleIds,
          planRange?.ranges || [],
        );
        if (!port) break;
        try {
          await assertExternalForwardPortAvailable(input.hostId, port, input.protocol);
          return { port };
        } catch (error) {
          if (!/已被节点上的外部/.test(error instanceof Error ? error.message : "")) throw error;
          excludedPorts.push(port);
        }
      }
      throw new Error("该主机端口区间内没有可用的未占用端口");
    }),
});
