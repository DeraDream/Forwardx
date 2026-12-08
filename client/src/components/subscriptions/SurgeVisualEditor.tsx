import { useEffect, useState } from "react";
import { GripVertical, Link2, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { DeletePolicyGroupDialog } from "./DeletePolicyGroupDialog";
import { ReferenceDetailsDialog } from "./ReferenceDetailsDialog";
import { usePointerListSort } from "./usePointerListSort";
import { SurgeModuleEditor } from "./SurgeModuleEditor";
import {
  iniSection,
  replaceIniSection,
  splitIniCSV,
  surgeGroupTypes,
} from "./iniTemplate";
import {
  deleteInlineSurgeRuleSet,
  deleteSurgeGroup,
  editSurgeLine,
  encodeSurgeGroup,
  encodeSurgeRule,
  inlineRuleSetReferences,
  inlineSurgeRuleSets,
  moveSurgeLine,
  policyReferences,
  renameInlineSurgeRuleSet,
  renameSurgeGroup,
  surgeBuiltIns,
  surgeGroupCycles,
  surgeGroups,
  surgeRules,
  surgeRuleSetRules,
  surgeRuleTypes,
  surgeRuleFlagOptions,
  surgeTargets,
  unquote,
  validateSurgeEditorTemplate,
  ensureSurgeIdentity,
  type SurgeGroup,
  type SurgeRule,
} from "./surgeTemplateModel";

type View = "groups" | "rules" | "ruleSets" | "modules";
type Props = {
  value: string;
  view?: View;
  onChange: (value: string) => void;
  onError: (message: string) => void;
  onDirtyChange: (dirty: boolean) => void;
  onOpenRuleSet?: (name: string) => void;
  onFocusLine?: (line: number) => void;
};
const selectClass =
  "h-10 min-w-0 rounded border border-input bg-background px-2 text-sm";
const areaClass =
  "min-h-24 w-full rounded border border-input bg-background p-2 font-mono text-xs";
const groupLabels: Record<string, string> = {
  select: "手动选择",
  "url-test": "自动测速",
  fallback: "故障转移",
  "load-balance": "负载均衡",
  smart: "智能策略",
  subnet: "子网策略",
  ssid: "子网策略（旧语法）",
};
const getParameter = (group: SurgeGroup, key: string) => {
  const part = group.parameters.find(
    (item) => item.slice(0, item.indexOf("=")).trim() === key,
  );
  return part ? part.slice(part.indexOf("=") + 1).trim() : "";
};
function setParameter(
  group: SurgeGroup,
  key: string,
  value: string,
): SurgeGroup {
  const parameters = group.parameters.filter(
    (part) => part.slice(0, part.indexOf("=")).trim() !== key,
  );
  if (value) parameters.push(`${key}=${value}`);
  return { ...group, parameters };
}
function MemberList({
  group,
  targets,
  onChange,
}: {
  group: SurgeGroup;
  targets: string[];
  onChange: (group: SurgeGroup) => void;
}) {
  const [picker, setPicker] = useState(false);
  const [query, setQuery] = useState("");
  const move = (from: number, to: number) => {
    if (from >= group.members.length || to >= group.members.length) return;
    const members = [...group.members];
    members.splice(to, 0, members.splice(from, 1)[0]);
    onChange({ ...group, members });
  };
  const sort = usePointerListSort(
    move,
    (index) => (
      <div className="rounded border bg-card p-3 shadow-xl">
        {group.members[index]}
      </div>
    ),
    `surge-members-${group.index}`,
  );
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <b className="text-sm">策略组成员 · {group.members.length}</b>
        <Button variant="outline" size="sm" onClick={() => setPicker(true)}>
          选择成员
        </Button>
      </div>
      <div
        onPointerMove={sort.move}
        onPointerUp={sort.end}
        onPointerCancel={sort.end}
      >
        {group.members.map((member, index) => (
          <div
            key={`${member}-${index}`}
            data-pointer-sort-index={index}
            data-pointer-sort-list={`surge-members-${group.index}`}
            className="mb-1 flex items-center gap-2 rounded border bg-background p-2"
          >
            <button
              type="button"
              className="touch-none"
              aria-label={`拖动成员 ${member}`}
              onPointerDown={(event) => sort.begin(index, event)}
            >
              <GripVertical className="size-4" />
            </button>
            <span className="min-w-0 flex-1 truncate text-sm">{member}</span>
            <span className="text-[10px] text-muted-foreground">
              {surgeBuiltIns.includes(member) ? "内置动作" : "策略"}
            </span>
            <Button
              variant="ghost"
              size="sm"
              disabled={!index}
              onClick={() => move(index, index - 1)}
            >
              ↑
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={index === group.members.length - 1}
              onClick={() => move(index, index + 1)}
            >
              ↓
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() =>
                onChange({
                  ...group,
                  members: group.members.filter(
                    (_, position) => position !== index,
                  ),
                })
              }
            >
              移除
            </Button>
          </div>
        ))}
        {sort.overlay}
      </div>
      <Dialog open={picker} onOpenChange={setPicker}>
        <DialogContent className="max-h-[80svh] overflow-auto">
          <DialogHeader>
            <DialogTitle>选择 Surge 成员</DialogTitle>
          </DialogHeader>
          <Input
            placeholder="搜索内置动作、节点或策略组"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {targets
            .filter(
              (target) =>
                target !== group.name &&
                target.toLowerCase().includes(query.toLowerCase()),
            )
            .map((target) => (
              <label
                key={target}
                className="flex items-center justify-between rounded border p-3 text-sm"
              >
                <span>{target}</span>
                <Switch
                  checked={group.members.map(unquote).includes(target)}
                  onCheckedChange={(checked) =>
                    onChange({
                      ...group,
                      members: checked
                        ? [...group.members, target]
                        : group.members.filter(
                            (member) => unquote(member) !== target,
                          ),
                    })
                  }
                />
              </label>
            ))}
          <Button onClick={() => setPicker(false)}>完成</Button>
        </DialogContent>
      </Dialog>
    </section>
  );
}
function GroupCard({
  group,
  targets,
  onChange,
  onRename,
  onDelete,
  onReferences,
}: {
  group: SurgeGroup;
  targets: string[];
  onChange: (group: SurgeGroup) => void;
  onRename: () => void;
  onDelete: () => void;
  onReferences: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const subnet = ["subnet", "ssid"].includes(group.type);
  const field = (key: string, label: string) => (
    <label key={key} className="grid gap-1 text-xs">
      {label}
      <Input
        value={getParameter(group, key)}
        onChange={(event) =>
          onChange(setParameter(group, key, event.target.value))
        }
      />
    </label>
  );
  return (
    <article className="min-w-0 flex-1 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="min-w-20 flex-1 text-left font-semibold"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "▾" : "▸"} {group.name}{" "}
          <small className="font-normal text-muted-foreground">
            {groupLabels[group.type] || group.type}
          </small>
        </button>
        <Button size="sm" variant="ghost" onClick={onReferences}>
          <Link2 className="mr-1 size-3" />
          引用
        </Button>
        <Button size="sm" variant="outline" onClick={onRename}>
          重命名
        </Button>
        <Button size="sm" variant="ghost" onClick={onDelete}>
          删除
        </Button>
      </div>
      {expanded && (
        <>
          <label className="grid gap-1 text-xs">
            策略组类型
            <select
              aria-label={`策略组类型 ${group.name}`}
              className={selectClass}
              value={group.type}
              onChange={(event) => {
                const type = event.target.value;
                let next = { ...group, type };
                if (
                  ["subnet", "ssid"].includes(type) &&
                  !getParameter(group, "default")
                )
                  next = setParameter(next, "default", "DIRECT");
                onChange(next);
              }}
            >
              {[...new Set([...surgeGroupTypes, "ssid", group.type])].map(
                (type) => (
                  <option key={type} value={type}>
                    {groupLabels[type] || type} · {type}
                  </option>
                ),
              )}
            </select>
          </label>
          {!subnet && (
            <MemberList group={group} targets={targets} onChange={onChange} />
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            {subnet ? (
              <label className="grid gap-1 text-xs">
                默认策略
                <select
                  className={selectClass}
                  value={getParameter(group, "default")}
                  onChange={(event) =>
                    onChange(setParameter(group, "default", event.target.value))
                  }
                >
                  {targets.map((target) => (
                    <option key={target}>{target}</option>
                  ))}
                </select>
              </label>
            ) : (
              <>
                {["url-test", "fallback", "smart"].includes(group.type) && (
                  <>
                    {field("url", "测速 URL")}
                    {field("interval", "测速间隔（秒）")}
                    {field("tolerance", "容差（毫秒）")}
                    {field("timeout", "超时（秒）")}
                  </>
                )}
                {field("policy-path", "外部策略文件 / URL")}
                {field("policy-regex-filter", "策略名称正则筛选")}
                {field(
                  "include-other-group",
                  "包含其他组（多个名称用双引号包裹）",
                )}
                <label className="flex items-center justify-between rounded border p-3 text-xs">
                  包括全部代理
                  <Switch
                    checked={
                      getParameter(group, "include-all-proxies") === "true"
                    }
                    onCheckedChange={(checked) =>
                      onChange(
                        setParameter(
                          group,
                          "include-all-proxies",
                          checked ? "true" : "",
                        ),
                      )
                    }
                  />
                </label>
              </>
            )}
            <label className="flex items-center justify-between rounded border p-3 text-xs">
              隐藏策略组
              <Switch
                checked={getParameter(group, "hidden") === "true"}
                onCheckedChange={(checked) =>
                  onChange(setParameter(group, "hidden", checked ? "true" : ""))
                }
              />
            </label>
            {field("icon-url", "策略图标 URL")}
          </div>
          <label className="grid gap-1 text-xs">
            {subnet
              ? "子网映射和高级参数（每行一项，例如 SSID:Home=DIRECT）"
              : "全部原生参数（每行一项，未知字段保留）"}
            <textarea
              className={areaClass}
              value={group.parameters.join("\n")}
              onChange={(event) =>
                onChange({
                  ...group,
                  parameters: event.target.value
                    .split("\n")
                    .filter((part) => part.trim()),
                })
              }
            />
          </label>
          <code className="block break-all rounded bg-muted p-2 text-xs">
            {encodeSurgeGroup(group)}
          </code>
        </>
      )}
    </article>
  );
}
type RuleFormProps = {
  rule: SurgeRule;
  targets: string[];
  sources: string[];
  onChange: (rule: SurgeRule) => void;
  onSave: () => void;
  onCancel: () => void;
};
function SurgeRuleForm(props: RuleFormProps) {
  return (
    <Dialog open onOpenChange={(open) => !open && props.onCancel()}>
      <DialogContent className="max-h-[85svh] max-w-2xl overflow-auto">
        <DialogHeader>
          <DialogTitle>
            {props.rule.index < 0 ? "新增" : "编辑"} Surge 结构化规则
          </DialogTitle>
        </DialogHeader>
        <SurgeRuleFields {...props} />
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={props.onCancel}>
            取消
          </Button>
          <Button onClick={props.onSave}>写入草稿</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
export function SurgeRuleFields({
  rule,
  targets,
  sources,
  onChange,
}: Pick<RuleFormProps, "rule" | "targets" | "sources" | "onChange">) {
  const flags = surgeRuleFlagOptions(rule.type);
  return (
    <>
      <label className="grid gap-1 text-sm">
        规则类型
        <select
          aria-label="Surge 规则类型"
          className={selectClass}
          value={rule.type}
          onChange={(event) => onChange({ ...rule, type: event.target.value })}
        >
          {[...new Set([...surgeRuleTypes, rule.type])].map((type) => (
            <option key={type}>{type}</option>
          ))}
        </select>
      </label>
      {rule.type !== "FINAL" && (
        <label className="grid gap-1 text-sm">
          {["RULE-SET", "DOMAIN-SET"].includes(rule.type)
            ? "规则集来源（URL、路径、内联名称、LAN / SYSTEM）"
            : ["AND", "OR", "NOT"].includes(rule.type)
              ? "逻辑子规则（保留原生括号）"
              : "匹配内容"}
          <Input
            aria-label="Surge 规则匹配内容"
            list="surge-rule-sources"
            value={rule.match}
            onChange={(event) =>
              onChange({ ...rule, match: event.target.value })
            }
          />
          <datalist id="surge-rule-sources">
            {sources.map((source) => (
              <option key={source} value={source} />
            ))}
          </datalist>
        </label>
      )}
      <label className="grid gap-1 text-sm">
        目标策略
        <select
          aria-label="Surge 规则目标"
          className={selectClass}
          value={rule.target}
          onChange={(event) =>
            onChange({ ...rule, target: event.target.value })
          }
        >
          {[...new Set([...targets, rule.target])]
            .filter(Boolean)
            .map((target) => (
              <option key={target}>{target}</option>
            ))}
        </select>
      </label>
      <fieldset className="grid gap-2 sm:grid-cols-2">
        <legend className="mb-2 text-sm">
          规则选项（按 Surge 支持情况选择）
        </legend>
        {flags.map((flag) => (
          <label
            key={flag}
            className="flex items-center justify-between gap-2 rounded border p-2 text-xs"
          >
            {flag}
            <Switch
              disabled={
                flag === "pre-matching" && !rule.target.startsWith("REJECT")
              }
              checked={rule.flags.includes(flag)}
              onCheckedChange={(checked) =>
                onChange({
                  ...rule,
                  flags: checked
                    ? [...rule.flags, flag]
                    : rule.flags.filter((item) => item !== flag),
                })
              }
            />
          </label>
        ))}
      </fieldset>
      {["RULE-SET", "DOMAIN-SET"].includes(rule.type) && (
        <label className="grid gap-1 text-xs">
          更新间隔（秒，可填 -1 禁用自动更新）
          <Input
            inputMode="numeric"
            value={
              rule.flags
                .find((flag) => flag.startsWith("update-interval="))
                ?.slice(16) || ""
            }
            onChange={(event) =>
              onChange({
                ...rule,
                flags: [
                  ...rule.flags.filter(
                    (flag) => !flag.startsWith("update-interval="),
                  ),
                  ...(event.target.value
                    ? [`update-interval=${event.target.value}`]
                    : []),
                ],
              })
            }
          />
        </label>
      )}
      <label className="grid gap-1 text-xs">
        全部原生选项（逗号分隔，保留未知选项）
        <Input
          value={rule.flags.join(",")}
          onChange={(event) =>
            onChange({
              ...rule,
              flags: splitIniCSV(event.target.value).filter(Boolean),
            })
          }
        />
      </label>
      <code className="break-all rounded bg-muted p-3 text-xs">
        {encodeSurgeRule(rule)}
      </code>
    </>
  );
}

/** Entire draft stays in native text; structured edits touch only selected lines. */
export function SurgeVisualEditor({
  value,
  view = "groups",
  onChange,
  onError,
  onDirtyChange,
  onOpenRuleSet,
  onFocusLine,
}: Props) {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [ruleEditor, setRuleEditor] = useState<SurgeRule | null>(null);
  const [rename, setRename] = useState<{
    previous: string;
    next: string;
    inline?: boolean;
  } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [references, setReferences] = useState<{
    name: string;
    inline?: boolean;
  } | null>(null);
  const [inlineEditor, setInlineEditor] = useState<{
    previous: string;
    name: string;
    body: string;
  } | null>(null);
  useEffect(() => {
    setDraft(value);
    setError("");
    onDirtyChange(false);
  }, [value]);
  const dirty = draft !== value;
  const fail = (message: string) => {
    setError(message);
    onError(message);
  };
  const update = (next: string) => {
    setDraft(next);
    setError("");
    onDirtyChange(next !== value);
  };
  const targets = surgeTargets(draft);
  const groups = surgeGroups(draft);
  const rules = surgeRules(draft);
  const cycles = surgeGroupCycles(draft);
  const inlineSets = inlineSurgeRuleSets(draft);
  const section = view === "groups" ? "Proxy Group" : "Rule";
  const apply = () => {
    const output = ensureSurgeIdentity(draft);
    const result = validateSurgeEditorTemplate(output);
    if (!result.valid) return fail(result.message);
    onChange(output);
    onDirtyChange(false);
  };
  const locate = (sectionName: string, index: number) => {
    const start = draft
      .split("\n")
      .findIndex(
        (line) =>
          line.trim().toLowerCase() === `[${sectionName.toLowerCase()}]`,
      );
    onFocusLine?.(start + index + 2);
  };
  const sort = usePointerListSort(
    (from, to) => update(moveSurgeLine(draft, section, from, to)),
    (index) => (
      <div className="max-w-xl rounded border bg-card p-3 shadow-xl">
        {iniSection(draft, section)[index]}
      </div>
    ),
    view === "groups" ? "surge-groups" : "surge-rules",
  );
  const newRule = (type = "DOMAIN-SUFFIX") =>
    setRuleEditor({
      index: -1,
      type,
      match: type === "RULE-SET" ? "LAN" : "example.com",
      target: "DIRECT",
      flags: [],
      disabled: false,
    });
  const addGroup = () => {
    let index = groups.length + 1;
    while (targets.includes(`策略组 ${index}`)) index++;
    update(
      editSurgeLine(
        draft,
        "Proxy Group",
        -1,
        `策略组 ${index} = select,DIRECT`,
      ),
    );
  };
  const counts = (name: string) =>
    policyReferences(draft, name).map((entry) => ({
      label: entry.label,
      count: entry.items.length,
    }));
  const visibleRules = (
    view === "ruleSets" ? surgeRuleSetRules(draft) : rules
  ).filter((rule) =>
    encodeSurgeRule(rule).toLowerCase().includes(query.toLowerCase()),
  );
  const title = {
    groups: "策略组",
    rules: "全量分流规则",
    ruleSets: "规则集管理",
    modules: "模块管理",
  }[view];
  const moveVisible = (index: number, direction: -1 | 1) => {
    const list = view === "groups" ? groups : visibleRules;
    const position = list.findIndex((item) => item.index === index);
    const next = list[position + direction];
    if (next) update(moveSurgeLine(draft, section, index, next.index));
  };
  const renderRule = (rule: SurgeRule, position: number) => (
    <article
      key={rule.index}
      data-pointer-sort-index={rule.index}
      data-pointer-sort-list="surge-rules"
      className="flex flex-wrap items-center gap-2 rounded border bg-card p-3"
    >
      <button
        type="button"
        className="touch-none"
        aria-label={`拖动规则 ${rule.index + 1}`}
        onPointerDown={(event) => sort.begin(rule.index, event)}
      >
        <GripVertical className="size-4" />
      </button>
      <span className="rounded bg-primary/10 p-1 font-mono text-xs">
        {rule.type}
      </span>
      <div className="min-w-32 flex-1">
        <p className="break-all font-mono text-xs">
          {rule.match || "其余全部流量"}
        </p>
        <p className="mt-1 text-xs text-primary">→ {rule.target}</p>
        {rule.flags.length > 0 && (
          <p className="mt-1 break-all text-[11px] text-muted-foreground">
            {rule.flags.join(" · ")}
          </p>
        )}
      </div>
      <Switch
        aria-label={`启用规则 ${rule.index + 1}`}
        checked={!rule.disabled}
        onCheckedChange={(enabled) =>
          update(
            editSurgeLine(
              draft,
              "Rule",
              rule.index,
              encodeSurgeRule({ ...rule, disabled: !enabled }),
            ),
          )
        }
      />
      <Button
        variant="ghost"
        size="sm"
        disabled={!position}
        onClick={() => moveVisible(rule.index, -1)}
      >
        ↑
      </Button>
      <Button
        variant="ghost"
        size="sm"
        disabled={position === visibleRules.length - 1}
        onClick={() => moveVisible(rule.index, 1)}
      >
        ↓
      </Button>
      <Button variant="outline" size="sm" onClick={() => setRuleEditor(rule)}>
        编辑
      </Button>
      <Button
        variant="ghost"
        size="sm"
        onClick={() =>
          update(
            editSurgeLine(
              draft,
              "Rule",
              -1,
              encodeSurgeRule({ ...rule, index: -1 }),
            ),
          )
        }
      >
        复制
      </Button>
      {rule.type === "RULE-SET" && inlineSets.includes(rule.match) && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() =>
            setInlineEditor({
              previous: rule.match,
              name: rule.match,
              body: iniSection(draft, `Ruleset ${rule.match}`).join("\n"),
            })
          }
        >
          内联内容
        </Button>
      )}
      <Button
        variant="ghost"
        size="sm"
        onClick={() => update(editSurgeLine(draft, "Rule", rule.index, null))}
      >
        删除
      </Button>
    </article>
  );
  return (
    <section className="min-h-0 flex-1 space-y-4 overflow-auto p-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-semibold">Surge · {title}</h3>
          <p className="text-xs text-muted-foreground">
            原生结构编辑；注释、未知参数及其他分段保持不变。
          </p>
        </div>
        <div className="flex gap-2">
          <Button
            variant="outline"
            disabled={!dirty}
            onClick={() => {
              update(value);
              setRuleEditor(null);
            }}
          >
            撤销更改
          </Button>
          <Button disabled={!dirty} onClick={apply}>
            应用更改
          </Button>
        </div>
      </header>
      {error && (
        <p
          role="alert"
          className="rounded border border-destructive/40 p-3 text-sm text-destructive"
        >
          {error}
        </p>
      )}
      {cycles.length > 0 && (
        <p
          role="alert"
          className="rounded border border-amber-500/50 p-3 text-sm"
        >
          检测到策略组循环引用：
          {cycles.map((cycle) => cycle.join(" → ")).join("；")}，请修复后应用。
        </p>
      )}
      {view === "modules" ? (
        <SurgeModuleEditor value={draft} onChange={update} onError={fail} />
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            <Input
              className="max-w-sm"
              aria-label="搜索 Surge 配置"
              placeholder="搜索名称、规则内容或目标"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <Button
              onClick={() =>
                view === "groups"
                  ? addGroup()
                  : newRule(view === "ruleSets" ? "RULE-SET" : "DOMAIN-SUFFIX")
              }
            >
              <Plus className="mr-1 size-4" />
              {view === "groups"
                ? "添加策略组"
                : view === "ruleSets"
                  ? "添加规则集引用"
                  : "添加规则"}
            </Button>
            {view === "ruleSets" && (
              <Button
                variant="outline"
                onClick={() =>
                  setInlineEditor({
                    previous: "",
                    name: "",
                    body: "DOMAIN-SUFFIX,example.com",
                  })
                }
              >
                新增内联规则集
              </Button>
            )}
          </div>
          {view === "groups" && (
            <p className="text-xs text-muted-foreground">
              删除策略组会清理嵌套成员引用；子网映射、代理链及 FINAL
              兜底引用会改为 DIRECT，避免留下无效默认路由。
            </p>
          )}
          {view === "ruleSets" && (
            <>
              <p className="rounded border p-3 text-xs text-muted-foreground">
                Surge 使用 RULE-SET / DOMAIN-SET 引用 URL、文件、内联名称或内置
                LAN / SYSTEM，不使用 Loon
                标签。规则集引用的顺序就是实际分流优先级；新增引用默认插在 FINAL
                之前。
              </p>
              <section className="space-y-2">
                <h4 className="text-sm font-semibold">
                  内联规则集 · {inlineSets.length}
                </h4>
                {inlineSets
                  .filter((name) =>
                    name.toLowerCase().includes(query.toLowerCase()),
                  )
                  .map((name) => {
                    const refs = inlineRuleSetReferences(draft, name);
                    return (
                      <article
                        key={name}
                        className="flex flex-wrap items-center gap-2 rounded border p-3"
                      >
                        <b className="min-w-24 flex-1 text-sm">{name}</b>
                        <span className="text-xs text-muted-foreground">
                          {refs.length} 处引用 ·{" "}
                          {
                            iniSection(draft, `Ruleset ${name}`).filter(
                              (line) => line.trim() && !/^\s*[#;]/.test(line),
                            ).length
                          }{" "}
                          行
                        </span>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            setInlineEditor({
                              previous: name,
                              name,
                              body: iniSection(draft, `Ruleset ${name}`).join(
                                "\n",
                              ),
                            })
                          }
                        >
                          编辑内容
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setReferences({ name, inline: true })}
                        >
                          引用
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            setRename({
                              previous: name,
                              next: name,
                              inline: true,
                            })
                          }
                        >
                          重命名
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            if (
                              window.confirm(
                                `删除内联规则集「${name}」及其 ${refs.length} 处引用？`,
                              )
                            )
                              update(deleteInlineSurgeRuleSet(draft, name));
                          }}
                        >
                          删除
                        </Button>
                      </article>
                    );
                  })}
              </section>
              <h4 className="text-sm font-semibold">
                外部 / 内置 / 内联引用 · {visibleRules.length}
              </h4>
            </>
          )}
          <div
            className="space-y-2"
            onPointerMove={sort.move}
            onPointerUp={sort.end}
            onPointerCancel={sort.end}
          >
            {view === "groups"
              ? groups
                  .filter((group) =>
                    group.name.toLowerCase().includes(query.toLowerCase()),
                  )
                  .map((group) => (
                    <div
                      key={group.index}
                      data-pointer-sort-index={group.index}
                      data-pointer-sort-list="surge-groups"
                      className="flex items-start gap-2 rounded border bg-card p-3"
                    >
                      <div className="flex flex-col">
                        <button
                          type="button"
                          className="touch-none p-1"
                          aria-label={`拖动策略组 ${group.name}`}
                          onPointerDown={(event) =>
                            sort.begin(group.index, event)
                          }
                        >
                          <GripVertical className="size-4" />
                        </button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => moveVisible(group.index, -1)}
                        >
                          ↑
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => moveVisible(group.index, 1)}
                        >
                          ↓
                        </Button>
                      </div>
                      <GroupCard
                        group={group}
                        targets={targets}
                        onChange={(next) => {
                          update(
                            editSurgeLine(
                              draft,
                              "Proxy Group",
                              group.index,
                              encodeSurgeGroup(next),
                            ),
                          );
                          locate("Proxy Group", group.index);
                        }}
                        onRename={() =>
                          setRename({ previous: group.name, next: group.name })
                        }
                        onDelete={() => setDeleting(group.name)}
                        onReferences={() => setReferences({ name: group.name })}
                      />
                    </div>
                  ))
              : visibleRules.map(renderRule)}
            {sort.overlay}
          </div>
          {(view === "groups" ? groups.length : visibleRules.length) === 0 && (
            <p className="p-5 text-center text-sm text-muted-foreground">
              暂无匹配项目
            </p>
          )}
          {view === "rules" && onOpenRuleSet && (
            <Button
              variant="outline"
              onClick={() => {
                if (dirty) fail("请先应用更改，再前往规则集页");
                else onOpenRuleSet("");
              }}
            >
              前往规则集管理
            </Button>
          )}
        </>
      )}
      {ruleEditor && (
        <SurgeRuleForm
          rule={ruleEditor}
          targets={targets}
          sources={[
            ...new Set([
              "LAN",
              "SYSTEM",
              ...inlineSets,
              ...surgeRuleSetRules(draft).map((rule) => rule.match),
            ]),
          ]}
          onChange={setRuleEditor}
          onCancel={() => setRuleEditor(null)}
          onSave={() => {
            if (
              !ruleEditor.target ||
              !targets.includes(ruleEditor.target) ||
              (ruleEditor.type !== "FINAL" && !ruleEditor.match.trim())
            )
              return fail("请选择有效目标并填写匹配内容");
            if (
              /[\r\n]/.test(
                ruleEditor.match +
                  ruleEditor.target +
                  ruleEditor.flags.join(""),
              )
            )
              return fail("单条规则不能包含换行");
            update(
              editSurgeLine(
                draft,
                "Rule",
                ruleEditor.index,
                encodeSurgeRule(ruleEditor),
              ),
            );
            locate("Rule", ruleEditor.index);
            setRuleEditor(null);
          }}
        />
      )}
      {rename && (
        <Dialog open onOpenChange={(open) => !open && setRename(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                重命名{rename.inline ? "内联规则集" : "策略组"}并同步引用
              </DialogTitle>
            </DialogHeader>
            <Input
              aria-label="Surge 新名称"
              value={rename.next}
              onChange={(event) =>
                setRename({ ...rename, next: event.target.value })
              }
            />
            <p className="text-sm">
              「{rename.previous}
              」的关联引用将自动同步，规则选项和其他文本保持不变。
            </p>
            <ul className="text-xs text-muted-foreground">
              {rename.inline ? (
                <li>
                  规则 / 内联规则集引用：
                  {inlineRuleSetReferences(draft, rename.previous).length} 处
                </li>
              ) : (
                counts(rename.previous).map((entry) => (
                  <li key={entry.label}>
                    {entry.label}：{entry.count} 处
                  </li>
                ))
              )}
            </ul>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setRename(null)}>
                取消
              </Button>
              <Button
                onClick={() => {
                  try {
                    update(
                      rename.inline
                        ? renameInlineSurgeRuleSet(
                            draft,
                            rename.previous,
                            rename.next.trim(),
                          )
                        : renameSurgeGroup(
                            draft,
                            rename.previous,
                            rename.next.trim(),
                          ),
                    );
                    setRename(null);
                  } catch (error) {
                    fail(String(error));
                  }
                }}
              >
                确认并同步引用
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
      {deleting && (
        <DeletePolicyGroupDialog
          open
          name={deleting}
          references={counts(deleting)}
          onCancel={() => setDeleting(null)}
          onRemoveRules={() => {
            update(deleteSurgeGroup(draft, deleting, false));
            setDeleting(null);
          }}
          onUseDirect={() => {
            update(deleteSurgeGroup(draft, deleting, true));
            setDeleting(null);
          }}
        />
      )}
      {references && (
        <ReferenceDetailsDialog
          open
          title="Surge 引用详情"
          name={references.name}
          sections={
            references.inline
              ? [
                  {
                    label: "规则 / 嵌套规则集",
                    items: inlineRuleSetReferences(draft, references.name).map(
                      (item) => ({
                        primary: item.primary,
                        secondary: item.section,
                        onNavigate: () => {
                          locate(item.section, item.index);
                          setReferences(null);
                        },
                      }),
                    ),
                  },
                ]
              : policyReferences(draft, references.name).map((entry) => ({
                  label: entry.label,
                  items: entry.items.map((item) => ({
                    primary: item.primary,
                    onNavigate: () => {
                      locate(item.section, item.index);
                      setReferences(null);
                    },
                  })),
                }))
          }
          onOpenChange={() => setReferences(null)}
        />
      )}
      {inlineEditor && (
        <Dialog open onOpenChange={(open) => !open && setInlineEditor(null)}>
          <DialogContent className="max-h-[85svh] max-w-2xl overflow-auto">
            <DialogHeader>
              <DialogTitle>
                {inlineEditor.previous ? "编辑" : "新建"} Surge 内联规则集
              </DialogTitle>
            </DialogHeader>
            <label className="grid gap-1 text-sm">
              名称
              <Input
                readOnly={!!inlineEditor.previous}
                value={inlineEditor.name}
                onChange={(event) =>
                  setInlineEditor({ ...inlineEditor, name: event.target.value })
                }
              />
            </label>
            <p className="text-xs text-muted-foreground">
              每行不包含目标策略；支持嵌套 RULE-SET。FINAL 和 pre-matching
              不能放在内联规则集中。
            </p>
            <textarea
              aria-label="Surge 内联规则集内容"
              className={`${areaClass} min-h-64`}
              value={inlineEditor.body}
              onChange={(event) =>
                setInlineEditor({ ...inlineEditor, body: event.target.value })
              }
            />
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setInlineEditor(null)}>
                取消
              </Button>
              <Button
                onClick={() => {
                  const name = inlineEditor.name.trim();
                  if (
                    !name ||
                    /[\[\],\r\n]/.test(name) ||
                    ["LAN", "SYSTEM"].includes(name.toUpperCase()) ||
                    (!inlineEditor.previous && inlineSets.includes(name))
                  )
                    return fail("规则集名称无效或已存在");
                  if (/^\s*\[/m.test(inlineEditor.body))
                    return fail("规则集内容不能包含额外分段");
                  update(
                    replaceIniSection(
                      draft,
                      `Ruleset ${name}`,
                      inlineEditor.body.split("\n"),
                    ),
                  );
                  setInlineEditor(null);
                }}
              >
                写入草稿
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
