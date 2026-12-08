import {
  iniSection,
  replaceIniSection,
  splitIniCSV,
  splitIniComment,
  validateSurgeTemplate,
} from "./iniTemplate";

// Persist the dialect in content so renaming a .conf file cannot turn Surge into Loon.
export const ensureSurgeIdentity = (text: string) =>
  /^\s*#\s*Surge(?:\s|$)/im.test(text) ? text : `# Surge\n${text}`;

export const surgeBuiltIns = [
  "DIRECT",
  "REJECT",
  "REJECT-DROP",
  "REJECT-TINYGIF",
];
export const surgeRuleTypes = [
  "DOMAIN",
  "DOMAIN-SUFFIX",
  "DOMAIN-KEYWORD",
  "DOMAIN-WILDCARD",
  "IP-CIDR",
  "IP-CIDR6",
  "IP-ASN",
  "GEOIP",
  "USER-AGENT",
  "URL-REGEX",
  "PROCESS-NAME",
  "DEST-PORT",
  "SRC-PORT",
  "SRC-IP",
  "IN-PORT",
  "SUBNET",
  "DEVICE-NAME",
  "PROTOCOL",
  "HOSTNAME-TYPE",
  "CELLULAR-RADIO",
  "CELLULAR-CARRIER",
  "MAC-ADDRESS",
  "RULE-SET",
  "DOMAIN-SET",
  "SCRIPT",
  "AND",
  "OR",
  "NOT",
  "FINAL",
];
export type SurgeRule = {
  index: number;
  type: string;
  match: string;
  target: string;
  flags: string[];
  disabled: boolean;
  comment?: string;
};
export function surgeRuleFlagOptions(type: string): string[] {
  const flags: string[] = [];
  if (
    [
      "IP-CIDR",
      "IP-CIDR6",
      "GEOIP",
      "IP-ASN",
      "RULE-SET",
      "DOMAIN-SET",
    ].includes(type)
  )
    flags.push("no-resolve");
  if (
    [
      "DOMAIN",
      "DOMAIN-SUFFIX",
      "DOMAIN-KEYWORD",
      "DOMAIN-WILDCARD",
      "URL-REGEX",
      "RULE-SET",
      "DOMAIN-SET",
    ].includes(type)
  )
    flags.push("extended-matching");
  if (
    [
      "DOMAIN",
      "DOMAIN-SUFFIX",
      "DOMAIN-KEYWORD",
      "DOMAIN-WILDCARD",
      "IP-CIDR",
      "IP-CIDR6",
      "GEOIP",
      "IP-ASN",
      "SRC-IP",
      "DEST-PORT",
      "SRC-PORT",
      "SUBNET",
      "CELLULAR-CARRIER",
      "CELLULAR-RADIO",
      "AND",
      "OR",
      "NOT",
      "RULE-SET",
      "DOMAIN-SET",
    ].includes(type)
  )
    flags.push("pre-matching");
  if (type === "FINAL") flags.push("dns-failed");
  if (type === "PROCESS-NAME") flags.push("include-children");
  if (type === "SCRIPT") flags.push("requires-resolve");
  return flags;
}

export type SurgeGroup = {
  index: number;
  name: string;
  type: string;
  members: string[];
  parameters: string[];
  comment?: string;
};
export const unquote = (value: string) => value.replace(/^(["'])(.*)\1$/, "$2");
const active = (line: string) =>
  !!line.trim() && !/^\s*(?:[#;]|\/\/)/.test(line);
const pair = (value: string): [string, string] => {
  const equal = value.indexOf("=");
  return equal < 0
    ? [value.trim(), ""]
    : [value.slice(0, equal).trim(), value.slice(equal + 1).trim()];
};
export function parseSurgeGroup(
  line: string,
  index: number,
): SurgeGroup | null {
  if (!active(line) || !line.includes("=")) return null;
  const { content, comment } = splitIniComment(line);
  const [name, raw] = pair(content);
  const [type, ...items] = splitIniCSV(raw);
  return {
    index,
    name,
    type,
    members: items.filter((item) => item && !item.includes("=")),
    parameters: items.filter((item) => item.includes("=")),
    comment,
  };
}
export const encodeSurgeGroup = (group: SurgeGroup) =>
  `${group.name} = ${[group.type, ...group.members, ...group.parameters].join(",")}${group.comment ? ` ${group.comment}` : ""}`;
export function surgeGroups(text: string): SurgeGroup[] {
  return iniSection(text, "Proxy Group").flatMap((line, index) => {
    const group = parseSurgeGroup(line, index);
    return group ? [group] : [];
  });
}
export function parseSurgeRule(line: string, index: number): SurgeRule | null {
  const disabled = /^\s*[#;]/.test(line);
  const raw = line.replace(/^\s*[#;]\s*/, "").trim();
  if (!raw || raw.startsWith("//")) return null;
  const { content, comment } = splitIniComment(raw);
  const parts = splitIniCSV(content);
  const type = parts[0]?.toUpperCase();
  if (!type || (disabled && !surgeRuleTypes.includes(type))) return null;
  if (parts.length < (type === "FINAL" ? 2 : 3)) return null;
  return {
    index,
    type,
    match: type === "FINAL" ? "" : parts[1],
    target: parts[type === "FINAL" ? 1 : 2],
    flags: parts.slice(type === "FINAL" ? 2 : 3),
    disabled,
    comment,
  };
}
export const encodeSurgeRule = (rule: SurgeRule) =>
  `${rule.disabled ? "# " : ""}${[rule.type, ...(rule.type === "FINAL" ? [] : [rule.match]), rule.target, ...rule.flags].join(",")}${rule.comment ? ` ${rule.comment}` : ""}`;
export function surgeRules(text: string): SurgeRule[] {
  return iniSection(text, "Rule").flatMap((line, index) => {
    const rule = parseSurgeRule(line, index);
    return rule ? [rule] : [];
  });
}
export function surgeTargets(text: string): string[] {
  return [
    ...new Set([
      ...surgeBuiltIns,
      ...surgeGroups(text).map((group) => group.name),
      ...iniSection(text, "Proxy")
        .filter(active)
        .map((line) => pair(line)[0]),
    ]),
  ];
}
export function editSurgeLine(
  text: string,
  section: string,
  index: number,
  line: string | null,
): string {
  const lines = iniSection(text, section);
  if (line === null) lines.splice(index, 1);
  else if (index < 0) {
    // Keep catch-all rules last when inserting new matches.
    const final =
      section === "Rule"
        ? lines.findIndex((item) => /^\s*FINAL\s*,/i.test(item))
        : -1;
    lines.splice(final >= 0 ? final : lines.length, 0, line);
  } else lines[index] = line;
  return replaceIniSection(text, section, lines);
}
export function moveSurgeLine(
  text: string,
  section: string,
  from: number,
  to: number,
): string {
  const lines = iniSection(text, section);
  if (from < 0 || to < 0 || from >= lines.length || to >= lines.length)
    return text;
  lines.splice(to, 0, lines.splice(from, 1)[0]);
  return replaceIniSection(text, section, lines);
}
function subnetParameter(group: SurgeGroup, key: string): boolean {
  return (
    ["subnet", "ssid"].includes(group.type) &&
    !["hidden", "icon-url", "category"].includes(key.toLowerCase())
  );
}
export function groupPolicyReferences(group: SurgeGroup): string[] {
  return [
    ...group.members.map(unquote),
    ...group.parameters.flatMap((parameter) => {
      const [key, value] = pair(parameter);
      if (key.toLowerCase() === "include-other-group")
        return splitIniCSV(unquote(value)).map(unquote);
      return subnetParameter(group, key) ||
        key.toLowerCase() === "underlying-proxy"
        ? [unquote(value)]
        : [];
    }),
  ];
}
function mapGroupReferences(
  group: SurgeGroup,
  previous: string,
  next: string | null,
): SurgeGroup {
  return {
    ...group,
    members: group.members.flatMap((member) =>
      unquote(member) !== previous ? [member] : next ? [next] : [],
    ),
    parameters: group.parameters.flatMap((parameter) => {
      const [key, value] = pair(parameter);
      if (key.toLowerCase() === "include-other-group") {
        const names = splitIniCSV(unquote(value));
        if (!names.includes(previous)) return [parameter];
        const mapped = names.flatMap((name) =>
          name === previous ? (next ? [next] : []) : [name],
        );
        return mapped.length ? [`${key}="${mapped.join(",")}"`] : [];
      }
      return (subnetParameter(group, key) ||
        key.toLowerCase() === "underlying-proxy") &&
        unquote(value) === previous
        ? [`${key}=${next || "DIRECT"}`]
        : [parameter];
    }),
  };
}
function proxyReferences(line: string): string[] {
  if (!active(line) || !line.includes("=")) return [];
  return splitIniCSV(pair(splitIniComment(line).content)[1]).flatMap((item) => {
    const [key, value] = pair(item);
    return key.toLowerCase() === "underlying-proxy" ? [unquote(value)] : [];
  });
}
function mapProxyReferences(
  text: string,
  previous: string,
  next: string,
): string {
  const lines = iniSection(text, "Proxy");
  if (!lines.length) return text;
  return replaceIniSection(
    text,
    "Proxy",
    lines.map((line) => {
      if (!proxyReferences(line).includes(previous)) return line;
      const { content, comment } = splitIniComment(line);
      const [name, raw] = pair(content);
      return `${name} = ${splitIniCSV(raw)
        .map((item) => {
          const [key, value] = pair(item);
          return key.toLowerCase() === "underlying-proxy" &&
            unquote(value) === previous
            ? `${key}=${next}`
            : item;
        })
        .join(",")}${comment ? ` ${comment}` : ""}`;
    }),
  );
}
export function policyReferences(text: string, name: string) {
  return [
    {
      label: "流量规则（含停用规则）",
      items: surgeRules(text)
        .filter((rule) => unquote(rule.target) === name)
        .map((rule) => ({
          primary: encodeSurgeRule(rule),
          index: rule.index,
          section: "Rule",
        })),
    },
    {
      label: "嵌套策略组 / 包含组 / 子网映射",
      items: surgeGroups(text)
        .filter((group) => groupPolicyReferences(group).includes(name))
        .map((group) => ({
          primary: group.name,
          index: group.index,
          section: "Proxy Group",
        })),
    },
    {
      label: "节点代理链（underlying-proxy）",
      items: iniSection(text, "Proxy").flatMap((line, index) =>
        proxyReferences(line).includes(name)
          ? [{ primary: line, index, section: "Proxy" }]
          : [],
      ),
    },
  ];
}
export function renameSurgeGroup(
  text: string,
  previous: string,
  next: string,
): string {
  if (!next.trim() || /[=,\r\n]/.test(next))
    throw new Error("策略组名称不能为空或包含逗号、等号、换行");
  if (previous !== next && surgeTargets(text).includes(next))
    throw new Error("策略名称已存在");
  let output = replaceIniSection(
    text,
    "Proxy Group",
    iniSection(text, "Proxy Group").map((line, index) => {
      const group = parseSurgeGroup(line, index);
      if (!group) return line;
      const changed = mapGroupReferences(group, previous, next);
      if (group.name === previous) changed.name = next;
      return group.name === previous ||
        groupPolicyReferences(group).includes(previous)
        ? encodeSurgeGroup(changed)
        : line;
    }),
  );
  if (iniSection(output, "Rule").length)
    output = replaceIniSection(
      output,
      "Rule",
      iniSection(output, "Rule").map((line, index) => {
        const rule = parseSurgeRule(line, index);
        return rule && unquote(rule.target) === previous
          ? encodeSurgeRule({ ...rule, target: next })
          : line;
      }),
    );
  return mapProxyReferences(output, previous, next);
}
export function deleteSurgeGroup(
  text: string,
  name: string,
  direct: boolean,
): string {
  const groups = iniSection(text, "Proxy Group").flatMap((line, index) => {
    const group = parseSurgeGroup(line, index);
    if (!group) return [line];
    if (group.name === name) return [];
    return [
      groupPolicyReferences(group).includes(name)
        ? encodeSurgeGroup(mapGroupReferences(group, name, null))
        : line,
    ];
  });
  let output = replaceIniSection(text, "Proxy Group", groups);
  if (iniSection(output, "Rule").length)
    output = replaceIniSection(
      output,
      "Rule",
      iniSection(output, "Rule").flatMap((line, index) => {
        const rule = parseSurgeRule(line, index);
        return rule && unquote(rule.target) === name
          ? direct || rule.type === "FINAL"
            ? [encodeSurgeRule({ ...rule, target: "DIRECT" })]
            : []
          : [line];
      }),
    );
  return mapProxyReferences(output, name, "DIRECT");
}
export function findReferenceCycles(graph: Map<string, string[]>): string[][] {
  const visited = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const visit = (name: string) => {
    const index = stack.indexOf(name);
    if (index >= 0) {
      cycles.push([...stack.slice(index), name]);
      return;
    }
    if (visited.has(name)) return;
    stack.push(name);
    for (const target of graph.get(name) || [])
      if (graph.has(target)) visit(target);
    stack.pop();
    visited.add(name);
  };
  for (const name of graph.keys()) visit(name);
  return cycles;
}
export const surgeGroupCycles = (text: string) =>
  findReferenceCycles(
    new Map([
      ...surgeGroups(text).map((group): [string, string[]] => [
        group.name,
        groupPolicyReferences(group),
      ]),
      ...iniSection(text, "Proxy")
        .filter(active)
        .map((line): [string, string[]] => [
          pair(line)[0],
          proxyReferences(line),
        ]),
    ]),
  );
export function inlineSurgeRuleSets(text: string): string[] {
  return [...text.matchAll(/^\s*\[Ruleset\s+([^\]\r\n]+)\]\s*$/gim)].map(
    (match) => match[1].trim(),
  );
}
export const surgeRuleSetRules = (text: string) =>
  surgeRules(text).filter((rule) =>
    ["RULE-SET", "DOMAIN-SET"].includes(rule.type),
  );
export function renameInlineSurgeRuleSet(
  text: string,
  previous: string,
  next: string,
): string {
  if (
    !next.trim() ||
    /[\[\],\r\n]/.test(next) ||
    ["LAN", "SYSTEM"].includes(next.toUpperCase()) ||
    (previous !== next && inlineSurgeRuleSets(text).includes(next))
  )
    throw new Error("规则集名称无效或已存在");
  let section = "";
  return text
    .split("\n")
    .map((line) => {
      const heading = line.match(/^\s*\[([^\]]+)\]\s*$/);
      if (heading) {
        section = heading[1].trim();
        return section.toLowerCase() === `ruleset ${previous}`.toLowerCase()
          ? `[Ruleset ${next}]`
          : line;
      }
      const prefix = line.match(/^\s*(?:[#;]\s*)?/)?.[0] || "";
      if (section.toLowerCase() === "host") {
        const [key] = pair(line.slice(prefix.length));
        return key === `RULE-SET:${previous}`
          ? line.replace(`RULE-SET:${previous}`, `RULE-SET:${next}`)
          : line;
      }
      if (section.toLowerCase() !== "rule" && !/^ruleset\s/i.test(section))
        return line;
      const { content, comment } = splitIniComment(line.slice(prefix.length));
      const parts = splitIniCSV(content);
      if (parts[0]?.toUpperCase() === "RULE-SET" && parts[1] === previous) {
        parts[1] = next;
        return prefix + parts.join(",") + (comment ? ` ${comment}` : "");
      }
      return line;
    })
    .join("\n");
}
export function inlineRuleSetReferences(text: string, name: string) {
  const sections = [
    "Rule",
    "Host",
    ...inlineSurgeRuleSets(text).map((set) => `Ruleset ${set}`),
  ];
  return sections.flatMap((section) =>
    iniSection(text, section).flatMap((line, index) => {
      const raw = splitIniComment(line.replace(/^\s*[#;]\s*/, "")).content;
      const parts = splitIniCSV(raw);
      return (
        section === "Host"
          ? pair(raw)[0] === `RULE-SET:${name}`
          : parts[0]?.toUpperCase() === "RULE-SET" && parts[1] === name
      )
        ? [{ section, index, primary: line }]
        : [];
    }),
  );
}
export function deleteInlineSurgeRuleSet(text: string, name: string): string {
  let output = text;
  for (const section of [
    "Rule",
    "Host",
    ...inlineSurgeRuleSets(text).map((set) => `Ruleset ${set}`),
  ]) {
    if (!iniSection(output, section).length) continue;
    output = replaceIniSection(
      output,
      section,
      iniSection(output, section).filter((line) => {
        const raw = splitIniComment(line.replace(/^\s*[#;]\s*/, "")).content;
        if (section === "Host") return pair(raw)[0] !== `RULE-SET:${name}`;
        const parts = splitIniCSV(raw);
        return !(parts[0]?.toUpperCase() === "RULE-SET" && parts[1] === name);
      }),
    );
  }
  let removing = false;
  return output
    .split("\n")
    .filter((line) => {
      const heading = line.match(/^\s*\[([^\]]+)\]\s*$/);
      if (heading)
        removing =
          heading[1].trim().toLowerCase() === `ruleset ${name}`.toLowerCase();
      return !removing;
    })
    .join("\n");
}
export function validateSurgeEditorTemplate(text: string) {
  const base = validateSurgeTemplate(text);
  if (!base.valid) return base;
  const fail = (message: string) => ({ valid: false, message });
  const enabledRules = surgeRules(text).filter((rule) => !rule.disabled);
  if (enabledRules.length && enabledRules.at(-1)?.type !== "FINAL")
    return fail("Surge 分流规则必须以启用的 FINAL 结束");
  for (const rule of enabledRules)
    if (
      rule.flags.includes("pre-matching") &&
      !unquote(rule.target).startsWith("REJECT")
    )
      return fail("pre-matching 规则必须使用 REJECT 系列目标");
  const targets = new Set(surgeTargets(text));
  const groups = surgeGroups(text);
  const groupNames = new Set(groups.map((group) => group.name));
  const proxyNames = new Set(
    iniSection(text, "Proxy")
      .filter(active)
      .map((line) => pair(line)[0]),
  );
  for (const line of iniSection(text, "Proxy"))
    for (const name of proxyReferences(line)) {
      if (!targets.has(name) && !name.startsWith("DEVICE:"))
        return fail(`代理链引用不存在的策略「${name}」`);
    }
  for (const group of groups) {
    if (proxyNames.has(group.name))
      return fail(`策略组名称「${group.name}」与节点名称冲突`);
    for (const parameter of group.parameters) {
      const [key, value] = pair(parameter);
      if (
        key.toLowerCase() === "include-other-group" &&
        splitIniCSV(unquote(value)).some((name) => !groupNames.has(name))
      )
        return fail(
          `策略组「${group.name}」的 include-other-group 必须引用已有策略组`,
        );
    }
    if (surgeBuiltIns.includes(group.name))
      return fail(`策略组名称「${group.name}」与内置动作冲突`);
    for (const name of groupPolicyReferences(group))
      if (!targets.has(name) && !name.startsWith("DEVICE:"))
        return fail(`Surge 策略组「${group.name}」引用不存在的策略「${name}」`);
    if (
      ["subnet", "ssid"].includes(group.type) &&
      !group.parameters.some((item) => /^default\s*=/i.test(item))
    )
      return fail(`子网组「${group.name}」需要 default 策略`);
  }
  const cycles = surgeGroupCycles(text);
  if (cycles.length) return fail(`策略组循环引用：${cycles[0].join(" → ")}`);
  const sets = inlineSurgeRuleSets(text);
  const graph = new Map(
    sets.map((name) => [
      name,
      iniSection(text, `Ruleset ${name}`)
        .filter(active)
        .flatMap((line) => {
          const parts = splitIniCSV(splitIniComment(line).content);
          return parts[0]?.toUpperCase() === "RULE-SET" ? [parts[1]] : [];
        }),
    ]),
  );
  const setCycles = findReferenceCycles(graph);
  if (setCycles.length)
    return fail(`内联规则集循环引用：${setCycles[0].join(" → ")}`);
  for (const name of sets) {
    if (
      iniSection(text, `Ruleset ${name}`)
        .filter(active)
        .some(
          (line) =>
            /^FINAL\s*,/i.test(line) ||
            splitIniCSV(splitIniComment(line).content).includes("pre-matching"),
        )
    )
      return fail(`内联规则集「${name}」不允许 FINAL 或 pre-matching`);
  }
  const sources = new Map<string, string>();
  for (const rule of surgeRuleSetRules(text).filter((rule) => !rule.disabled)) {
    if (sources.has(rule.match) && sources.get(rule.match) !== rule.type)
      return fail("同一资源不能同时用作 RULE-SET 和 DOMAIN-SET");
    sources.set(rule.match, rule.type);
    const interval = rule.flags.find((flag) =>
      flag.startsWith("update-interval="),
    );
    if (interval && !/^-?\d+$/.test(interval.split("=")[1]))
      return fail("规则集更新间隔必须是整数秒");
  }
  return base;
}

// Surge modules are independently installed in the client, NOT a Loon [Plugin]
// or an invented [Module] section. The panel catalogue travels as inert comments.
const modulePrefix = "# forwardx-surge-modules: ";
export type SurgeModule = {
  id: string;
  name: string;
  url: string;
  content: string;
  enabled: boolean;
  arguments: Record<string, string>;
};
export function readSurgeModules(text: string): SurgeModule[] {
  const row = text.split("\n").find((line) => line.startsWith(modulePrefix));
  if (!row) return [];
  const parsed: unknown = JSON.parse(row.slice(modulePrefix.length));
  if (
    !Array.isArray(parsed) ||
    parsed.some(
      (item) =>
        !item ||
        typeof item !== "object" ||
        typeof item.id !== "string" ||
        typeof item.content !== "string" ||
        typeof item.url !== "string" ||
        typeof item.name !== "string" ||
        typeof item.enabled !== "boolean" ||
        !item.arguments ||
        typeof item.arguments !== "object" ||
        Array.isArray(item.arguments) ||
        Object.values(item.arguments).some(
          (value) => typeof value !== "string",
        ),
    )
  )
    throw new Error("Surge 模块目录数据无效，请先修复代码中的模块目录注释");
  return parsed as SurgeModule[];
}
export function writeSurgeModules(
  text: string,
  modules: SurgeModule[],
): string {
  readSurgeModules(text); // Never silently overwrite malformed metadata.
  const line = modulePrefix + JSON.stringify(modules);
  const rows = text.split("\n");
  const index = rows.findIndex((row) => row.startsWith(modulePrefix));
  if (index >= 0) rows[index] = line;
  else rows.unshift(line);
  return rows.join("\n");
}
export function moduleArgumentDefaults(
  content: string,
): Record<string, string> {
  const raw = content.match(/^#!arguments=(.*)$/m)?.[1];
  return Object.fromEntries(
    raw
      ? splitIniCSV(raw).map((item) => {
          const colon = item.indexOf(":");
          return colon < 0
            ? [item.trim(), ""]
            : [item.slice(0, colon).trim(), item.slice(colon + 1).trim()];
        })
      : [],
  );
}
export function validateSurgeModule(content: string): string {
  const sections = [...content.matchAll(/^\s*\[([^\]]+)\]\s*$/gm)].map(
    (match) => match[1].trim(),
  );
  if (!sections.length) return "模块需要至少一个 INI 分段";
  for (const line of iniSection(content, "Script").filter(active)) {
    if (
      /^(?:http-request|http-response|cron|generic|network-changed)\s/i.test(
        line.trim(),
      ) ||
      !/^[^=]+\s*=/.test(line) ||
      !/\bscript-path\s*=/i.test(line)
    )
      return "Surge 模块需要命名的 [Script] 条目，不能使用 Loon 脚本语法";
  }
  if (
    Object.keys(moduleArgumentDefaults(content)).some(
      (name) => !/^[A-Za-z0-9_]+$/.test(name),
    )
  )
    return "Surge 参数名只能包含字母、数字和下划线";
  const allowed =
    /^(?:General|MITM|Ponte|DHCP|MTProto|Snell Server|Rule|Script|URL Rewrite|Header Rewrite|Body Rewrite|Map Local|Host|IP Rewrite|SSID Setting|Panel|(?:WireGuard|Tailscale|Ruleset) .+)$/i;
  const invalid = sections.find((section) => !allowed.test(section));
  if (invalid) return `Surge 模块不支持 [${invalid}] 分段`;
  if (
    iniSection(content, "MITM").some((line) =>
      /^\s*ca-(?:p12|passphrase)\s*=/i.test(line),
    )
  )
    return "Surge 模块不能修改 MITM CA 证书";
  return "";
}
export function exportSurgeModule(module: SurgeModule): string {
  const error = validateSurgeModule(module.content);
  if (error) throw new Error(error);
  const args = {
    ...moduleArgumentDefaults(module.content),
    ...module.arguments,
  };
  return module.content.replace(
    /\{\{\{([a-zA-Z0-9_]+)\}\}\}/g,
    (original, name: string) =>
      Object.hasOwn(args, name) ? args[name] : original,
  );
}
export const surgeModuleInstallUrl = (url: string) =>
  `surge:///install-module?url=${encodeURIComponent(url)}`;
