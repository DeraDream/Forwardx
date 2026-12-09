import test from "node:test";
import assert from "node:assert/strict";
import {
  advanceEndpointIncident,
  type EndpointIncident,
} from "./endpointIncident";
import { endpointIngressIds } from "./endpointMonitoring";

test("background incident requires continuous failures for 30 seconds and alerts once", () => {
  let state: EndpointIncident | undefined;
  const sample = (at: number, ms: number | null) => {
    const next = advanceEndpointIncident(state, { at, ms }, at);
    state = next.state;
    return next.transition;
  };
  for (let at = 100000; at < 130000; at += 5000)
    assert.equal(sample(at, null), null);
  assert.equal(sample(130000, null), "blocked");
  assert.equal(sample(135000, null), null);
  assert.equal(sample(135000, null), null);
  // Confirmed incidents survive a process restart, duplicate samples do not recover.
  state = JSON.parse(JSON.stringify(state));
  assert.equal(sample(140000, null), null);
  assert.equal(sample(145000, 12), "recovered");
  assert.equal(state?.since, 100000);
  assert.equal(sample(150000, 12), null);
});
test("stale, repeated and missing samples cannot manufacture failure or recovery", () => {
  const a = advanceEndpointIncident(
    undefined,
    { at: 100000, ms: null },
    100000,
  ).state!;
  assert.equal(
    advanceEndpointIncident(a, { at: 100000, ms: null }, 110000).state,
    a,
  );
  assert.equal(
    advanceEndpointIncident(a, { at: 105000, ms: 5 }, 130000).state,
    a,
  );
  const gap = advanceEndpointIncident(a, { at: 140000, ms: null }, 140000);
  assert.equal(gap.transition, null);
  assert.equal(gap.state?.since, 140000);
  assert.equal(gap.state?.failures, 1);
  const blocked = { ...a, blocked: true, failures: 7 };
  assert.equal(
    advanceEndpointIncident(blocked, { at: 100000, ms: 1 }, 200000).state,
    blocked,
  );
});
test("background targets include direct, multi-entry tunnel and ranged chain ingress only", () => {
  const groups = [
    {
      id: 3,
      groupMode: "entry",
      members: [
        { id: 31, hostId: 31 },
        { id: 32, hostId: 32, isEnabled: false },
      ],
    },
    {
      id: 4,
      groupMode: "chain",
      entryGroupId: 3,
      members: [
        { id: 41, hostId: 41 },
        { id: 42, hostId: 42 },
      ],
    },
  ];
  const tunnels = [{ id: 5, entryGroupId: 3, entryHostId: 50 }];
  assert.deepEqual(
    endpointIngressIds(
      [
        { hostId: 1 },
        { hostId: 99, isEnabled: false },
        { hostId: 90, pendingDelete: true },
        { tunnelId: 5 },
        { forwardGroupId: 4, chainStartMemberId: 42 },
      ],
      tunnels,
      groups,
    ),
    [1, 31, 42],
  );
});
