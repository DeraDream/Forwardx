import assert from "node:assert/strict";
import test from "node:test";
import { latestTopologyLatency, topologyEntryLatency } from "./networkTopologyLatency";

const rule = { latestLatencyMs: 42, latestLatencyIsTimeout: false, latestLatencyAt: 2000, bytesIn: 123 };

test("topology entry totals use their own sample and never duplicate the rule total", () => {
  const samples = [
    { entryHostId: 13, latencyMs: 136, isTimeout: false, recordedAt: new Date(4000) },
    { entryHostId: 14, latencyMs: 135, isTimeout: false, recordedAt: new Date(5000) },
  ];
  assert.equal(topologyEntryLatency(rule, 13, samples).latestLatencyMs, 136);
  assert.equal(topologyEntryLatency(rule, 14, samples).latestLatencyMs, 135);
  assert.equal(topologyEntryLatency(rule, 99, samples).latestLatencyMs, null);
  assert.equal(topologyEntryLatency(rule, 99, undefined).latestLatencyMs, null);
  const manual = { status: "success", recordedAt: 4500, latencyMs: 133 };
  assert.equal(latestTopologyLatency(topologyEntryLatency(rule, 13, samples), manual).latestLatencyMs, 133);
  assert.equal(latestTopologyLatency(topologyEntryLatency(rule, 14, samples), manual).latestLatencyMs, 135);
});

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
