import type { AgentExecutionTargetKind } from "@shared/agentExecutionEvents";

export type AgentExecutionEventsTarget = { kind: AgentExecutionTargetKind; id: number; name: string; deploymentId?: number };
export type AgentExecutionFollow = "create" | "rebuild" | "sync" | "migration";
export type AgentExecutionEventsView = {
  targets: readonly [AgentExecutionEventsTarget, ...AgentExecutionEventsTarget[]];
  follow?: AgentExecutionFollow;
};

export function followAgentExecution(
  follow: AgentExecutionFollow,
  targets: readonly (AgentExecutionEventsTarget | null | undefined)[],
): AgentExecutionEventsView | null {
  const unique = new Map<string, AgentExecutionEventsTarget>();
  for (const target of targets) {
    if (!target || !Number.isSafeInteger(target.id) || target.id <= 0) continue;
    const key = `${target.kind}:${target.id}`;
    if (!unique.has(key)) unique.set(key, target);
  }
  const [first, ...rest] = unique.values();
  return first ? { follow, targets: [first, ...rest] } : null;
}

export function forwardRuleEventsTarget(
  category: string,
  id: number,
  name: string,
  enabled = true,
  deploymentId?: number,
): AgentExecutionEventsTarget | null {
  if (!enabled || (category !== "local" && category !== "chain")) return null;
  return { kind: "rule", id, name, ...(deploymentId ? { deploymentId } : {}) };
}
