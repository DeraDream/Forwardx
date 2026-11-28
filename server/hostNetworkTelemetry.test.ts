import assert from "node:assert/strict";
import test from "node:test";
import { createHostNetworkTelemetryStore } from "./hostNetworkTelemetry";

const frame = { producer: "boot:42", sequence: 1, elapsedMs: 1_100, ageMs: 15, speedIn: 1234.5, speedOut: 6543 };

test("live host network snapshots keep precise rates and track freshness without agent wall clocks", () => {
  let now = 30_000;
  const store = createHostNetworkTelemetryStore(() => now);
  assert.equal(store.record(1, frame), "accepted");
  assert.deepEqual(store.latest(1), { speedIn: 1234.5, speedOut: 6543, elapsedMs: 1100, sampledAt: new Date(29_985), ageMs: 15 });
  assert.equal(store.latest(2), null);
  now += 6_000;
  assert.equal(store.latest(1)?.ageMs, 6_015);
  now += 600_000;
  assert.equal(store.latest(1), null);
});

test("invalid and superseded frames cannot overwrite a live rate", () => {
  let now = 30_000;
  const store = createHostNetworkTelemetryStore(() => now);
  assert.equal(store.record(1, { ...frame, sequence: 2 }), "accepted");
  now += 100;
  assert.equal(store.record(1, frame), "ignored");
  assert.equal(store.record(1, { ...frame, sequence: 2, speedIn: 0 }), "ignored");
  assert.equal(store.record(1, { ...frame, sequence: 3, ageMs: 1_000 }), "ignored");
  assert.equal(store.record(1, { ...frame, sequence: 3, elapsedMs: 0 }), "invalid");
  assert.equal(store.record(1, { ...frame, sequence: 3, speedIn: -1 }), "invalid");
  assert.equal(store.record(1, { ...frame, sequence: 3, ageMs: 5_000 }), "invalid");
  assert.equal(store.latest(1)?.speedIn, frame.speedIn);
});
