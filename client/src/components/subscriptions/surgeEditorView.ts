import { splitIniCSV, splitIniComment } from "./iniTemplate";
import { unquote, type SurgeRule } from "./surgeTemplateModel";

export type SurgeEditorView = "groups" | "rules" | "ruleSets" | "modules";
export type SurgeRuleCategory = "all" | "direct" | "reject" | "orphan";

export function surgeRuleCategory(rule: SurgeRule, targets: string[]) {
  const target = unquote(rule.target);
  if (target === "DIRECT") return "direct";
  if (/^REJECT(?:-|$)/.test(target)) return "reject";
  return targets.includes(target) || target.startsWith("DEVICE:")
    ? "group"
    : "orphan";
}

/** Keep a source-line map so an INI edit can focus its section-only preview. */
export function surgeEditorPreview(source: string, view: SurgeEditorView) {
  const lines = source.replace(/\r/g, "").split("\n");
  const output: string[] = [];
  const sourceLines: number[] = [];
  let section = "";
  lines.forEach((line, index) => {
    const heading = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (heading) section = heading[1].trim().toLowerCase();
    let include =
      view === "modules" ||
      (view === "groups"
        ? section === "proxy group"
        : view === "rules"
          ? section === "rule"
          : /^ruleset\s/.test(section));
    if (view === "ruleSets" && section === "rule") {
      const raw = splitIniComment(line.replace(/^\s*[#;]\s*/, "")).content;
      include =
        !!heading ||
        ["RULE-SET", "DOMAIN-SET"].includes(splitIniCSV(raw)[0]?.toUpperCase());
    }
    if (include) {
      output.push(line);
      sourceLines.push(index + 1);
    }
  });
  const placeholder =
    view === "groups"
      ? "[Proxy Group]"
      : view === "rules"
        ? "[Rule]"
        : "# 暂无规则集配置";
  return { text: output.join("\n") || placeholder, sourceLines };
}

export function surgeInlineSetSummary(lines: string[]) {
  const entries = lines.filter(
    (line) => line.trim() && !/^\s*(?:[#;]|\/\/)/.test(line),
  );
  const parts =
    entries.length === 1
      ? splitIniCSV(splitIniComment(entries[0]).content)
      : [];
  const external =
    ["RULE-SET", "DOMAIN-SET"].includes(parts[0]?.toUpperCase()) && !!parts[1];
  const source = external ? parts[1] : "";
  return {
    kind: external
      ? /^https?:\/\//i.test(source)
        ? "HTTP"
        : ["LAN", "SYSTEM"].includes(source)
          ? "BUILT-IN"
          : "FILE"
      : "INLINE",
    type: external ? parts[0].toUpperCase() : "RULE-SET",
    source,
    interval:
      external && /^https?:\/\//i.test(source)
        ? parts
            .slice(2)
            .find((part) => /^update-interval=/.test(part))
            ?.split("=")[1] || "86400"
        : "",
    count: entries.length,
  };
}
