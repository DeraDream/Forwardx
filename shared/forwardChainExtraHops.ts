import { resolveForwardChainRange, type ForwardChainRange } from "./forwardChainRange";

type TemplateMember = { id: number; hostId: number | null; priority?: number | null; isEnabled?: unknown };
type ExtraHop = { id: number; hostId: number; priority: number };

/** Build a rule-specific path without changing the shared chain template.
 * IDs are scoped by kind: an extra hop ID can equal a template member ID.
 * Callers must supply the resolved entry-group hosts for duplicate checking.
 */
export function resolveForwardChainWithExtraHops<T extends TemplateMember, E extends ExtraHop>(
  group: { members?: readonly T[]; entryGroupId?: number | null },
  range: ForwardChainRange | null | undefined,
  extraHops: readonly E[],
  entryHostIds: readonly number[] = [],
) {
  const path = resolveForwardChainRange(group, range);
  if (path.error) return { nodes: [], entryGroupId: path.entryGroupId, error: path.error };

  const usedHosts = new Set<number>([...entryHostIds, ...path.members.map(member => Number(member.hostId))]);
  const ids = new Set<number>();
  const ordered = [...extraHops].sort((a, b) => a.priority - b.priority || a.id - b.id);
  for (const hop of ordered) {
    if (!Number.isSafeInteger(hop.id) || hop.id <= 0 || ids.has(hop.id)
      || !Number.isSafeInteger(hop.hostId) || hop.hostId <= 0 || !Number.isSafeInteger(hop.priority)) {
      return { nodes: [], entryGroupId: path.entryGroupId, error: "追加中转节点数据无效" };
    }
    if (usedHosts.has(hop.hostId)) {
      return { nodes: [], entryGroupId: path.entryGroupId, error: "追加中转节点不能与路径中的主机重复" };
    }
    ids.add(hop.id);
    usedHosts.add(hop.hostId);
  }
  return {
    nodes: [
      ...path.members.map(member => ({ kind: "template" as const, member })),
      ...ordered.map(member => ({ kind: "extra" as const, member })),
    ],
    entryGroupId: path.entryGroupId,
    error: null,
  };
}
