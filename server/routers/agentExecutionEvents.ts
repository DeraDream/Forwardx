import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { protectedProcedure, router } from "../_core/trpc";
import { getForwardGroupModesByIds, getForwardRuleById, getLandingServiceById, listAgentExecutionEvents } from "../db";
import { isManagedForwardGroupChildRule } from "../forwardRuleVisibility";
import { canUseForwardRuleResource, getLinkAccessScope } from "../linkAccessView";

function unavailable(): never {
  throw new TRPCError({ code: "NOT_FOUND", message: "此资源不存在或无权查看 Agent 事件" });
}

async function isForwardingResource(groupId: number) {
  const [group] = await getForwardGroupModesByIds([groupId]);
  return group?.groupMode === "port" || group?.groupMode === "chain";
}

export const agentExecutionEventsRouter = router({
  list: protectedProcedure.input(z.object({
    kind: z.enum(["rule", "forward_group", "landing"]),
    id: z.number().int().positive(),
  })).query(async ({ input: { kind, id }, ctx }) => {
    const admin = ctx.user.role === "admin";
    if (kind === "forward_group") {
      // This view includes multiple owners' rules. Shared-resource users can
      // only read their own individual rule's events below.
      if (!admin || !await isForwardingResource(id)) unavailable();
      return listAgentExecutionEvents({ kind, id });
    }
    if (kind === "landing") {
      const service = await getLandingServiceById(id);
      if (!service || service.isExternal || service.isFullChainManaged || (!admin && Number(service.userId) !== ctx.user.id)) unavailable();
      return listAgentExecutionEvents({ kind, id, userId: Number(service.userId), groupId: 0 });
    }
    const rule = await getForwardRuleById(id);
    if (!rule || isManagedForwardGroupChildRule(rule) || (!admin && rule.userId !== ctx.user.id)) unavailable();
    const groupId = Number(rule.forwardGroupId || 0);
    if (groupId ? !await isForwardingResource(groupId) : Number(rule.tunnelId || 0) > 0) unavailable();
    if (!admin && !canUseForwardRuleResource(rule, await getLinkAccessScope(ctx.user))) unavailable();
    return listAgentExecutionEvents({ kind, id, groupId, userId: rule.userId, hostId: !admin && !groupId ? rule.hostId : undefined });
  }),
});
