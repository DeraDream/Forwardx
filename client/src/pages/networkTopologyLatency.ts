export type TopologyLatencyValue = {
  latestLatencyMs: number | null;
  latestLatencyIsTimeout: boolean;
  latestLatencyAt?: number;
  latestLatencySource?: "rule" | "manual";
};

export type ManualTopologyLatency = {
  recordedAt: number;
  status: string;
  latencyMs: number | null;
  totalLatencyMs?: number | null;
};

/** The rule's scheduled sample supersedes a manual test as soon as it is newer. */
export function latestTopologyLatency<T extends TopologyLatencyValue>(base: T, manual?: ManualTopologyLatency): T & TopologyLatencyValue {
  if (!manual || !["success", "failed", "timeout"].includes(manual.status)
    || !Number.isFinite(manual.recordedAt) || manual.recordedAt <= (base.latestLatencyAt || 0)) {
    return { ...base, latestLatencySource: "rule" };
  }
  return {
    ...base,
    latestLatencyMs: manual.status === "success" ? (manual.totalLatencyMs ?? manual.latencyMs) : null,
    latestLatencyIsTimeout: manual.status !== "success",
    latestLatencyAt: manual.recordedAt,
    latestLatencySource: "manual",
  };
}
