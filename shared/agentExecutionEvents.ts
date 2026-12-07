export const AGENT_EXECUTION_EVENT_LIMIT = 120;
export const AGENT_EXECUTION_EVENT_RETENTION_DAYS = 7;

export type AgentExecutionTargetKind = "rule" | "forward_group" | "landing";
export type AgentExecutionOperation = "apply" | "remove";
export type AgentExecutionOutcome = "succeeded" | "failed" | "skipped";

export type AgentExecutionEvent = {
  id: number;
  resourceId: number;
  sourceId: number | null;
  hostId: number;
  hostName: string;
  operation: AgentExecutionOperation;
  outcome: AgentExecutionOutcome;
  detail: string | null;
  // Time when the panel accepted the result, not an Agent's local clock.
  recordedAt: string;
};
