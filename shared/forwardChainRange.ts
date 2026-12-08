export type ForwardChainRange = {
  chainStartMemberId?: number | null;
  chainEndMemberId?: number | null;
};

type ChainMember = { id: number; priority?: number | null; isEnabled?: unknown };

export function forwardChainMemberEnabled(value: unknown) {
  return value === undefined || value === true || value === 1 || value === "1" || String(value).toLowerCase() === "true";
}
type ChainGroup<T extends ChainMember> = { members?: readonly T[]; entryGroupId?: number | null };

export function forwardChainEntryGroupId(group: { entryGroupId?: unknown } | null | undefined, range?: ForwardChainRange | null) {
  return Number(range?.chainStartMemberId || 0) > 0 ? 0 : Number(group?.entryGroupId || 0);
}

/** Picks a contiguous range of enabled members, by stable member ID, never by the saved position. */
export function resolveForwardChainRange<T extends ChainMember>(group: ChainGroup<T>, range?: ForwardChainRange | null) {
  const orderedMembers = [...(group.members ?? [])].sort((a, b) => Number(a.priority || 0) - Number(b.priority || 0) || Number(a.id) - Number(b.id));
  const enabled = orderedMembers.filter(member => forwardChainMemberEnabled(member.isEnabled));
  const entryGroupId = forwardChainEntryGroupId(group, range);
  const start = range?.chainStartMemberId == null ? 0 : enabled.findIndex(member => Number(member.id) === Number(range.chainStartMemberId));
  const end = range?.chainEndMemberId == null ? enabled.length - 1 : enabled.findIndex(member => Number(member.id) === Number(range.chainEndMemberId));
  const error = !enabled.length ? "链路没有启用的节点"
    : start < 0 ? "所选入口节点已移除或停用，请重新选择"
    : end < 0 ? "所选出站节点已移除或停用，请重新选择"
    : start > end ? "入口节点不能在出站节点之后"
    : !range?.chainStartMemberId && !range?.chainEndMemberId && !entryGroupId && enabled.length < 2 ? "转发链至少需要两个启用节点"
    : null;
  return { orderedMembers, members: error ? [] : enabled.slice(start, end + 1), entryGroupId, error };
}

/** Display/probe helpers that already read group.members should see the rule's route, not the entire template. */
export function forwardChainGroupForRule<G extends ChainGroup<ChainMember> & { groupMode?: unknown }>(group: G, range?: ForwardChainRange | null): G {
  if (group.groupMode !== "chain" || (!range?.chainStartMemberId && !range?.chainEndMemberId)) return group;
  const path = resolveForwardChainRange(group, range);
  return { ...group, members: path.members, entryGroupId: path.entryGroupId || null };
}
