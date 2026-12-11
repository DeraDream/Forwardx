export const STORAGE_HISTORY_DAYS = 7;
export const STORAGE_CATEGORIES = [
  "logs",
  "temporary",
  "history",
  "geoCache",
] as const;
export type StorageCategory = (typeof STORAGE_CATEGORIES)[number];
// Never include current health, latest-edge snapshots, configuration, traffic
// accounting, incident state or pending tasks in this list.
export const STORAGE_HISTORY_TABLES = [
  "agent_link_latency_stats",
  "rule_endpoint_latency_stats",
  "service_health_stats",
  "topology_segment_latency_stats",
  "tcping_stats",
  "tunnel_latency_stats",
  "forward_group_latency_stats",
  "full_chain_latency_stats",
  "host_metrics",
  "host_probe_service_stats",
  "landing_service_latency_stats",
] as const;
export type StorageTable = {
  name: string;
  bytes: number | null;
  rows: number;
  expiredRows: number;
  estimatedBytes: number | null;
};
export type StorageScan = {
  scannedAt: number;
  cutoff: number;
  projectBytes: number;
  footprintIncomplete: boolean;
  disk: { total: number; available: number };
  database: {
    kind: string;
    bytes: number;
    walBytes: number;
    freeBytes: number;
    tables: StorageTable[];
    duplicateBytes: number | null;
  };
  logs: { total: number; expired: number; unknown: number };
  temporary: { bytes: number; count: number };
  geoCache: { rows: number; estimatedBytes: number | null };
  warnings: string[];
};
export type StorageReclaimResult = {
  supported: boolean;
  pagesReclaimed: number;
  fileBytesBefore: number;
  fileBytesAfter: number;
  journalBytesBefore: number;
  journalBytesAfter: number;
  remainingFreeBytes: number;
  checkpointBusy: boolean;
  deferredReason: string | null;
};
export type StorageJob = {
  id: string;
  kind: "scan" | "cleanup";
  state: "running" | "success" | "failed";
  message: string;
  progress?: { percent: number; detail: string; estimated: boolean };
  retentionDays?: 7 | 0;
  startedAt: number;
  finishedAt: number | null;
  scan?: StorageScan;
  result?: {
    rowsDeleted: number;
    historyReclaim?: StorageReclaimResult;
    fileBytesRemoved: number;
    logBytesRemoved: number;
    freeBytesBefore: number | null;
    freeBytesAfter: number | null;
    diskAvailableBefore: number;
    diskAvailableAfter: number;
    errors: string[];
  };
};
