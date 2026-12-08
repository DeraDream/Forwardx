export type IniClient = "surge" | "loon";

// Shared INI sections (including Script and MITM) do not identify a client.
// Prefer explicit metadata and exclusive sections; keep legacy unmarked INI as Loon.
export function detectIniClient(text: string, filename = ""): IniClient | null {
  if (!/^\s*\[[^\]\n]+\]\s*$/m.test(text)) return null;
  if (/^\s*[#;!].*\bSurge\b/im.test(text)) return "surge";
  if (/^\s*[#;!].*\bLoon\b/im.test(text)) return "loon";
  if (/^\s*\[(?:Remote Proxy|Remote Rule|Remote Rewrite|Remote Script|Plugin|Rewrite)\]\s*$/im.test(text)) return "loon";
  if (/^\s*\[(?:URL Rewrite|Header Rewrite|Body Rewrite|Host|Panel|SSID Setting)\]\s*$/im.test(text) || /^\s*[^#;\n=]+\s*=\s*(?:smart|subnet)\s*,/im.test(text)) return "surge";
  return /surge/i.test(filename) ? "surge" : "loon";
}

export function isSubscriptionTemplateFor(text: string, outputType: string, filename: string): boolean {
  const source = text.replace(/\r/g, "");
  const ini = detectIniClient(source, filename);
  if (ini) return ini === outputType;
  const isEgern = /^\s*(?:policy_groups|policy_groups_order|modules)\s*:/m.test(source);
  if (outputType === "egern") return isEgern;
  return outputType === "clash" && !isEgern && /^\s*(?:proxy-groups|proxies|proxy-providers|rule-providers|mixed-port|tun)\s*:/m.test(source);
}

export function iniSection(text: string, name: string): string[] {
  let active = false;
  return text.replace(/\r/g, "").split("\n").filter((line) => {
    const heading = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (heading) { active = heading[1].trim().toLowerCase() === name.toLowerCase(); return false; }
    return active;
  });
}

export function replaceIniSection(text: string, name: string, lines: string[]): string {
  const source = text.replace(/\r/g, "").split("\n");
  const start = source.findIndex((line) => line.trim().toLowerCase() === `[${name.toLowerCase()}]`);
  if (start < 0) return `${text.trimEnd()}\n\n[${name}]\n${lines.join("\n")}\n`;
  let end = start + 1;
  while (end < source.length && !/^\s*\[[^\]]+\]\s*$/.test(source[end])) end++;
  source.splice(start + 1, end - start - 1, ...lines);
  return source.join("\n");
}

// Commas in logical rules, quoted names, and regular expressions are not separators.
export function splitIniCSV(text: string): string[] {
  const parts: string[] = []; let start = 0; let depth = 0; let quote = ""; let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (escaped) { escaped = false; continue; }
    if (char === "\\") { escaped = true; continue; }
    if (quote) { if (char === quote) quote = ""; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === "(") depth++;
    if (char === ")") depth--;
    if (char === "," && depth === 0) { parts.push(text.slice(start, i).trim()); start = i + 1; }
  }
  parts.push(text.slice(start).trim()); return parts;
}

export function splitIniComment(line: string): { content: string; comment: string } {
  let quote = ""; let escaped = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (escaped) { escaped = false; continue; }
    if (char === "\\") { escaped = true; continue; }
    if (quote) { if (char === quote) quote = ""; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    if ((index === 0 || /\s/.test(line[index - 1])) && (char === "#" || char === ";" || line.slice(index, index + 2) === "//")) return { content: line.slice(0, index).trimEnd(), comment: line.slice(index) };
  }
  return { content: line, comment: "" };
}

export function renameSurgePolicy(text: string, previous: string, next: string): string {
  let section = "";
  return text.split("\n").map((line) => {
    const heading = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (heading) { section = heading[1].trim().toLowerCase(); return line; }
    if (section === "proxy group" && !/^\s*[#;]/.test(line)) {
      const equal = line.indexOf("="); if (equal < 0) return line;
      const parts = splitIniCSV(line.slice(equal + 1));
      if (!parts.slice(1).includes(previous)) return line;
      return line.slice(0, equal + 1) + " " + parts.map((part, index) => index > 0 && part === previous ? next : part).join(",");
    }
    if (section === "rule") {
      const prefix = line.match(/^\s*(?:[#;]\s*)?/)?.[0] || "";
      const parts = splitIniCSV(line.slice(prefix.length));
      const index = parts[0]?.toUpperCase() === "FINAL" ? 1 : 2;
      if (parts[index] === previous) { parts[index] = next; return prefix + parts.join(","); }
    }
    return line;
  }).join("\n");
}

export const surgeGroupTypes = ["select", "url-test", "fallback", "load-balance", "smart", "subnet", "ssid"];
export function validateSurgeTemplate(text: string): { valid: boolean; message: string } {
  const fail = (message: string) => ({ valid: false, message });
  const sections = [...text.matchAll(/^\s*\[([^\]]+)\]\s*$/gm)].map((match) => match[1].trim().toLowerCase());
  if (!sections.length) return fail("Surge 配置需要 INI 分段");
  if (new Set(sections).size !== sections.length) return fail("Surge 配置存在重复分段");
  const entries = (section: string) => iniSection(text, section).filter((line) => line.trim() && !/^\s*(?:[#;]|\/\/)/.test(line));
  const names: string[] = [];
  for (const line of entries("Proxy Group")) {
    const equal = line.indexOf("="); const name = line.slice(0, equal).trim();
    if (equal < 1 || !name || names.includes(name)) return fail("Surge 策略组名称必须非空且唯一");
    names.push(name);
    if (!surgeGroupTypes.includes(splitIniCSV(line.slice(equal + 1))[0])) return fail(`Surge 策略组「${name}」类型无效`);
  }
  const targets = new Set(["DIRECT", "REJECT", "REJECT-DROP", "REJECT-TINYGIF", ...names, ...entries("Proxy").map((line) => line.split("=", 1)[0].trim())]);
  for (const line of entries("Rule")) {
    const parts = splitIniCSV(splitIniComment(line).content); const type = parts[0]?.toUpperCase();
    if (parts.length < (type === "FINAL" ? 2 : 3)) return fail(`Surge 规则格式无效：${line}`);
    const target = parts[type === "FINAL" ? 1 : 2]?.replace(/^(["'])(.*)\1$/, "$2");
    if (!targets.has(target) && !target?.startsWith("DEVICE:")) return fail(`Surge 规则指向不存在的策略「${target}」`);
    if (["RULE-SET", "DOMAIN-SET"].includes(type) && !parts[1]) return fail("Surge 规则集地址不能为空");
  }
  return { valid: true, message: "Surge INI 结构及规则引用有效" };
}
