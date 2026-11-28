import { setBoundedMapValue } from "./boundedCache";

export const TOPOLOGY_HOST_NETWORK_INTERVAL_MS = 1_000;
const MAX_REPORT_AGE_MS = 2_000;
const MAX_TRACKED_HOSTS = 10_000;
const RETAIN_SNAPSHOT_MS = 10 * 60_000;

type HostNetworkSample = {
  producer: string;
  sequence: number;
  elapsedMs: number;
  speedIn: number;
  speedOut: number;
  sampledAtMs: number;
};

export function createHostNetworkTelemetryStore(now = Date.now) {
  const samples = new Map<number, HostNetworkSample>();
  return {
    record(hostId: number, body: unknown) {
      if (!Number.isSafeInteger(hostId) || hostId <= 0 || !body || typeof body !== "object") return "invalid";
      const { producer, sequence, elapsedMs, ageMs, speedIn, speedOut } = body as Record<string, unknown>;
      const rateValid = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1e13;
      if (typeof producer !== "string" || !producer || producer.length > 128
        || typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0
        || typeof elapsedMs !== "number" || !Number.isFinite(elapsedMs) || elapsedMs <= 0 || elapsedMs > 2 * TOPOLOGY_HOST_NETWORK_INTERVAL_MS
        || typeof ageMs !== "number" || !Number.isSafeInteger(ageMs) || ageMs < 0 || ageMs > MAX_REPORT_AGE_MS
        || !rateValid(speedIn) || !rateValid(speedOut)) return "invalid";
      const sampledAtMs = now() - ageMs;
      const previous = samples.get(hostId);
      if (previous && ((previous.producer === producer && previous.sequence >= sequence) || previous.sampledAtMs > sampledAtMs)) return "ignored";
      setBoundedMapValue(samples, hostId, { producer, sequence, elapsedMs, speedIn, speedOut, sampledAtMs }, MAX_TRACKED_HOSTS);
      return "accepted";
    },
    latest(hostId: number) {
      const sample = samples.get(hostId);
      if (!sample) return null;
      const ageMs = Math.max(0, now() - sample.sampledAtMs);
      if (ageMs > RETAIN_SNAPSHOT_MS) {
        samples.delete(hostId);
        return null;
      }
      return { speedIn: sample.speedIn, speedOut: sample.speedOut, elapsedMs: sample.elapsedMs, sampledAt: new Date(sample.sampledAtMs), ageMs };
    },
  };
}

export const hostNetworkTelemetry = createHostNetworkTelemetryStore();
