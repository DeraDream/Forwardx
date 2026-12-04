import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { NodeSourceLink } from "./NodeSourceLink";
import { Router } from "wouter";

test("generated node links to the exact forwarding rule, including its chain label", () => {
  const markup = renderToStaticMarkup(<Router ssrPath="/subscription-center"><NodeSourceLink node={{ ForwardRuleID: 42, ForwardRuleKind: "chain", ForwardRuleName: "香港规则", ForwardGroupName: "港日链" }} /></Router>);
  assert.match(markup, /href="\/rules\?focusRule=42"/);
  assert.match(markup, /转发链 · 港日链 \/ 香港规则/);
});

test("manual nodes have no fabricated forwarding association", () => {
  const markup = renderToStaticMarkup(<NodeSourceLink node={{}} />);
  assert.match(markup, /手动添加/); assert.doesNotMatch(markup, /href=/);
});
