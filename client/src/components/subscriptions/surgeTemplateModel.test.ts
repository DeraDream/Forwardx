import assert from "node:assert/strict";
import { test } from "node:test";
import { detectIniClient, iniSection } from "./iniTemplate";
import {
  deleteInlineSurgeRuleSet,
  deleteSurgeGroup,
  editSurgeLine,
  ensureSurgeIdentity,
  encodeSurgeGroup,
  encodeSurgeRule,
  exportSurgeModule,
  groupPolicyReferences,
  inlineRuleSetReferences,
  inlineSurgeRuleSets,
  moduleArgumentDefaults,
  moveSurgeLine,
  parseSurgeGroup,
  parseSurgeRule,
  policyReferences,
  readSurgeModules,
  renameInlineSurgeRuleSet,
  renameSurgeGroup,
  surgeGroupCycles,
  surgeGroups,
  surgeModuleInstallUrl,
  surgeRules,
  surgeRuleFlagOptions,
  surgeRuleTypes,
  validateSurgeEditorTemplate,
  validateSurgeModule,
  writeSurgeModules,
  type SurgeModule,
} from "./surgeTemplateModel";

const profile = `# Surge
[General]
loglevel = notify
[Proxy]
Node = ss,example.com,443,encrypt-method=aes-128-gcm,password=test
Chain = ss,chain.example,443,underlying-proxy=P
[Proxy Group]
# group comment
P = select,DIRECT,unknown-option="a,b"
Nested = select,P,include-other-group="P,Other"
Other = select,DIRECT
Subnet = subnet,default=P,SSID:Home=P,hidden=true
[Rule]
// keep comment
AND,((DOMAIN,example.com),(NETWORK,TCP)),P,no-resolve
# RULE-SET,https://example.com/list,P,update-interval=3600
RULE-SET,LAN,DIRECT
FINAL,P,dns-failed
[Script]
P = type=generic,script-path=https://example.com/P.js
[MITM]
hostname = example.com
`;

test("Surge identity survives renaming a configuration with only shared INI sections", () => {
  const source = "[Proxy Group]\nP=select,DIRECT\n[Rule]\nFINAL,P\n";
  const output = ensureSurgeIdentity(source);
  assert.equal(detectIniClient(output, "custom.conf"), "surge");
  assert.equal(ensureSurgeIdentity(output), output);
});

test("structured group and logical rule codecs retain unknown fields and quoting", () => {
  const group = parseSurgeGroup(
    'P = smart,Node,DIRECT,external-policy-modifier="tfo=true,test-url=https://x",unknown=(a,b)',
    4,
  )!;
  assert.deepEqual(group.members, ["Node", "DIRECT"]);
  assert.equal(
    encodeSurgeGroup(group),
    'P = smart,Node,DIRECT,external-policy-modifier="tfo=true,test-url=https://x",unknown=(a,b)',
  );
  const rule = parseSurgeRule(
    "# AND,((DOMAIN,a),(OR,((DOMAIN,b),(NETWORK,TCP)))),P,no-resolve,future=abc",
    7,
  )!;
  assert.equal(rule.index, 7);
  assert.equal(rule.target, "P");
  assert.equal(rule.disabled, true);
  assert.equal(
    encodeSurgeRule(rule),
    "# AND,((DOMAIN,a),(OR,((DOMAIN,b),(NETWORK,TCP)))),P,no-resolve,future=abc",
  );
  assert.equal(parseSurgeRule("# comment,not,a-rule", 0), null);
});

test("renaming updates rules, disabled rules, subnet mappings, includes and proxy chains only", () => {
  const refs = policyReferences(profile, "P");
  assert.deepEqual(
    refs.map((entry) => entry.items.length),
    [3, 2, 1],
  );
  const output = renameSurgeGroup(profile, "P", "New");
  assert.match(output, /New = select,DIRECT,unknown-option="a,b"/);
  assert.match(output, /Nested = select,New,include-other-group="New,Other"/);
  assert.match(output, /default=New,SSID:Home=New/);
  assert.match(output, /underlying-proxy=New/);
  assert.match(
    output,
    /# RULE-SET,https:\/\/example.com\/list,New,update-interval=3600/,
  );
  assert.match(output, /FINAL,New,dns-failed/);
  assert.equal(
    iniSection(output, "Script").join("\n"),
    iniSection(profile, "Script").join("\n"),
  );
  assert.match(output, /# group comment/);
  assert.throws(() => renameSurgeGroup(profile, "P", "Other"), /已存在/);
  assert.throws(() => renameSurgeGroup(profile, "P", "Bad,Name"), /名称/);
  assert.equal(validateSurgeEditorTemplate(output).valid, true);
});

test("group deletion offers DIRECT replacement or removing associated rules without dangling references", () => {
  const direct = deleteSurgeGroup(profile, "P", true);
  assert.equal(
    surgeGroups(direct).some((group) => group.name === "P"),
    false,
  );
  assert.deepEqual(
    groupPolicyReferences(
      surgeGroups(direct).find((group) => group.name === "Nested")!,
    ),
    ["Other"],
  );
  assert.match(direct, /default=DIRECT,SSID:Home=DIRECT/);
  assert.match(direct, /underlying-proxy=DIRECT/);
  assert.equal(surgeRules(direct).at(-1)?.target, "DIRECT");
  assert.equal(validateSurgeEditorTemplate(direct).valid, true);
  const removed = deleteSurgeGroup(profile, "P", false);
  assert.deepEqual(
    surgeRules(removed).map((rule) => rule.match),
    ["LAN", ""],
  );
  assert.match(removed, /FINAL,DIRECT,dns-failed/);
  assert.equal(validateSurgeEditorTemplate(removed).valid, true);
  assert.match(removed, /\/\/ keep comment/);
  assert.match(removed, /\[Script\]\nP =/);
});

test("cycle and missing-reference checks cover explicit, include-other-group, subnet and proxy-chain references", () => {
  const explicit = "# Surge\n[Proxy Group]\nA=select,B\nB=select,A\n";
  assert.deepEqual(surgeGroupCycles(explicit), [["A", "B", "A"]]);
  assert.equal(validateSurgeEditorTemplate(explicit).valid, false);
  const includes = 'P=select,DIRECT,include-other-group="Nested"';
  assert.equal(
    validateSurgeEditorTemplate(
      profile.replace('P = select,DIRECT,unknown-option="a,b"', includes),
    ).valid,
    false,
  );
  assert.equal(
    validateSurgeEditorTemplate("[Proxy Group]\nA=subnet,default=A\n").valid,
    false,
  );
  assert.equal(
    validateSurgeEditorTemplate(
      "[Proxy]\nN=ss,x,443,underlying-proxy=A\n[Proxy Group]\nA=select,N\n",
    ).valid,
    false,
  );
  assert.equal(
    validateSurgeEditorTemplate("[Proxy Group]\nA=select,Missing\n").valid,
    false,
  );
});

test("line editing, ordering and insertion keep comments and FINAL placement", () => {
  const inserted = editSurgeLine(
    profile,
    "Rule",
    -1,
    "DOMAIN,insert.example,DIRECT",
  );
  assert.equal(surgeRules(inserted).at(-2)?.match, "insert.example");
  assert.equal(surgeRules(inserted).at(-1)?.type, "FINAL");
  const first = surgeRules(inserted)[0];
  const moved = moveSurgeLine(inserted, "Rule", first.index, first.index + 1);
  assert.match(moved, /\/\/ keep comment/);
  assert.deepEqual(iniSection(moved, "MITM"), iniSection(profile, "MITM"));
  assert.equal(moveSurgeLine(profile, "Rule", 999, 0), profile);
  assert.doesNotMatch(
    renameSurgeGroup("# Surge\n[Proxy Group]\nA=select,DIRECT", "A", "B"),
    /\[Rule\]/,
  );
});

const sets = `# Surge
[Proxy Group]
P=select,DIRECT
[Rule]
RULE-SET,Media,P,no-resolve
# RULE-SET,Media,DIRECT,extended-matching
RULE-SET,https://example.com/list,P,update-interval=-1
DOMAIN-SET,https://example.com/domains,DIRECT
FINAL,P
[Ruleset Media]
# keep me
RULE-SET,Streaming
DOMAIN-SUFFIX,example.com
[Ruleset Streaming]
DOMAIN-SUFFIX,stream.example
[Future]
foo=bar
`;

test("independent rule set management supports native inline and external references", () => {
  assert.deepEqual(inlineSurgeRuleSets(sets), ["Media", "Streaming"]);
  assert.equal(inlineRuleSetReferences(sets, "Media").length, 2);
  assert.equal(inlineRuleSetReferences(sets, "Streaming").length, 1);
  const renamed = renameInlineSurgeRuleSet(sets, "Streaming", "Video");
  assert.match(renamed, /\[Ruleset Video\]/);
  assert.match(renamed, /RULE-SET,Video\n/);
  assert.match(renamed, /# keep me/);
  assert.equal(validateSurgeEditorTemplate(renamed).valid, true);
  assert.throws(
    () => renameInlineSurgeRuleSet(sets, "Media", "Streaming"),
    /无效或已存在/,
  );
  const deleted = deleteInlineSurgeRuleSet(sets, "Media");
  assert.equal(inlineRuleSetReferences(deleted, "Media").length, 0);
  assert.deepEqual(inlineSurgeRuleSets(deleted), ["Streaming"]);
  assert.match(deleted, /\[Future\]\nfoo=bar/);
  assert.match(
    deleted,
    /RULE-SET,https:\/\/example.com\/list,P,update-interval=-1/,
  );
});

test("inline cycles, illegal catch-alls, incompatible sources and malformed refresh intervals are rejected", () => {
  assert.equal(
    validateSurgeEditorTemplate(
      sets.replace("DOMAIN-SUFFIX,stream.example", "RULE-SET,Media"),
    ).valid,
    false,
  );
  assert.equal(
    validateSurgeEditorTemplate(
      sets.replace("DOMAIN-SUFFIX,stream.example", "FINAL,DIRECT"),
    ).valid,
    false,
  );
  assert.equal(
    validateSurgeEditorTemplate(
      sets.replace("https://example.com/domains", "https://example.com/list"),
    ).valid,
    false,
  );
  assert.equal(
    validateSurgeEditorTemplate(
      sets.replace("update-interval=-1", "update-interval=NaN"),
    ).valid,
    false,
  );
});

const module: SurgeModule = {
  id: "example",
  name: "Example",
  url: "https://example.com/test.sgmodule?x=1&y=2",
  enabled: true,
  content:
    "#!name=Example\n#!arguments=host:example.com,flag:true\n[MITM]\nhostname = %APPEND% {{{host}}}\n[Script]\nX = type=generic,script-path=https://example.com/a.js,argument={{{flag}}}\n",
  arguments: { host: "custom.example" },
};

test("enabled rules need a FINAL fallback and pre-matching needs a reject policy", () => {
  assert.equal(
    validateSurgeEditorTemplate("# Surge\n[Rule]\nDOMAIN,example.com,DIRECT\n")
      .valid,
    false,
  );
  assert.equal(
    validateSurgeEditorTemplate(
      "# Surge\n[Rule]\nDOMAIN,example.com,DIRECT,pre-matching\nFINAL,DIRECT\n",
    ).valid,
    false,
  );
  assert.equal(
    validateSurgeEditorTemplate(
      "# Surge\n[Rule]\nDOMAIN,example.com,REJECT,pre-matching\nFINAL,DIRECT\n",
    ).valid,
    true,
  );
});

test("Surge module catalogue roundtrips without inventing Loon or Surge profile sections", () => {
  const output = writeSurgeModules(profile, [module]);
  assert.deepEqual(readSurgeModules(output), [module]);
  assert.deepEqual(iniSection(output, "Script"), iniSection(profile, "Script"));
  assert.doesNotMatch(output, /^\[(?:Plugin|Module)\]$/m);
  const changed = writeSurgeModules(output, [{ ...module, enabled: false }]);
  assert.equal(readSurgeModules(changed)[0].enabled, false);
  assert.equal(
    changed
      .split("\n")
      .filter((line) => line.startsWith("# forwardx-surge-modules:")).length,
    1,
  );
  assert.throws(() => readSurgeModules("# forwardx-surge-modules: invalid"));
  assert.throws(() => writeSurgeModules("# forwardx-surge-modules: {}", []));
});

test("inline comments, quoted commas and DNS rule-set references survive renaming", () => {
  const source =
    '# Surge\n[Proxy]\nChain=ss,x,443,underlying-proxy=P // chain note\n[Proxy Group]\nP=select,DIRECT # group note\n[Rule]\nURL-REGEX,"^https://example.com/a,b#x",P // rule note\nFINAL,P ; final note\n[Ruleset Media]\nDOMAIN-SUFFIX,media.example\n[Host]\nRULE-SET:Media = server:system # DNS note\n';
  const next = renameSurgeGroup(source, "P", "New");
  assert.match(next, /New = select,DIRECT # group note/);
  assert.match(next, /New \/\/ rule note/);
  assert.match(next, /New ; final note/);
  assert.match(next, /underlying-proxy=New \/\/ chain note/);
  assert.equal(validateSurgeEditorTemplate(next).valid, true);
  assert.equal(inlineRuleSetReferences(source, "Media").length, 1);
  const renamed = renameInlineSurgeRuleSet(next, "Media", "Video");
  assert.match(renamed, /RULE-SET:Video = server:system # DNS note/);
  assert.doesNotMatch(
    deleteInlineSurgeRuleSet(renamed, "Video"),
    /RULE-SET:Video/,
  );
});

test("structured controls offer Surge-native rule types and type-specific flags, not Loon options", () => {
  assert.ok(surgeRuleTypes.includes("DEST-PORT"));
  assert.ok(surgeRuleTypes.includes("CELLULAR-RADIO"));
  assert.ok(!surgeRuleTypes.includes("PROCESS-PATH"));
  assert.deepEqual(surgeRuleFlagOptions("FINAL"), ["dns-failed"]);
  assert.ok(surgeRuleFlagOptions("PROCESS-NAME").includes("include-children"));
  assert.ok(surgeRuleFlagOptions("SCRIPT").includes("requires-resolve"));
  assert.ok(!surgeRuleFlagOptions("DOMAIN").includes("force-remote-dns"));
});

test("native module parameters, local exports, and percent-encoded installation links", () => {
  assert.deepEqual(moduleArgumentDefaults(module.content), {
    host: "example.com",
    flag: "true",
  });
  const exported = exportSurgeModule(module);
  assert.match(exported, /hostname = %APPEND% custom.example/);
  assert.match(exported, /argument=true/);
  assert.equal(
    decodeURIComponent(surgeModuleInstallUrl(module.url).split("?url=")[1]),
    module.url,
  );
  assert.equal(
    validateSurgeModule("[Proxy Group]\nP=select,DIRECT"),
    "Surge 模块不支持 [Proxy Group] 分段",
  );
  assert.match(validateSurgeModule("[MITM]\nca-p12=invalid"), /CA/);
  assert.match(
    validateSurgeModule(
      "[Script]\nhttp-response ^https://example.com script-path=https://example.com/a.js",
    ),
    /Loon/,
  );
  assert.equal(
    validateSurgeModule(
      "[Script]\nNative = type=http-response,script-path=https://example.com/a.js",
    ),
    "",
  );
  assert.equal(
    validateSurgeModule("[MITM]\nhostname = %APPEND% example.com"),
    "",
  );
});
