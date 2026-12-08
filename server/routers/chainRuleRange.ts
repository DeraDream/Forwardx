import { z } from "zod";
import type { ForwardChainRange } from "../../shared/forwardChainRange";
import { getForwardGroupRuleEntryHostIds } from "../repositories/forwardGroupRepository";
import { requireHostUseAccess } from "./helpers";

export const chainRangeInput = {
  chainStartMemberId: z.number().int().positive().nullable().optional(),
  chainEndMemberId: z.number().int().positive().nullable().optional(),
};

export function chainRangeForEdit(input: ForwardChainRange, rule: ForwardChainRange & { forwardGroupId?: number | null }, groupId: number) {
  const retained = groupId > 0 && groupId === Number(rule.forwardGroupId || 0) ? rule : null;
  return {
    chainStartMemberId: input.chainStartMemberId === undefined ? retained?.chainStartMemberId ?? null : input.chainStartMemberId,
    chainEndMemberId: input.chainEndMemberId === undefined ? retained?.chainEndMemberId ?? null : input.chainEndMemberId,
  };
}

export async function requireChainRangeEntryAccess(ctx: { user: { id: number; role: string } }, groupId: number, range: ForwardChainRange) {
  if (!range.chainStartMemberId || ctx.user.role === "admin") return;
  const [hostId] = await getForwardGroupRuleEntryHostIds(groupId, range);
  if (!hostId) throw new Error("所选入口不可用，请重新选择");
  // Permission to consume a chain is not permission to expose an internal
  // hop as a new entry host. Reuse the normal host-authorization gate.
  await requireHostUseAccess(ctx, hostId);
}
