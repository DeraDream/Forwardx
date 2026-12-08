import assert from "node:assert/strict";
import test from "node:test";
import {
  surgeEditorPreview,
  surgeInlineSetSummary,
  surgeRuleCategory,
} from "./surgeEditorView";
import type { SurgeRule } from "./surgeTemplateModel";

const source = `# Surge
[General]
loglevel=info
[Proxy Group]
P=select,DIRECT
[Rule]
DOMAIN,example.com,P
RULE-SET,Media,P
# DOMAIN-SET,https://example.com/domains,REJECT
FINAL,P
[Ruleset Media]
# keep comment
RULE-SET,https://example.com/media.list,update-interval=3600
[MITM]
hostname=example.com
`;

test("each Surge list previews its native section, not the whole configuration", () => {
  const groups = surgeEditorPreview(source, "groups");
  assert.equal(groups.text, "[Proxy Group]\nP=select,DIRECT");
  assert.deepEqual(groups.sourceLines, [4, 5]);
  const rules = surgeEditorPreview(source, "rules");
  assert.match(rules.text, /^\[Rule\]\n/);
  assert.match(rules.text, /FINAL,P/);
  assert.doesNotMatch(
    rules.text,
    /\[General\]|\[Ruleset|\[Proxy Group\]|\[MITM\]/,
  );
  const sets = surgeEditorPreview(source, "ruleSets");
  assert.match(sets.text, /# DOMAIN-SET,https:\/\/example.com\/domains,REJECT/);
  assert.match(sets.text, /\[Ruleset Media\]/);
  assert.doesNotMatch(sets.text, /DOMAIN,example.com|FINAL,P|\[General\]/);
  assert.equal(
    sets.sourceLines[
      sets.text.split("\n").findIndex((line) => line.includes("media.list"))
    ],
    13,
  );
  assert.equal(surgeEditorPreview(source, "modules").text, source);
});

test("draft preview follows edits before applying while source stays unchanged", () => {
  const draft = source.replace("P=select,DIRECT", "P=select,REJECT");
  assert.match(surgeEditorPreview(draft, "groups").text, /P=select,REJECT/);
  assert.match(source, /P=select,DIRECT/);
  assert.equal(surgeEditorPreview("# empty", "groups").text, "[Proxy Group]");
});

test("rule-set cards expose remote source and refresh metadata without converting native syntax", () => {
  assert.deepEqual(
    surgeInlineSetSummary([
      "# ignored",
      "RULE-SET,https://example.com/list,update-interval=-1 // note",
    ]),
    {
      kind: "HTTP",
      type: "RULE-SET",
      source: "https://example.com/list",
      interval: "-1",
      count: 1,
    },
  );
  assert.equal(
    surgeInlineSetSummary(["DOMAIN-SET,./domains.txt"]).kind,
    "FILE",
  );
  assert.equal(surgeInlineSetSummary(["RULE-SET,LAN"]).kind, "BUILT-IN");
  assert.equal(
    surgeInlineSetSummary(["DOMAIN,example.com", "DOMAIN-SUFFIX,example.org"])
      .kind,
    "INLINE",
  );
});

test("rule categories match Clash-style filters without treating Surge builtins or devices as orphans", () => {
  const rule: SurgeRule = {
    index: 3,
    type: "DOMAIN",
    match: "example.com",
    target: "DIRECT",
    flags: [],
    disabled: false,
  };
  assert.equal(surgeRuleCategory(rule, []), "direct");
  assert.equal(
    surgeRuleCategory({ ...rule, target: "REJECT-DROP" }, []),
    "reject",
  );
  assert.equal(surgeRuleCategory({ ...rule, target: '"P"' }, ["P"]), "group");
  assert.equal(
    surgeRuleCategory({ ...rule, target: "DEVICE:Mac" }, []),
    "group",
  );
  assert.equal(surgeRuleCategory({ ...rule, target: "Missing" }, []), "orphan");
});
