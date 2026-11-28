import assert from "node:assert/strict";
import test from "node:test";
import { latestTopologyLatency } from "./networkTopologyLatency";

const rule = { latestLatencyMs: 42, latestLatencyIsTimeout: false, latestLatencyAt: 2000, bytesIn: 123 };

test("scheduled rule latency is the default and replaces older manual results", () => {
  assert.deepEqual(latestTopologyLatency(rule), { ...rule, latestLatencySource: "rule" });
  assert.deepEqual(latestTopologyLatency(rule, { status: "success", recordedAt: 1000, latencyMs: 8 }), { ...rule, latestLatencySource: "rule" });
  assert.deepEqual(latestTopologyLatency(rule, { status: "pending", recordedAt: 3000, latencyMs: null }), { ...rule, latestLatencySource: "rule" });
});

test("newer manual result is visible until the next scheduled rule result", () => {
  const manual = { status: "success", recordedAt: 3000, latencyMs: 19, totalLatencyMs: 27 };
  assert.deepEqual(latestTopologyLatency(rule, manual), {
    ...rule, latestLatencyMs: 27, latestLatencyAt: 3000, latestLatencySource: "manual",
  });
  assert.equal(latestTopologyLatency({ ...rule, latestLatencyAt: 4000, latestLatencyMs: 35 }, manual).latestLatencyMs, 35);
});

test("manual timeout is replaced by a newer scheduled success or timeout", () => {
  const manual = { status: "timeout", recordedAt: 3000, latencyMs: null };
  assert.deepEqual(latestTopologyLatency(rule, manual), {
    ...rule, latestLatencyMs: null, latestLatencyIsTimeout: true, latestLatencyAt: 3000, latestLatencySource: "manual",
  });
  const scheduledTimeout = { ...rule, latestLatencyMs: null, latestLatencyIsTimeout: true, latestLatencyAt: 4000 };
  assert.deepEqual(latestTopologyLatency(scheduledTimeout, manual), { ...scheduledTimeout, latestLatencySource: "rule" });
});
