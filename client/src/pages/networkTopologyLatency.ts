export type TopologyLatencyValue = {
  latestLatencyMs: number | null;
  latestLatencyIsTimeout: boolean;
  latestLatencyAt?: number;
  latestLatencySource?: "rule" | "manual";
};

export type TopologyEntryLatency = { entryHostId: number; latencyMs: number | null; isTimeout: boolean; recordedAt: Date | string };

export function topologyEntryLatency<T extends TopologyLatencyValue>(base: T, entryHostId: number, samples: readonly TopologyEntryLatency[] | undefined): T {
  const sample = samples?.find(row => row.entryHostId === entryHostId);
  return { ...base,
    latestLatencyMs: sample?.latencyMs ?? null,
    latestLatencyIsTimeout: sample?.isTimeout ?? false,
    latestLatencyAt: sample ? new Date(sample.recordedAt).getTime() : undefined,
  };
}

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
