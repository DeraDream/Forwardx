import test from "node:test";
import assert from "node:assert/strict";
import { acceptEndpointReport, realtimeEdges } from "./endpointRealtime";
test("realtime ICMP batches are parallel, authenticated by host and request, and expire", () => {
  const entries = [
    { id: 1, name: "a", ip: "1.1.1.1" },
    { id: 2, name: "b", ip: "8.8.8.8" },
  ];
  let sent: { id: string; ips: string[] } | undefined;
  const push = (_host: number, p: { id: string; ips: string[] }) => {
    sent = p;
    return true;
  };
  const first = realtimeEdges(1234, entries, "", 100000, push);
  assert.equal(first[0].label, "探测中");
  assert.equal(sent?.ips.length, 2);
  const payload = {
    id: sent!.id,
    rows: sent!.ips.map((ip) => ({ ip, ms: 12 })),
  };
  assert.equal(acceptEndpointReport(9999, payload, 100100), false);
  assert.equal(
    acceptEndpointReport(
      1234,
      { ...payload, rows: [{ ip: "9.9.9.9", ms: 1 }] },
      100100,
    ),
    false,
  );
  assert.equal(acceptEndpointReport(1234, payload, 100100), true);
  assert.equal(
    realtimeEdges(1234, entries, "", 100200, push)[0].label,
    "12 ms",
  );
  assert.equal(
    realtimeEdges(1234, entries, "", 120000, () => false)[0].label,
    "事件流未连接",
  );
  assert.equal(acceptEndpointReport(1234, payload, 120000), false);
});
