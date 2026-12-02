import assert from "node:assert/strict";
import test from "node:test";
import { calculateLinkQuality, calculateProbeDetails, filterLinkQualitySamples, linkQualityTooltipValues } from "./linkQuality";

test("calculateLinkQuality summarizes successful samples and percentiles", () => {
  const base = Date.parse("2026-09-30T00:00:00Z");
  const stats = calculateLinkQuality([
    { recordedAt: base, latencyMs: 20, isTimeout: false },
    { recordedAt: base + 60_000, latencyMs: 30, isTimeout: false },
    { recordedAt: base + 120_000, latencyMs: 40, isTimeout: false },
    { recordedAt: base + 180_000, latencyMs: 50, isTimeout: false },
  ]);

  assert.equal(stats.total, 4);
  assert.equal(stats.success, 4);
  assert.equal(stats.timeout, 0);
  assert.equal(stats.availability, 100);
  assert.equal(stats.average, 35);
  assert.equal(stats.p50, 35);
  assert.equal(stats.min, 20);
  assert.equal(stats.max, 50);
  assert.equal(stats.jitter, 10);
  assert.equal(stats.currentLatency, 50);
  assert.equal(stats.currentIsTimeout, false);
});

test("calculateLinkQuality counts timeouts and consecutive failures", () => {
  const base = Date.parse("2026-09-30T00:00:00Z");
  const stats = calculateLinkQuality([
    { recordedAt: base, latencyMs: 25, isTimeout: false },
    { recordedAt: base + 60_000, latencyMs: null, isTimeout: true },
    { recordedAt: base + 120_000, latencyMs: null, isTimeout: true },
  ]);

  assert.equal(stats.total, 3);
  assert.equal(stats.success, 1);
  assert.equal(stats.timeout, 2);
  assert.equal(stats.timeoutRate, 66.7);
  assert.equal(stats.availability, 33.3);
  assert.equal(stats.currentIsTimeout, true);
  assert.equal(stats.currentLatency, null);
  assert.equal(stats.consecutiveFailures, 2);
  assert.equal(stats.status, "degraded");
});

test("filterLinkQualitySamples keeps only requested time window", () => {
  const now = Date.parse("2026-09-30T12:00:00Z");
  const rows = filterLinkQualitySamples([
    { recordedAt: now - 30 * 60_000, latencyMs: 20 },
    { recordedAt: now - 2 * 60 * 60_000, latencyMs: 30 },
  ], 1, now);

  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].latencyMs), 20);
});

test("probe details count attempts, including partial failures, while quality counts records", () => {
  const rows = [
    { recordedAt: 1_000_000_000_000, latencyMs: 136, isTimeout: false, probeCount: 3, probeSuccesses: 2 },
    { recordedAt: 1_000_000_001_000, latencyMs: 135, isTimeout: false, probeCount: 3, probeSuccesses: 3 },
  ];
  const quality = calculateLinkQuality(rows);
  const details = calculateProbeDetails(rows);
  assert.equal(quality.total, 2);
  assert.equal(quality.availability, 100);
  assert.equal(details.total, 6);
  assert.equal(details.timeout, 1);
  assert.ok(Math.abs(details.lossRate - 100 / 6) < 1e-10);
  assert.ok(details.score !== null && details.score < 100);
});

test("probe details handle legacy rows and empty data", () => {
  const details = calculateProbeDetails([
    { latencyMs: 42, isTimeout: false, probeCount: 0, probeSuccesses: 0 },
    { latencyMs: null, isTimeout: true },
  ]);
  assert.equal(details.total, 2);
  assert.equal(details.timeout, 1);
  assert.equal(details.valid, 1);
  assert.equal(calculateProbeDetails([]).score, null);
});

test("peak-cut tooltip retains the raw spike and identifies displayed values", () => {
  assert.deepEqual(linkQualityTooltipValues({ latency: 471, chartLatency: 135, timeout: false }, true), {
    original: 471, displayed: 135, wasSmoothed: true,
  });
  assert.equal(linkQualityTooltipValues({ latency: 135, chartLatency: 135, timeout: false }, true).wasSmoothed, false);
  assert.equal(linkQualityTooltipValues({ latency: 471, chartLatency: 471, timeout: false }, false).wasSmoothed, false);
  assert.equal(linkQualityTooltipValues({ latency: null, chartLatency: 0, timeout: true }, true).wasSmoothed, false);
});

test("calculateLinkQuality reports no-data for an empty series", () => {
  const stats = calculateLinkQuality([]);
  assert.equal(stats.status, "no-data");
  assert.equal(stats.total, 0);
  assert.equal(stats.availability, null);
});
