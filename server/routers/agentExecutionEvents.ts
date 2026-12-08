import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import { READ_ONLY_CHECK_PRESETS } from "../../shared/agentReadOnlyChecks";
import { getExecutionCheckOverview, runExecutionPreset, type ExecutionCheckScope } from "../agentExecutionCheckContext";
import { getReadOnlyCheckResult } from "../agentReadOnlyCheckTasks";
import { getForwardGroupModesByIds, getForwardRuleById, getLandingServiceById, getRuleDeployment, listAgentExecutionEvents } from "../db";
import { isManagedForwardGroupChildRule } from "../forwardRuleVisibility";
import { canUseForwardRuleResource, getLinkAccessScope } from "../linkAccessView";

function unavailable(): never {
  throw new TRPCError({ code: "NOT_FOUND", message: "此资源不存在或无权查看 Agent 事件" });
}

async function isForwardingResource(groupId: number) {
  const [group] = await getForwardGroupModesByIds([groupId]);
  return group?.groupMode === "port" || group?.groupMode === "chain";
}

const targetInput = z.object({ kind: z.enum(["rule", "forward_group", "landing"]), id: z.number().int().positive() }).strict();

async function resolveScope({ kind, id }: z.infer<typeof targetInput>, user: { id: number; role: string }): Promise<ExecutionCheckScope> {
  const admin = user.role === "admin";
  if (kind === "forward_group") {
    // Shared resources contain multiple owners' rules. The aggregate view is admin-only.
    if (!admin || !await isForwardingResource(id)) unavailable();
    return { kind, groupId: id };
  }
  if (kind === "landing") {
    const service = await getLandingServiceById(id);
    if (!service || service.isExternal || service.isFullChainManaged || (!admin && Number(service.userId) !== user.id)) unavailable();
    return { kind, service };
  }
  const rule = await getForwardRuleById(id);
  if (!rule || isManagedForwardGroupChildRule(rule) || (!admin && rule.userId !== user.id)) unavailable();
  const groupId = Number(rule.forwardGroupId || 0);
  if (groupId ? !await isForwardingResource(groupId) : Number(rule.tunnelId || 0) > 0) unavailable();
  if (!admin && !canUseForwardRuleResource(rule, await getLinkAccessScope(user))) unavailable();
  return { kind, rule, groupId };
}

export const agentExecutionEventsRouter = router({
  list: protectedProcedure.input(targetInput).query(async ({ input, ctx }) => {
    const scope = await resolveScope(input, ctx.user);
    if (scope.kind === "forward_group") return listAgentExecutionEvents({ kind: scope.kind, id: scope.groupId });
    if (scope.kind === "landing") return listAgentExecutionEvents({ kind: scope.kind, id: scope.service.id, userId: Number(scope.service.userId), groupId: 0 });
    return listAgentExecutionEvents({ kind: scope.kind, id: scope.rule.id, groupId: scope.groupId, userId: scope.rule.userId,
      hostId: ctx.user.role !== "admin" && !scope.groupId ? scope.rule.hostId : undefined });
  }),
  deployment: protectedProcedure.input(z.object({ id: z.number().int().positive(), deploymentId: z.number().int().positive().optional() }).strict()).query(async ({ input, ctx }) => {
    const scope = await resolveScope({ kind: "rule", id: input.id }, ctx.user);
    if (scope.kind !== "rule") return null;
    return getRuleDeployment(scope.rule.id, scope.rule.userId, input.deploymentId);
  }),
  overview: protectedProcedure.input(targetInput).query(async ({ input, ctx }) => {
    const scope = await resolveScope(input, ctx.user);
    return getExecutionCheckOverview(scope, ctx.user.role === "admin");
  }),
  startCheck: adminProcedure.input(z.object({ target: targetInput, sourceId: z.number().int().positive(), preset: z.enum(READ_ONLY_CHECK_PRESETS) }).strict()).mutation(async ({ input, ctx }) => {
    const scope = await resolveScope(input.target, ctx.user);
    const result = await runExecutionPreset(scope, input.sourceId, input.preset, ctx.user.id);
    if (!result) throw new TRPCError({ code: "BAD_REQUEST", message: "此资源不支持该预设，或所选规则已变更。" });
    return result;
  }),
  checkResult: adminProcedure.input(z.object({ taskId: z.string().uuid() })).query(({ input, ctx }) => {
    const result = getReadOnlyCheckResult(input.taskId, ctx.user.id);
    if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "检查任务已过期或无权查看。" });
    return result;
  }),
});
