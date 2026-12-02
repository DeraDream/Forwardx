import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";

import { handoffManualTestResult, hasQuerySnapshotAfter } from "@/lib/manualTestCache";
import { entryBranchHighlightState, getLinkTestDetailEndpointIds, LinkTestProbeView, parseLinkTestMessage } from "./LinkTestLatencySummary";

const plannedSegments = [{ from: "入口节点", to: "出口节点" }];

test("an unopened link test waits instead of claiming that a probe is running", () => {
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(null)}
      isSuccess={false}
      isTesting={false}
      plannedSegments={plannedSegments}
    />,
  );

  assert.match(html, /等待探测/);
  assert.doesNotMatch(html, /探测中/);
});

test("the last reported latency remains visible before a new manual probe", () => {
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(null)}
      fallbackLatencyMs={42}
      isSuccess
      isTesting={false}
      plannedSegments={plannedSegments}
    />,
  );

  assert.match(html, /42 ms/);
  assert.doesNotMatch(html, /等待探测|探测中/);
});

test("a user-started link test is the only state rendered as probing", () => {
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(null)}
      isSuccess={false}
      isTesting
      plannedSegments={plannedSegments}
    />,
  );

  assert.match(html, /探测中/);
  assert.doesNotMatch(html, /等待探测/);
});

test("a tunnel rule keeps every host-id node and its metadata while probing", () => {
  const hostMeta = (label: string, address: string, countryCode: string) => ({
    label,
    address,
    countryCode,
    online: true,
  });
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parseLinkTestMessage(null)}
      isSuccess={false}
      isTesting
      plannedSegments={[
        {
          from: "Heptasky-QHIX",
          to: "DataWave-HK",
          fromHostId: 11,
          toHostId: 12,
          fromMeta: hostMeta("Heptasky-QHIX", "209.248.1.71", "HK"),
          toMeta: hostMeta("DataWave-HK", "103.97.175.69", "HK"),
        },
        {
          from: "DataWave-HK",
          to: "DataWave-SG",
          fromHostId: 12,
          toHostId: 13,
          fromMeta: hostMeta("DataWave-HK", "103.97.175.69", "HK"),
          toMeta: hostMeta("DataWave-SG", "82.109.97.96", "SG"),
        },
        {
          from: "DataWave-SG",
          to: "LegendSG",
          fromHostId: 13,
          fromMeta: hostMeta("DataWave-SG", "82.109.97.96", "SG"),
          toMeta: hostMeta("Legend-SG", "155.103.50.67", "SG"),
        },
      ]}
    />,
  );

  assert.match(html, /Heptasky-QHIX/);
  assert.match(html, /DataWave-HK/);
  assert.match(html, /DataWave-SG/);
  assert.match(html, /82\.109\.97\.96/);
  assert.match(html, /Legend-SG/);
  assert.match(html, /155\.103\.50\.67/);
});

test("a completed manual test replaces the inactive cache before the query key switches", () => {
  type Result = { id: number; latencyMs: number };
  const cache = new Map<boolean, Result>([
    [false, { id: 1, latencyMs: 47 }],
    [true, { id: 2, latencyMs: 63 }],
  ]);
  let includeActive = true;
  const visibleLatencies: number[] = [cache.get(includeActive)!.latencyMs];

  const handedOff = handoffManualTestResult(
    cache.get(true),
    (result) => cache.set(false, result),
    () => {
      includeActive = false;
      visibleLatencies.push(cache.get(includeActive)!.latencyMs);
    },
  );

  assert.equal(handedOff, true);
  assert.deepEqual(visibleLatencies, [63, 63]);
});

test("a missing manual test result cannot end the probing state", () => {
  let finished = false;
  const handedOff = handoffManualTestResult(
    null,
    () => assert.fail("missing results must not populate the completed cache"),
    () => { finished = true; },
  );

  assert.equal(handedOff, false);
  assert.equal(finished, false);
});

test("a post-mutation query snapshot completes even when the server timestamp is unchanged", () => {
  assert.equal(hasQuerySnapshotAfter(100, 100), false);
  assert.equal(hasQuerySnapshotAfter(100, 101), true);
  assert.equal(hasQuerySnapshotAfter(null, 101), false);
});

test("planned segments keep their latency after a host is renamed", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    kind: "tunnel-link-test",
    details: [{
      success: true,
      latencyMs: 17,
      routeLabel: "Old entry -> Old IX",
      fromHostId: 101,
      toHostId: 102,
      hopIndex: 0,
      hopCount: 1,
    }],
    totalLatencyMs: 17,
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      plannedSegments={[{
        from: "Renamed entry",
        to: "Renamed IX",
        fromHostId: 101,
        toHostId: 102,
        hopIndex: 0,
        hopCount: 1,
      }]}
    />,
  );

  assert.match(html, /Renamed entry/);
  assert.match(html, /Renamed IX/);
  assert.equal(html.match(/17 ms/g)?.length, 2);
  assert.doesNotMatch(html, /Old entry|Old IX/);
});

test("an unmatched final target is not invented from an earlier hop result", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    kind: "forward-group-link-test",
    details: [{
      success: true,
      latencyMs: 23,
      routeLabel: "Entry -> Private IX",
      fromHostId: 201,
      toHostId: 202,
      hopIndex: 0,
      hopCount: 1,
    }],
    totalLatencyMs: 23,
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      plannedSegments={[
        {
          from: "Entry",
          to: "Private IX",
          fromHostId: 201,
          toHostId: 202,
          hopIndex: 0,
          hopCount: 1,
        },
        {
          from: "Private IX",
          to: "Public target",
          fromHostId: 202,
          hopIndex: 1,
          hopCount: 2,
        },
      ]}
    />,
  );

  assert.equal(html.match(/23 ms/g)?.length, 2);
  assert.match(html, /Public target/);
  assert.match(html, /等待探测/);
  assert.doesNotMatch(html, />--</);
});

test("a single result from an old topology is not assigned to the new segment", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    kind: "tunnel-link-test",
    details: [{
      success: true,
      latencyMs: 19,
      routeLabel: "Old entry -> Old exit",
      fromHostId: 301,
      toHostId: 302,
      hopIndex: 0,
      hopCount: 1,
    }],
    totalLatencyMs: 19,
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      plannedSegments={[{
        from: "New entry",
        to: "New exit",
        fromHostId: 401,
        toHostId: 402,
        hopIndex: 0,
        hopCount: 1,
      }]}
    />,
  );

  assert.match(html, /Old entry/);
  assert.match(html, /Old exit/);
  assert.doesNotMatch(html, /New entry|New exit/);
  assert.equal(html.match(/19 ms/g)?.length, 2);
});

test("a null hop index stays unknown instead of becoming the first hop", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    details: [{
      success: true,
      latencyMs: 11,
      hopLabel: "出口 -> 目标",
      hopIndex: null,
      hopCount: null,
    }],
  }));

  assert.equal(parsed.details[0]?.hopIndex, null);
  assert.equal(parsed.details[0]?.hopCount, null);
});

test("an explicit endpoint id is not overwritten by a legacy numeric label", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    details: [{
      success: true,
      latencyMs: 11,
      fromHostId: 501,
      hopLabel: "1/1 90->91",
    }],
  }));

  assert.deepEqual(getLinkTestDetailEndpointIds(parsed.details[0]), {
    fromHostId: 501,
    toHostId: 91,
    hopIndex: 0,
    hopCount: 1,
  });
});

test("entry and exit ordinals are not parsed as hop indexes", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    details: [
      { success: true, latencyMs: 11, hopLabel: "入口 2/2 60->70" },
      { success: true, latencyMs: 12, hopLabel: "出口 2/3 60->80" },
    ],
  }));

  assert.equal(getLinkTestDetailEndpointIds(parsed.details[0]).hopIndex, null);
  assert.equal(getLinkTestDetailEndpointIds(parsed.details[1]).hopIndex, null);
});

test("a legacy endpoint alias cannot attach an old result to a planned host id", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    details: [{
      success: true,
      latencyMs: 18,
      routeLabel: "Legacy exit -> Target",
    }],
    totalLatencyMs: 18,
  }));
  const sharedExitMeta = { label: "New exit" };
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      nodeMeta={{
        "Legacy exit": sharedExitMeta,
        "New exit": sharedExitMeta,
      }}
      plannedSegments={[{
        from: "New exit",
        to: "Target",
        fromHostId: 401,
      }]}
    />,
  );

  assert.match(html, /Legacy exit/);
  assert.doesNotMatch(html, /New exit/);
  assert.equal(html.match(/18 ms/g)?.length, 2);
});

test("a result from a shorter topology cannot populate the retained first edge", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    details: [{
      success: true,
      latencyMs: 12,
      routeLabel: "Old A -> Old B",
      fromHostId: 1,
      toHostId: 2,
      hopIndex: 0,
      hopCount: 1,
    }],
    totalLatencyMs: 12,
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      plannedSegments={[
        { from: "Current A", to: "Current B", fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 2 },
        { from: "Current B", to: "Current C", fromHostId: 2, toHostId: 3, hopIndex: 1, hopCount: 2 },
      ]}
    />,
  );

  assert.match(html, /Old A/);
  assert.match(html, /Old B/);
  assert.doesNotMatch(html, /Current A|Current B|Current C/);
});

test("an entry that has not reported remains visible after a partial multi-entry result", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    details: [
      { success: true, latencyMs: 9, routeLabel: "Entry 1 -> IX", fromHostId: 11, toHostId: 20, hopIndex: 0, hopCount: 2 },
      { success: true, latencyMs: 14, routeLabel: "IX -> Exit", fromHostId: 20, toHostId: 30, hopIndex: 1, hopCount: 2 },
    ],
    totalLatencyMs: 23,
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      plannedSegments={[
        { from: "Entry 1", to: "IX", fromHostId: 11, toHostId: 20, hopIndex: 0, hopCount: 2 },
        { from: "Entry 2", to: "IX", fromHostId: 12, toHostId: 20, hopIndex: 0, hopCount: 2 },
        { from: "IX", to: "Exit", fromHostId: 20, toHostId: 30, hopIndex: 1, hopCount: 2 },
      ]}
    />,
  );

  assert.match(html, /Entry 1/);
  assert.match(html, /Entry 2/);
  assert.match(html, /Exit/);
  assert.match(html, /等待探测/);
});

test("current rule details discard an older planned tunnel latency fallback", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    kind: "forward-via-tunnel",
    details: [{
      success: true,
      latencyMs: 5,
      routeLabel: "Exit -> Target",
      fromHostId: 2,
    }],
    totalLatencyMs: 5,
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      fallbackLatencyMs={5}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      ignorePlannedResultsWhenDetailsPresent
      plannedSegments={[
        { from: "Entry", to: "Exit", fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 1, success: true, latencyMs: 77 },
        { from: "Exit", to: "Target", fromHostId: 2 },
      ]}
    />,
  );

  assert.match(html, /Entry/);
  assert.match(html, /Exit/);
  assert.match(html, /Target/);
  assert.doesNotMatch(html, /77 ms/);
  assert.equal(html.match(/5 ms/g)?.length, 2);
});

test("a tunnel timeout marks the missing first segment and never totals only the target segment", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    kind: "forward-via-tunnel",
    message: "隧道整体链路测试失败; 隧道段探测超时",
    tunnelProbeTimedOut: true,
    details: [{
      success: true,
      latencyMs: 39,
      routeLabel: "Exit -> Target",
      fromHostId: 2,
    }],
    totalLatencyMs: null,
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      fallbackLatencyMs={null}
      isSuccess={false}
      isTesting={false}
      mobileStacked={false}
      ignorePlannedResultsWhenDetailsPresent
      plannedSegments={[
        { from: "Entry", to: "Exit", fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 1 },
        { from: "Exit", to: "Target", fromHostId: 2 },
      ]}
    />,
  );

  assert.match(html, /Entry/);
  assert.match(html, /Exit/);
  assert.match(html, /Target/);
  assert.match(html, /超时/);
  assert.doesNotMatch(html, /等待探测|探测中/);
  assert.equal(html.match(/39 ms/g)?.length, 1);
});

test("a tunnel rule keeps the current tunnel segment when it reconciles with the test total", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({
    kind: "forward-via-tunnel",
    details: [{
      success: true,
      latencyMs: 33,
      routeLabel: "GGY Shanghai -> Ali Shanghai",
      fromHostId: 2,
    }],
    totalLatencyMs: 41,
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={parsed}
      fallbackLatencyMs={41}
      isSuccess
      isTesting={false}
      mobileStacked={false}
      ignorePlannedResultsWhenDetailsPresent
      plannedSegments={[
        { from: "Ali Hangzhou", to: "GGY Shanghai", fromHostId: 1, toHostId: 2, hopIndex: 0, hopCount: 1, success: true, latencyMs: 8 },
        { from: "GGY Shanghai", to: "Ali Shanghai", fromHostId: 2 },
      ]}
    />,
  );

  assert.match(html, /Ali Hangzhou/);
  assert.match(html, /GGY Shanghai/);
  assert.match(html, /Ali Shanghai/);
  assert.equal(html.match(/8 ms/g)?.length, 1);
  assert.equal(html.match(/33 ms/g)?.length, 1);
  assert.equal(html.match(/41 ms/g)?.length, 1);
  assert.doesNotMatch(html, /等待探测|探测中/);
});

test("branched pending view keeps parallel relays and exits separate", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({ kind: "tunnel-branched-pending", details: [
    { pending: true, routeLabel: "入口 -> 中转甲", groupKey: "relay-entry-20" },
    { pending: true, routeLabel: "入口 -> 中转乙", groupKey: "relay-entry-21" },
    { pending: true, routeLabel: "中转甲 -> 出口甲", groupKey: "relay-exit-20-30" },
    { pending: true, routeLabel: "中转乙 -> 出口乙", groupKey: "relay-exit-21-40" },
  ] }));
  const html = renderToStaticMarkup(<LinkTestProbeView parsed={parsed} isSuccess={false} isTesting />);
  assert.match(html, /入口分支/); assert.match(html, /出口分支/);
  assert.match(html, /中转甲/); assert.match(html, /中转乙/); assert.match(html, /出口甲/); assert.match(html, /出口乙/);
  assert.doesNotMatch(html, /暂无可用完整路径/);
});

test("multi-hop branch details include each measured exit", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({ kind: "tunnel-branched-summary", totalLatencyMs: 35, details: [
    { success: true, latencyMs: 5, routeLabel: "入口 -> 中转", groupKey: "tunnel-entry-branches" },
    { success: true, latencyMs: 20, routeLabel: "中转 -> 出口甲", groupKey: "tunnel-exit-branches" },
    { success: false, latencyMs: null, routeLabel: "中转 -> 出口乙", groupKey: "tunnel-exit-branches" },
  ] }));
  const html = renderToStaticMarkup(<LinkTestProbeView parsed={parsed} isSuccess isTesting={false} plannedSegments={[{ from: "入口", to: "中转" }, { from: "中转", to: "出口甲" }]} />);
  assert.match(html, /出口甲/);
  assert.match(html, /出口乙/);
});

test("vertical probe timeline renders flags without icon pills and shows offline or blocked states", () => {
  const blocked = parseLinkTestMessage(JSON.stringify({
    details: [{
      success: false,
      latencyMs: null,
      routeLabel: "香港入口 -> 新加坡落地",
      message: "链路阻断",
    }],
  }));
  const html = renderToStaticMarkup(
    <LinkTestProbeView
      parsed={blocked}
      isSuccess={false}
      isTesting={false}
      nodeMeta={{
        "香港入口": { countryCode: "HK", region: "Hong Kong", address: "192.0.2.1", online: false },
        "新加坡落地": { countryCode: "SG", region: "Singapore", address: "198.51.100.2", online: true },
      }}
    />,
  );

  assert.match(html, /max-h-\[56vh\]/);
  assert.match(html, /flagcdn\.com\/24x18\/hk\.png/);
  assert.match(html, /节点离线/);
  assert.match(html, /阻断/);
  assert.doesNotMatch(html, /bg-amber-100|bg-blue-100|bg-emerald-100/);
});

test("multi-entry chain converges once and shows independent entry totals", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({ kind: "forward-chain-hop-summary", totalLatencyMs: 41, details: [
    { success: true, latencyMs: 6, routeLabel: "Po0-999 -> A", fromHostId: 13, toHostId: 1 },
    { success: true, latencyMs: 5, routeLabel: "Po0-1288 -> A", fromHostId: 14, toHostId: 1 },
    { success: true, latencyMs: 2, routeLabel: "A -> HK", fromHostId: 1, toHostId: 2 },
    { success: true, latencyMs: 33, routeLabel: "HK -> SG", fromHostId: 2, toHostId: 3 },
  ] }));
  const html = renderToStaticMarkup(<LinkTestProbeView parsed={parsed} isSuccess isTesting={false} />);
  assert.equal(html.match(/入口节点/g)?.length, 2);
  assert.match(html, /grid-template-columns:repeat\(2, minmax\(0, 1fr\)\)/);
  const mobileStyles = readFileSync(new URL("../index.css", import.meta.url), "utf8");
  assert.match(mobileStyles, /\.link-probe-converged-graph\s*\{\s*width: 100%;\s*min-width: 0 !important;/);
  assert.doesNotMatch(mobileStyles, /\.link-probe-converged-graph > :first-child\s*\{[^}]*grid-template-columns:/);
  assert.match(html, /link-probe-timeline-role/);
  assert.match(html, /M 250 0 C 250 52, 500 40, 500 92/);
  assert.match(html, /M 750 0 C 750 52, 500 40, 500 92/);
  assert.equal(html.match(/data-entry-branch=/g)?.length, 2);
  assert.doesNotMatch(html, /link-probe-flow/, "completed paths do not impersonate an active probe");
  assert.equal(html.match(/中转节点/g)?.length, 2);
  assert.equal(html.match(/落地节点/g)?.length, 1);
  assert.match(html, /Po0-999 路径/);
  assert.match(html, /Po0-1288 路径/);
  assert.match(html, /41 ms/);
  assert.match(html, /40 ms/);
});

test("rule chain convergence keeps one terminal landing for three entrances", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({ kind: "forward-chain-hop-summary", details: [
    ...["Po0-999", "Po0-1288", "Po0-third"].map((name, index) => ({ success: true, latencyMs: index + 3, routeLabel: `${name} -> A` })),
    { success: true, latencyMs: 20, routeLabel: "A -> SG" },
    { success: true, latencyMs: 4, routeLabel: "SG -> Onidel-SG" },
  ] }));
  const html = renderToStaticMarkup(<LinkTestProbeView parsed={parsed} isSuccess isTesting={false} />);
  assert.equal(html.match(/入口节点/g)?.length, 3);
  assert.equal(html.match(/data-entry-branch=/g)?.length, 3);
  assert.match(html, /M 500 0 C 500 52, 500 40, 500 92/);
  assert.equal(html.match(/落地节点/g)?.length, 1);
  assert.match(html, /Po0-third 路径/);
  assert.match(html, /27 ms/);
  assert.match(html, /28 ms/);
  assert.match(html, /29 ms/);
});

test("hovering an entry isolates that branch while a single entry has no hover UI", () => {
  assert.deepEqual(entryBranchHighlightState("po0-999", null), { active: false, dimmed: false });
  assert.deepEqual(entryBranchHighlightState("po0-999", "po0-999"), { active: true, dimmed: false });
  assert.deepEqual(entryBranchHighlightState("po0-1288", "po0-999"), { active: false, dimmed: true });
  const single = parseLinkTestMessage(JSON.stringify({ details: [{ success: true, latencyMs: 8, routeLabel: "Po0-999 -> QHIX" }] }));
  const html = renderToStaticMarkup(<LinkTestProbeView parsed={single} isSuccess isTesting={false} nodeMeta={{ "Po0-999": { address: "42.193.170.239" } }} />);
  assert.doesNotMatch(html, /data-entry-branch/);
  assert.match(html, /点击复制 IP：42\.193\.170\.239/);
  assert.doesNotMatch(html, /link-probe-flow/);
});

test("in-progress real probe animates packets without inventing measured values", () => {
  const html = renderToStaticMarkup(<LinkTestProbeView parsed={parseLinkTestMessage(null)} isSuccess={false} isTesting plannedSegments={[
    { from: "Po0-999", to: "QHIX", fromHostId: 13, toHostId: 1 },
    { from: "Po0-1288", to: "QHIX", fromHostId: 14, toHostId: 1 },
    { from: "QHIX", to: "DataWave-HK", fromHostId: 1, toHostId: 2 },
  ]} />);
  assert.equal(html.match(/data-entry-branch=/g)?.length, 2);
  assert.equal(html.match(/link-probe-flow/g)?.length, 3);
  assert.match(html, /探测中/);
  assert.doesNotMatch(html, /丢包率|抖动|高负载/);
});

test("parses the actual upstream TCP target for topology edge matching", () => {
  const parsed = parseLinkTestMessage(JSON.stringify({ details: [{
    success: true, latencyMs: 42, fromHostId: 2, targetIp: "frontier.lazycat.cv", targetPort: 37360,
  }] }));
  assert.deepEqual(parsed.details[0], {
    success: true, latencyMs: 42, message: null, hopLabel: null, routeLabel: null, method: null,
    pending: false, groupKey: null, groupLabel: null, fromHostId: 2, toHostId: null,
    targetIp: "frontier.lazycat.cv", targetPort: 37360, hopIndex: null, hopCount: null,
  });
});
