import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentDispatchProgressPanel } from "./AgentExecutionChecksPanel";
import { followAgentExecution, forwardRuleEventsTarget } from "../lib/agentExecutionEventsView";

test("Agent deployment follow collects only the affected resources in one window", () => {
  const local = forwardRuleEventsTarget("local", 42, "端口转发");
  const chain = forwardRuleEventsTarget("chain", 43, "转发链");
  assert.ok(local && chain);
  assert.deepEqual(followAgentExecution("create", [
    null,
    forwardRuleEventsTarget("tunnel", 44, "隧道"),
    forwardRuleEventsTarget("group", 45, "故障转移组"),
    forwardRuleEventsTarget("local", 46, "停用规则", false),
    local,
    { ...local, name: "重复条目" },
    { ...chain, id: 0 },
    chain,
    { kind: "landing", id: local.id, name: "另一个类型的资源" },
  ]), { follow: "create", targets: [local, chain, { kind: "landing", id: local.id, name: "另一个类型的资源" }] });
  assert.equal(followAgentExecution("rebuild", [null, undefined]), null);
});

test("dispatch details start expanded only when following a deployment", () => {
  const data = { hosts: [], targets: [], events: [], loading: false, readError: false, truncated: false };
  assert.doesNotMatch(renderToStaticMarkup(<AgentDispatchProgressPanel {...data} />), /<details open/);
  assert.match(renderToStaticMarkup(<AgentDispatchProgressPanel {...data} initiallyOpen />), /<details open=""/);
});
