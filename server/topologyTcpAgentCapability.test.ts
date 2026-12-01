import assert from "node:assert/strict";
import test from "node:test";
import { canDispatchAgentSelfTest, canRunTopologyTcpTest } from "./topologyTcpAgentCapability";
import { buildMetaAgentSelfTestPayload } from "./agentRouteUtils";

test("standalone Agent supports topology TCP from v1.0.9", () => {
  assert.equal(canRunTopologyTcpTest("2.2.250-iptables-only.1.0.8"), false);
  assert.equal(canRunTopologyTcpTest("2.2.250-iptables-only.1.0.9"), true);
  assert.equal(canRunTopologyTcpTest("2.2.250-iptables-only.1.0.10"), true);
  assert.equal(canRunTopologyTcpTest("2.2.250"), true);
  assert.equal(canDispatchAgentSelfTest("2.2.250-iptables-only.1.0.9", "topology-total"), true);
  assert.equal(canDispatchAgentSelfTest("2.2.250-iptables-only.1.0.9", "forward-chain"), false);
  assert.equal(canDispatchAgentSelfTest("2.2.250-iptables-only.1.0.8", "topology-total"), false);
});

test("standalone Agents from v1.0.12 receive only TCP chain probes in addition to topology TCP", () => {
  const newer = "2.2.253-iptables-only.1.0.12";
  const latency = "2.2.253-iptables-only.1.0.13";
  for (const kind of [undefined, "forward-chain", "full-chain"]) {
    for (const method of ["tcp", "ping"]) assert.equal(canDispatchAgentSelfTest(latency, kind, method), true);
  }
  assert.equal(canDispatchAgentSelfTest(latency, "diagnostic-hop", "ping", true), true);
  assert.equal(canDispatchAgentSelfTest(latency, "diagnostic-hop", "ping", false), false);
  assert.equal(canDispatchAgentSelfTest(latency, "diagnostic-hop", "tcp", true), false);
  assert.equal(canDispatchAgentSelfTest(latency, "tunnel", "tcp"), false);
  assert.equal(canDispatchAgentSelfTest(latency, "forward-via-tunnel", "tcp"), false);
  assert.equal(canDispatchAgentSelfTest("2.2.252-iptables-only.1.0.11", "forward-chain", "tcp"), false);
  assert.equal(canDispatchAgentSelfTest(newer, "forward-chain", "tcp"), true);
  assert.equal(canDispatchAgentSelfTest(newer, "topology-total"), true);
  assert.equal(canDispatchAgentSelfTest(newer, "forward-chain", "ping"), false);
  for (const kind of ["tunnel", "full-chain", "diagnostic-hop", undefined]) {
    assert.equal(canDispatchAgentSelfTest(newer, kind, "tcp"), false);
  }
  assert.equal(canDispatchAgentSelfTest("2.2.253", "forward-chain", "ping"), true);
  for (const runtimeDependent of [true, false]) {
    assert.deepEqual(buildMetaAgentSelfTestPayload({ id: 12, ruleId: 184 }, {
      kind: "forward-chain", groupId: 12, entryIp: "192.0.2.10", entrySourcePort: 12345, method: "tcp", runtimeDependent,
    }), {
      testId: 12, ruleId: 184, groupId: 12, kind: runtimeDependent ? "forward-chain" : "forward-chain-target",
      forwardType: "forward-chain", protocol: "tcp", method: "tcp", sourcePort: 12345, targetIp: "192.0.2.10", targetPort: 12345,
    });
  }
});
