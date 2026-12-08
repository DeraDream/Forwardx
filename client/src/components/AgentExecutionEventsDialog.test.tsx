import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentDispatchProgressPanel } from "./AgentExecutionChecksPanel";
import { RuleDeploymentTimeline } from "./RuleDeploymentTimeline";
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

test("the task journal displays actual dispatches, failures, and release in time order", () => {
  const endpoint = { sourcePort: 31001, protocol: "udp", forwardType: "iptables", targetIp: "198.51.100.9", targetPort: 443 };
  const html = renderToStaticMarkup(<RuleDeploymentTimeline deployment={{
    id: 31, startedAt: 1000, savedAt: 1005, supersededAt: null,
    tasks: [
      { id: 1, hostId: 12, hostName: "原中转", sourceId: 22, kind: "retire", endpoint, previous: null, state: "succeeded", earlierStepsOmitted: false,
        steps: [{ kind: "dispatch", at: 1100, order: 1, endpoint }, { kind: "succeeded", at: 1250, order: 3 }, { kind: "released", at: 1250, order: 4 }] },
      { id: 2, hostId: 14, hostName: "新中转", sourceId: 23, kind: "add", endpoint, previous: null, state: "failed", earlierStepsOmitted: false,
        steps: [{ kind: "dispatch", at: 1100, order: 0, endpoint }, { kind: "failed", at: 1280, order: 5, detail: "监听端口已被占用" }] },
      { id: 3, hostId: 16, hostName: "待回报中转", sourceId: 24, kind: "retire", endpoint, previous: null, state: "queued", earlierStepsOmitted: false, steps: [] },
    ],
  }} />);
  assert.match(html, /启动转发链重建.*配置保存完成.*已下发：新增转发规则.*已下发：清理退役规则.*清理退役规则任务完成.*已释放旧规则的端口预留.*新增转发规则任务失败.*监听端口已被占用/);
  assert.match(html, /1 项排队中，等待下发/);
  assert.doesNotMatch(html, /Agent 已开始执行|链路已可达/);
});

test("a finished task list does not claim that retained listeners or the chain were tested", () => {
  const endpoint = { sourcePort: 31001, protocol: "udp", forwardType: "iptables", targetIp: "192.0.2.2", targetPort: 443 };
  const html = renderToStaticMarkup(<RuleDeploymentTimeline deployment={{ id: 32, startedAt: 1000, savedAt: 1001, supersededAt: null, tasks: [
    { id: 1, sourceId: 10, hostId: 2, hostName: "主机二", kind: "add", endpoint, previous: null, state: "succeeded", earlierStepsOmitted: false,
      steps: [{ kind: "dispatch", at: 1002, order: 1, endpoint }, { kind: "succeeded", at: 1003, order: 2, detail: "Agent 沿用已匹配的本机状态，未报告重新执行" }] },
    { id: 2, sourceId: 11, hostId: 3, hostName: "主机三", kind: "retain", endpoint, previous: null, state: "retained", earlierStepsOmitted: false, steps: [] },
  ] }} />);
  assert.match(html, /本次下发任务均已收到成功回报；沿用项未重新验证/);
  assert.match(html, /沿用已匹配的本机状态/);
  assert.match(html, /不代表已运行/);
  assert.doesNotMatch(html, /新增转发规则任务完成/);
  assert.doesNotMatch(html, /链路已可达/);
});

test("dispatch details start expanded only when following a deployment", () => {
  const data = { hosts: [], targets: [], events: [], loading: false, readError: false, truncated: false };
  assert.doesNotMatch(renderToStaticMarkup(<AgentDispatchProgressPanel {...data} />), /<details open/);
  assert.match(renderToStaticMarkup(<AgentDispatchProgressPanel {...data} initiallyOpen />), /<details open=""/);
});
