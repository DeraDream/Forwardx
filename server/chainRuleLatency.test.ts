import assert from "node:assert/strict";
import test from "node:test";
import { chainRuleEntryChildren } from "./chainRuleLatency";

const children = [
  { id: 10, hostId: 1, forwardType: "iptables" },
  { id: 11, hostId: 2, forwardType: "nftables" },
  { id: 12, hostId: 3, forwardType: "iptables" },
];
const policy = { entryGroupId: 90, firstHostId: 3, entryHostIds: new Set([1, 2]), forwardType: "iptables", protocol: "both", hasTunnelHop: false, children };

test("rule latency uses only its selected kernel entry children", () => {
  assert.deepEqual(chainRuleEntryChildren(policy).map(item => item.id), [10, 11]);
  assert.deepEqual(chainRuleEntryChildren({ ...policy, entryGroupId: 0 }).map(item => item.id), [12]);
});

test("UDP Ping and user-space or tunnel routes do not count as end-to-end TCP probes", () => {
  for (const patch of [{ protocol: "udp" }, { forwardType: "realm" }, { hasTunnelHop: true }]) {
    assert.deepEqual(chainRuleEntryChildren({ ...policy, ...patch }), []);
  }
  assert.deepEqual(chainRuleEntryChildren({ ...policy, children: [{ ...children[0], tunnelId: 5 }, { ...children[1], forwardType: "socat" }] }), []);
});
