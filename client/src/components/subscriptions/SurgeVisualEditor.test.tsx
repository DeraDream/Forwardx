import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SurgeRuleFields, SurgeVisualEditor } from "./SurgeVisualEditor";
import {
  SurgeInlineRuleSetCard,
  SurgeRuleRow,
  SurgeRuleTableHeader,
} from "./SurgeEditorLists";
import { writeSurgeModules } from "./surgeTemplateModel";

const value =
  "# Surge\n[Proxy Group]\nP=select,DIRECT\n[Rule]\nRULE-SET,Media,P,no-resolve\nDOMAIN,example.com,P\nFINAL,P\n[Ruleset Media]\nDOMAIN-SUFFIX,example.com\n";
const noop = () => {};
const props = { value, onChange: noop, onError: noop, onDirtyChange: noop };

test("Surge group and rule panels expose reference management and real ordering controls", () => {
  const groups = renderToStaticMarkup(
    <SurgeVisualEditor {...props} view="groups" />,
  );
  assert.match(groups, /添加策略组/);
  assert.match(groups, /重命名/);
  assert.match(groups, /拖动策略组 P/);
  assert.match(groups, /引用/);
  const rules = renderToStaticMarkup(
    <SurgeVisualEditor {...props} view="rules" />,
  );
  assert.match(rules, /全量分流规则/);
  assert.match(rules, /启用规则/);
  assert.match(rules, /拖动规则/);
  assert.match(rules, /no-resolve/);
});

test("compact group headers use horizontal icon actions, counts and expand-all controls", () => {
  const markup = renderToStaticMarkup(
    <SurgeVisualEditor {...props} view="groups" />,
  );
  assert.match(markup, /data-testid="surge-group-header"/);
  assert.match(markup, /min-h-14 items-center/);
  assert.match(markup, /全部展开/);
  assert.match(markup, /3 条规则/);
  assert.match(markup, /1 个成员/);
  assert.match(markup, /上移策略组 P/);
  assert.match(markup, /下移策略组 P/);
});

test("rule rows share a fixed column grid, truncate long matches and keep icon operations", () => {
  const markup = renderToStaticMarkup(
    <div role="table">
      <SurgeRuleTableHeader />
      <SurgeRuleRow
        ordinal={1}
        rule={{
          index: 8,
          type: "AND",
          match: "((DOMAIN,example.com),(NETWORK,TCP))",
          target: "P",
          flags: ["no-resolve"],
          disabled: false,
        }}
        onDrag={noop}
        onMove={noop}
        onToggle={noop}
        onEdit={noop}
        onCopy={noop}
        onDelete={noop}
      />
    </div>,
  );
  for (const label of ["规则类型", "匹配载荷", "路由目标", "操作"])
    assert.ok(markup.includes(label));
  assert.match(markup, /title="\(\(DOMAIN,example.com\),\(NETWORK,TCP\)\)"/);
  assert.match(markup, /01/);
  assert.match(markup, /编辑规则 1/);
  assert.match(markup, /复制规则 1/);
  assert.match(markup, /删除规则 1/);
  assert.match(markup, /col-span-3/);
});

test("rule-set cards show the real source, resource type and reference count like Clash", () => {
  const markup = renderToStaticMarkup(
    <SurgeInlineRuleSetCard
      name="Media"
      lines={["RULE-SET,https://example.com/media.list,update-interval=3600"]}
      references={3}
      policies={["P"]}
      onEdit={noop}
      onReferences={noop}
      onRename={noop}
      onDelete={noop}
    />,
  );
  assert.match(markup, /HTTP/);
  assert.match(markup, /https:\/\/example.com\/media.list/);
  assert.match(markup, /3 处引用/);
  assert.match(markup, /编辑规则集 Media/);
  assert.match(markup, /展开规则集 Media/);
});

test("Surge rule set panel is independent and exposes inline content management", () => {
  const markup = renderToStaticMarkup(
    <SurgeVisualEditor {...props} view="ruleSets" />,
  );
  assert.match(markup, /规则集管理/);
  assert.match(markup, /新增内联规则集/);
  assert.match(markup, /编辑内容/);
  assert.match(markup, /添加规则集引用/);
  assert.doesNotMatch(markup, /example.com.*→/);
});

test("Surge rule dialog has structured type, match, policy and native options", () => {
  const markup = renderToStaticMarkup(
    <SurgeRuleFields
      rule={{
        index: -1,
        type: "RULE-SET",
        match: "LAN",
        target: "P",
        flags: ["no-resolve"],
        disabled: false,
      }}
      targets={["DIRECT", "P"]}
      sources={["LAN", "Media"]}
      onChange={noop}
    />,
  );
  assert.match(markup, /aria-label="Surge 规则类型"/);
  assert.match(markup, /aria-label="Surge 规则匹配内容"/);
  assert.match(markup, /aria-label="Surge 规则目标"/);
  assert.match(markup, /value="LAN"/);
  assert.match(markup, /no-resolve/);
  assert.match(markup, /更新间隔/);
});

test("Surge module panel distinguishes the catalogue from client enable state", () => {
  const source = writeSurgeModules(value, [
    {
      id: "one",
      name: "Native Module",
      url: "https://example.com/a.sgmodule",
      content: "#!name=Native Module\n[MITM]\nhostname = %APPEND% example.com",
      enabled: true,
      arguments: {},
    },
  ]);
  const markup = renderToStaticMarkup(
    <SurgeVisualEditor {...props} value={source} view="modules" />,
  );
  assert.match(markup, /模块管理/);
  assert.match(markup, /不代表客户端启用状态/);
  assert.match(markup, /surge:\/\/\/install-module\?url=/);
  assert.match(markup, /导出 .sgmodule/);
  assert.match(markup, /Native Module/);
});
