import { appendPanelLog } from "./_core/panelLogger";

type EventValue = string | number | boolean | null | number[] | Array<{ hostId: number; ruleId: number; sourcePort: number }>;

/** Log only explicitly supplied IDs, listener ports and fixed reason codes; never raw Agent output or credentials. */
export function logExtraChainEvent(level: "info" | "warn", phase: "changed" | "planned" | "save_failed" | "agent_send" | "agent_result", fields: Record<string, EventValue>) {
  appendPanelLog(level, `[ForwardChainExtra] ${JSON.stringify({ phase, ...fields })}`);
}

export function extraChainFailureCode(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (/权限|授权|无权/.test(message)) return "permission_denied";
  if (/重复|循环/.test(message)) return "duplicate_or_loop";
  if (/端口|port/i.test(message)) return "port_unavailable";
  if (/节点|链路|链.*停用|入口组/.test(message)) return "invalid_path";
  return "other";
}
