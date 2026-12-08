import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { detectIniClient, isSubscriptionTemplateFor, iniSection, replaceIniSection, renameSurgePolicy, splitIniCSV, validateSurgeTemplate } from "./iniTemplate";

test("Surge and Loon shared sections do not imply the wrong client", () => {
  assert.equal(detectIniClient("[Script]\n[MITM]\n", "surge.conf"), "surge");
  assert.equal(detectIniClient("[Proxy Group]\n", "loon.conf"), "loon");
  assert.equal(detectIniClient("# Surge\n[Proxy Group]\n", "custom.conf"), "surge");
  assert.equal(detectIniClient("[Remote Rule]\n", "surge.conf"), "loon");
  assert.equal(detectIniClient("[URL Rewrite]\n", "custom.conf"), "surge");
  assert.equal(detectIniClient("policy_groups: []\n"), null);
});

test("subscription wizard offers only templates compatible with the chosen client", () => {
  const text = "[Proxy Group]\nP = select,DIRECT\n";
  assert.equal(isSubscriptionTemplateFor(text, "surge", "surge.conf"), true);
  assert.equal(isSubscriptionTemplateFor(text, "loon", "surge.conf"), false);
  assert.equal(isSubscriptionTemplateFor(text, "surge", "loon.conf"), false);
  assert.equal(isSubscriptionTemplateFor("policy_groups: []\nproxies: []", "clash", "a.yaml"), false);
  assert.equal(isSubscriptionTemplateFor("proxy-groups: []", "clash", "a.yaml"), true);
});

test("native edit preserves comments, script, MITM, unknown sections and ordering", () => {
  const source = "# Surge\n[General]\nloglevel = notify\n[Proxy Group]\n# group\nP = smart,DIRECT,unknown=true\n[Script]\nhello = type=cron,script-path=https://example.com/a.js\n[MITM]\nhostname = example.com\n[Future]\nfoo=bar\n";
  assert.deepEqual(iniSection(source, "Proxy Group"), ["# group", "P = smart,DIRECT,unknown=true"]);
  const changed = replaceIniSection(source, "Proxy Group", ["# group", "P = subnet,DIRECT,unknown=true"]);
  assert.equal(changed, source.replace("smart", "subnet"));
});

test("Surge logical rules and URL rule sets validate without Loon tags", () => {
  const source = "# Surge\n[Proxy Group]\nP = select,DIRECT\n[Rule]\nAND,((DOMAIN,example.com),(NETWORK,TCP)),P\nRULE-SET,https://example.com/rules.list,P,no-resolve\nDOMAIN-SET,https://example.com/domains.txt,DIRECT\nFINAL,P,dns-failed\n";
  assert.equal(validateSurgeTemplate(source).valid, true);
  assert.equal(validateSurgeTemplate(source.replace("FINAL,P,", "FINAL,Missing,")).valid, false);
  assert.equal(validateSurgeTemplate(source + "[Rule]\n").valid, false);
  assert.deepEqual(splitIniCSV('P,"HK, A",policy-regex-filter=(HK|JP),url=https://x'), ["P", '"HK, A"', "policy-regex-filter=(HK|JP)", "url=https://x"]);
});

test("renaming preserves Surge rule flags and updates nested group references", () => {
  const source = "# Surge\n[Proxy Group]\nP = select,DIRECT\nNested = select,P,DIRECT\n[Rule]\nIP-CIDR,10.0.0.0/8,P,no-resolve\n# FINAL,P\n[Script]\nP = do-not-change\n";
  const next = renameSurgePolicy(source, "P", "New");
  assert.match(next, /Nested = select,New,DIRECT/);
  assert.match(next, /IP-CIDR,10.0.0.0\/8,New,no-resolve/);
  assert.match(next, /# FINAL,New/);
  assert.match(next, /P = do-not-change/);
});

test("built-in Surge template is recognized and valid", () => {
  const template = readFileSync("services/sublinkx/template/surge.conf", "utf8");
  assert.equal(detectIniClient(template), "surge");
  assert.equal(validateSurgeTemplate(template).valid, true);
});
