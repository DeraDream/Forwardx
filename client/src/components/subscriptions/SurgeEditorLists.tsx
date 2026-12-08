import { useState, type PointerEvent } from "react";
import {
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Code2,
  Copy,
  FileText,
  Globe2,
  GripVertical,
  Link2,
  Pencil,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { surgeInlineSetSummary } from "./surgeEditorView";
import type { SurgeRule } from "./surgeTemplateModel";

const ruleGrid = "grid grid-cols-12 items-center gap-2";
export function SurgeRuleTableHeader() {
  return (
    <div
      className={`${ruleGrid} sticky top-0 z-10 border-b border-border bg-muted px-3 py-2 text-[10px] font-medium text-muted-foreground`}
      role="row"
    >
      <span className="col-span-1" role="columnheader">
        #
      </span>
      <span className="col-span-3" role="columnheader">
        规则类型
      </span>
      <span className="col-span-3" role="columnheader">
        匹配载荷
      </span>
      <span className="col-span-3" role="columnheader">
        路由目标
      </span>
      <span className="col-span-2 text-right" role="columnheader">
        操作
      </span>
    </div>
  );
}
export function SurgeRuleRow({
  rule,
  ordinal,
  onDrag,
  onMove,
  onToggle,
  onEdit,
  onCopy,
  onDelete,
  onOpenRuleSet,
}: {
  rule: SurgeRule;
  ordinal?: number;
  onDrag: (event: PointerEvent<HTMLButtonElement>) => void;
  onMove: (direction: -1 | 1) => void;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
  onCopy: () => void;
  onDelete: () => void;
  onOpenRuleSet?: () => void;
}) {
  const number = ordinal ?? rule.index + 1;
  const direct = rule.target === "DIRECT",
    reject = /^REJECT(?:-|$)/.test(rule.target);
  const color = rule.type.includes("SET")
    ? "border-cyan-500/30 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300"
    : rule.type.startsWith("IP") || rule.type === "GEOIP"
      ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
      : "border-primary/30 bg-primary/10 text-primary";
  return (
    <div
      role="row"
      data-pointer-sort-index={rule.index}
      data-pointer-sort-list="surge-rules"
      className={`${ruleGrid} border-b border-border/60 px-3 py-2.5 last:border-b-0 hover:bg-muted/35 ${rule.disabled ? "opacity-60" : ""}`}
    >
      <span
        role="cell"
        className="col-span-1 flex items-center gap-1 font-mono text-[11px] text-muted-foreground"
      >
        <button
          type="button"
          className="touch-none cursor-grab"
          aria-label={`拖动规则 ${number}`}
          title="拖动排序；聚焦后按 Alt+上下键移动"
          onPointerDown={onDrag}
          onKeyDown={(event) => {
            if (event.altKey && ["ArrowUp", "ArrowDown"].includes(event.key)) {
              event.preventDefault();
              onMove(event.key === "ArrowUp" ? -1 : 1);
            }
          }}
        >
          <GripVertical className="size-4" />
        </button>
        {String(number).padStart(2, "0")}
      </span>
      <div
        role="cell"
        className="col-span-3 flex min-w-0 flex-wrap items-center gap-1"
      >
        <span
          className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${color}`}
        >
          {rule.type}
        </span>
        {rule.flags.slice(0, 2).map((flag) => (
          <span
            key={flag}
            title={flag}
            className="max-w-full truncate rounded border border-amber-500/30 bg-amber-500/10 px-1 py-0.5 text-[10px] text-amber-700 dark:text-amber-300"
          >
            {flag}
          </span>
        ))}
        {rule.flags.length > 2 && (
          <span
            className="text-[10px] text-muted-foreground"
            title={rule.flags.join(",")}
          >
            +{rule.flags.length - 2}
          </span>
        )}
      </div>
      <div
        role="cell"
        className="col-span-3 flex min-w-0 items-center gap-1 rounded bg-muted/70 px-1.5 py-1"
      >
        <code
          className="min-w-0 flex-1 truncate text-[11px]"
          title={rule.match || "其余全部流量"}
        >
          {rule.match || "* (兜底匹配)"}
        </code>
        {onOpenRuleSet && (
          <Button
            variant="ghost"
            size="icon"
            className="size-5 shrink-0 text-cyan-700 dark:text-cyan-300"
            aria-label={`打开规则集 ${rule.match}`}
            onClick={onOpenRuleSet}
          >
            <ArrowUpRight className="size-3.5" />
          </Button>
        )}
      </div>
      <div role="cell" className="col-span-3 min-w-0">
        <span
          title={rule.target}
          className={`inline-flex max-w-full items-center gap-1 rounded px-2 py-1 font-mono text-[11px] font-semibold ${direct ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : reject ? "bg-rose-500/15 text-rose-700 dark:text-rose-300" : "bg-primary/15 text-primary"}`}
        >
          <span>{direct ? "➜" : reject ? "⊘" : "→"}</span>
          <span className="truncate">{rule.target || "未指定"}</span>
        </span>
      </div>
      <div role="cell" className="col-span-2 flex items-center justify-end">
        <Switch
          aria-label={`启用规则 ${number}`}
          checked={!rule.disabled}
          onCheckedChange={onToggle}
        />
        <Button
          variant="ghost"
          size="icon"
          className="size-6 shrink-0"
          aria-label={`编辑规则 ${number}`}
          title="编辑规则"
          onClick={onEdit}
        >
          <Code2 className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="size-6 shrink-0"
          aria-label={`复制规则 ${number}`}
          title="复制规则"
          onClick={onCopy}
        >
          <Copy className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="size-6 shrink-0 text-destructive"
          aria-label={`删除规则 ${number}`}
          title="删除规则"
          onClick={onDelete}
        >
          <Trash2 className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}
export function SurgeInlineRuleSetCard({
  name,
  lines,
  references,
  policies,
  onEdit,
  onReferences,
  onRename,
  onDelete,
}: {
  name: string;
  lines: string[];
  references: number;
  policies: string[];
  onEdit: () => void;
  onReferences: () => void;
  onRename: () => void;
  onDelete: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const summary = surgeInlineSetSummary(lines);
  return (
    <article className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
      <div className="flex items-center gap-3 px-4 py-3">
        <span
          className={`grid size-9 shrink-0 place-items-center rounded-lg ${summary.kind === "HTTP" ? "bg-cyan-500/10 text-cyan-600 dark:text-cyan-300" : "bg-violet-500/10 text-violet-600 dark:text-violet-300"}`}
        >
          {summary.kind === "HTTP" ? (
            <Globe2 className="size-4" />
          ) : (
            <FileText className="size-4" />
          )}
        </span>
        <button
          type="button"
          className="min-w-0 flex-1 text-left"
          aria-label={`展开规则集 ${name}`}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <div className="flex flex-wrap items-center gap-2">
            <strong className="text-sm">{name}</strong>
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
              {summary.kind}
            </span>
            <span className="rounded bg-primary/10 px-1.5 py-0.5 font-mono text-[10px] text-primary">
              {summary.type}
            </span>
            <span className="text-[10px] text-muted-foreground">
              {references} 处引用
            </span>
          </div>
          <p
            className="mt-1 truncate font-mono text-[11px] text-muted-foreground"
            title={summary.source}
          >
            {summary.source || `${summary.count} 行内联规则`}
          </p>
        </button>
        <Button
          size="icon"
          variant="ghost"
          className="size-8 shrink-0"
          aria-label={`查看规则集 ${name} 的引用`}
          title="查看引用关系"
          onClick={onReferences}
        >
          <Link2 className="size-4" />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="size-8 shrink-0"
          aria-label={`编辑规则集 ${name}`}
          title="编辑内容"
          onClick={onEdit}
        >
          <Pencil className="size-4" />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="size-8 shrink-0"
          aria-label={`重命名规则集 ${name}`}
          title="重命名并同步引用"
          onClick={onRename}
        >
          <Code2 className="size-4" />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="size-8 shrink-0 text-destructive"
          aria-label={`删除规则集 ${name}`}
          title="删除规则集"
          onClick={onDelete}
        >
          <Trash2 className="size-4" />
        </Button>
        <button
          type="button"
          className="shrink-0 text-muted-foreground"
          aria-label={`切换规则集 ${name} 详情`}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? (
            <ChevronUp className="size-4" />
          ) : (
            <ChevronDown className="size-4" />
          )}
        </button>
      </div>
      {expanded && (
        <div className="grid gap-2 border-t border-border bg-muted/20 px-4 py-3 text-xs sm:grid-cols-2">
          <div className="min-w-0">
            <span className="text-muted-foreground">来源：</span>
            <code className="break-all">
              {summary.source || `[Ruleset ${name}]`}
            </code>
          </div>
          <div>
            <span className="text-muted-foreground">更新间隔：</span>
            {summary.interval ? `${summary.interval} 秒` : "内联静态内容"}
          </div>
          <div className="min-w-0">
            <span className="text-muted-foreground">命中策略：</span>
            {policies.join("、") || "暂无流量规则引用"}
          </div>
          <div>
            <span className="text-muted-foreground">引用：</span>
            {references} 处 · {summary.count} 行
          </div>
        </div>
      )}
    </article>
  );
}
