import { useId, type ReactNode } from "react";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import type { ForwardChainRange } from "@shared/forwardChainRange";

export type ChainRangeOption = {
  id: number;
  name: string;
  label: ReactNode;
  enabled: boolean;
  canStart: boolean;
};

const rangeFields = [
  { key: "chainStartMemberId", label: "入口节点" },
  { key: "chainEndMemberId", label: "出站节点" },
] as const;

export function ForwardChainRangeFields({ value, onChange, options, activeMemberIds, entryGroupName, error, entryChange, extraEditor, extraNames = [], targetName }:  {
  value: ForwardChainRange;
  onChange: (range: ForwardChainRange) => void;
  options: readonly ChainRangeOption[];
  activeMemberIds: readonly number[];
  entryGroupName?: string;
  extraEditor?: ReactNode;
  extraNames?: string[];
  targetName?: string;
  error?: string | null;
  entryChange?: { from: string; to: string } | null;
}) {
  const id = useId();
  const optionById = new Map(options.map((option, index) => [option.id, { ...option, index }]));
  return (
    <fieldset className="min-w-0 space-y-2 rounded-md border border-border/60 bg-background/45 p-2.5">
      <legend className="px-1 text-xs font-medium">使用范围</legend>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {rangeFields.map(({ key, label }) => {
          const selected = value[key];
          const missing = selected != null && !optionById.has(selected);
          return (
            <div className="min-w-0 space-y-1" key={key}>
              <Label htmlFor={`${id}-${key}`}>{label}</Label>
              <Select value={selected == null ? "template" : String(selected)} onValueChange={next => onChange({ ...value, [key]: next === "template" ? null : Number(next) })}>
                <SelectTrigger id={`${id}-${key}`} aria-invalid={!!error} aria-describedby={error ? `${id}-error` : undefined} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="template">沿用模板</SelectItem>
                  {missing && <SelectItem value={String(selected)} disabled>原节点已移除</SelectItem>}
                  {options.map((option, index) => (
                    <SelectItem key={option.id} value={String(option.id)} textValue={`${index + 1}. ${option.name}`} disabled={!option.enabled || (key === "chainStartMemberId" && !option.canStart)}>
                      <span className="flex min-w-0 items-center gap-1.5"><span className="text-muted-foreground">{index + 1}.</span>{option.label}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <span>模板顺序：</span>
        {options.map((option, index) => {
          const active = activeMemberIds.includes(option.id);
          return <span key={option.id} className={cn("max-w-full break-all rounded px-1.5 py-0.5", active ? "bg-emerald-500/10 text-foreground" : "bg-muted/50 opacity-60")} title={active ? "此规则使用" : "此规则跳过"}>{index + 1}. {option.name}</span>;
        })}
      </div>
      {extraEditor}
      {error ? <p id={`${id}-error`} role="alert" className="text-xs text-destructive">{error}</p> : (
        <p className="break-words text-xs"><span className="text-muted-foreground">实际路径：</span>{[entryGroupName, ...activeMemberIds.map(memberId => optionById.get(memberId)?.name), ...extraNames, targetName || "最终目标"].filter(Boolean).join(" → ")}</p>
      )}
      {entryChange && !error && <p className="break-words text-xs text-amber-700 dark:text-amber-300">接入地址：{entryChange.from} → {entryChange.to}。请确认新入口可达，并更新客户端链接。</p>}
    </fieldset>
  );
}
