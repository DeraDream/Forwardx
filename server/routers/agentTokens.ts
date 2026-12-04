import { z } from "zod";
import { nanoid } from "nanoid";
import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import {
  countAgentEnrollmentKeys, createAgentEnrollmentKey, enrollmentKeyInput, getAgentEnrollmentEnabled, listAgentEnrollmentKeys,
  listAgentEnrollmentMembers, rotateAgentEnrollmentKey, setAgentEnrollmentEnabled, updateAgentEnrollmentKey,
} from "../agentEnrollment";
import * as db from "../db";
import { maskToken } from "./helpers";

function ruleOwnerSummary(owners: Array<{ userId: number; username: string | null; name: string | null; ruleCount: number }>) {
  const visibleOwners = owners.slice(0, 5);
  const labels = visibleOwners.map((owner) => {
    const username = owner.username || `用户 ID ${owner.userId}`;
    const label = owner.name && owner.name !== username ? `${owner.name}（${username}）` : username;
    return `用户 ${label}：${owner.ruleCount} 条`;
  });
  const hiddenRuleCount = owners.slice(visibleOwners.length)
    .reduce((total, owner) => total + owner.ruleCount, 0);
  if (hiddenRuleCount > 0) labels.push(`其他用户 ${hiddenRuleCount} 条`);
  return labels.join("、");
}

export const agentTokensRouter = router({
  enrollmentStatus: adminProcedure.input(z.object({ page: z.number().int().min(1).max(10000).default(1) }).optional()).query(async ({ input }) => ({ enabled: await getAgentEnrollmentEnabled(), keys: await listAgentEnrollmentKeys(input?.page || 1, 20), total: await countAgentEnrollmentKeys() })),
  setEnrollmentEnabled: adminProcedure.input(z.object({ enabled: z.boolean() })).mutation(({ input }) => setAgentEnrollmentEnabled(input.enabled)),
  createEnrollmentKey: adminProcedure.input(enrollmentKeyInput).mutation(({ ctx, input }) => createAgentEnrollmentKey(ctx.user.id, input)),
  updateEnrollmentKey: adminProcedure.input(z.object({ id: z.number().int().positive(), isEnabled: z.boolean().optional(), maxHosts: z.number().int().min(1).max(10_000).optional(), expiresInHours: z.number().int().min(1).max(720).optional() }))
    .mutation(({ input: { id, ...patch } }) => updateAgentEnrollmentKey(id, patch)),
  rotateEnrollmentKey: adminProcedure.input(z.object({ id: z.number().int().positive() })).mutation(({ input }) => rotateAgentEnrollmentKey(input.id)),
  enrollmentMembers: adminProcedure.input(z.object({ id: z.number().int().positive(), page: z.number().int().min(1).max(10000).default(1), pageSize: z.number().int().min(1).max(100).default(50) }))
    .query(({ input }) => listAgentEnrollmentMembers(input.id, input.page, input.pageSize)),
  list: protectedProcedure.query(async ({ ctx }) => {
    const isAdmin = ctx.user.role === "admin";
    const tokens = await db.getAgentTokens(isAdmin ? undefined : ctx.user.id);
    return tokens.map((token: any) => ({
      ...token,
      token: maskToken(token.token),
    }));
  }),
  create: protectedProcedure
    .input(z.object({ description: z.string().optional() }))
    .mutation(async ({ ctx, input }) => {
      const token = nanoid(32);
      const id = await db.createAgentToken({
        token,
        description: input.description ?? null,
        userId: ctx.user.id,
      });
      return { id, token };
    }),
  update: protectedProcedure
    .input(z.object({ id: z.number(), description: z.string().max(200).nullable().optional() }))
    .mutation(async ({ input, ctx }) => {
      const token = await db.getAgentTokenById(input.id);
      if (!token) throw new Error("Token 不存在");
      if (ctx.user.role !== "admin" && token.userId !== ctx.user.id) {
        throw new Error("无权修改该 Token");
      }
      const description = input.description?.trim() || null;
      await db.updateAgentTokenDescription(input.id, description);
      return { success: true };
    }),
  reorder: protectedProcedure
    .input(z.object({ ids: z.array(z.number().int().positive()).min(1).max(2000) }))
    .mutation(async ({ input, ctx }) => {
      await db.reorderAgentTokens(input.ids, ctx.user.role === "admin" ? undefined : ctx.user.id);
      return { success: true };
    }),
  delete: protectedProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const token = await db.getAgentTokenById(input.id);
      if (!token) throw new Error("Token 不存在");
      if (ctx.user.role !== "admin" && token.userId !== ctx.user.id) {
        throw new Error("无权删除该 Token");
      }
      let releasedPendingCleanup = 0;
      const hostIds = new Set<number>();
      if (token.hostId) hostIds.add(Number(token.hostId));
      if (token.token) {
        const boundHost = await db.getHostByAgentToken(token.token);
        if (boundHost?.id) hostIds.add(Number(boundHost.id));
      }
      for (const hostId of hostIds) {
        const blockers = await db.getHostRuleDeleteBlockers(hostId);
        if (blockers.ruleCount > 0) {
          const ownerSummary = ctx.user.role === "admin" ? ruleOwnerSummary(blockers.ruleOwners) : "";
          const ownerHint = ownerSummary ? `：${ownerSummary}` : "";
          throw new Error(`该 Token 关联主机下还有 ${blockers.ruleCount} 条未删除的转发规则${ownerHint}。请先删除这些规则后再删除 Token`);
        }
        if (blockers.managedRuleCount > 0) {
          const ownerSummary = ctx.user.role === "admin" ? ruleOwnerSummary(blockers.managedRuleOwners) : "";
          const ownerHint = ownerSummary ? `：${ownerSummary}` : "";
          throw new Error(`该 Token 关联主机仍被 ${blockers.managedRuleCount} 条未删除的转发组/转发链规则引用${ownerHint}。请先移除引用后再删除 Token`);
        }
        releasedPendingCleanup += await db.releaseHostPendingRuleCleanup(hostId);
      }
      await db.deleteAgentToken(input.id);
      let removedHosts = 0;
      for (const hostId of hostIds) {
        if (await db.deleteHostIfUnreferenced(hostId)) removedHosts += 1;
      }
      return { success: true, releasedPendingCleanup, removedHosts };
    }),
  getInstallToken: protectedProcedure
    .input(z.object({ id: z.number().optional(), token: z.string().optional(), hostId: z.number().optional() }))
    .query(async ({ input, ctx }) => {
      if (!input.id && !input.token && !input.hostId) throw new Error("缺少 Token 参数");
      const token = input.hostId
        ? await db.getHostById(input.hostId).then((host: any) => host?.agentToken ? { token: host.agentToken, userId: host.userId } : null)
        : input.id
        ? await db.getAgentTokenById(input.id)
        : await db.getAgentTokenByToken(input.token!);
      if (!token) throw new Error("Token 不存在");
      if (ctx.user.role !== "admin" && token.userId !== ctx.user.id) {
        throw new Error("无权使用该 Token");
      }
      return { token: token.token };
    }),
});
