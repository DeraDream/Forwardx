export const RULE_DEPLOYMENT_RETENTION_DAYS = 7;

export type RuleDeploymentTaskKind = "add" | "reapply" | "retire" | "retain";
export type RuleDeploymentStepKind = "dispatch" | "resend" | "succeeded" | "failed" | "skipped" | "snapshot" | "released" | "reassigned";
export type RuleDeploymentTaskState = "queued" | "dispatched" | "awaiting_release" | "succeeded" | "failed" | "skipped" | "snapshot" | "retained";

export type RuleDeploymentEndpoint = {
  sourcePort: number;
  targetIp: string;
  targetPort: number;
  protocol: string;
  forwardType: string;
};

export type RuleDeploymentStep = {
  kind: RuleDeploymentStepKind;
  at: number;
  /** Tie-breaker for operations accepted in the same millisecond. */
  order: number;
  /** Endpoint from the dispatched action, not a reread of the current rule. */
  endpoint?: RuleDeploymentEndpoint;
  detail?: string;
};

export type RuleDeploymentTask = {
  id: number;
  sourceId: number;
  hostId: number;
  hostName: string;
  kind: RuleDeploymentTaskKind;
  endpoint: RuleDeploymentEndpoint;
  previous: RuleDeploymentEndpoint | null;
  state: RuleDeploymentTaskState;
  steps: RuleDeploymentStep[];
  earlierStepsOmitted: boolean;
};

export type RuleDeployment = {
  id: number;
  startedAt: number;
  savedAt: number;
  supersededAt: number | null;
  tasks: RuleDeploymentTask[];
};
