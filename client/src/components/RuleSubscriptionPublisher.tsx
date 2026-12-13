import { useEffect, useId, useRef, useState } from "react";
import { AlertCircle, ChevronDown, ExternalLink, Loader2, Plus, RefreshCw, Rss, ShieldCheck, X } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { usePendingPublicationAdoption } from "@/hooks/usePendingPublicationAdoption";
import { rulePublicationNodeHref, type RulePublicationInput } from "@shared/rulePublication";

import type { ForwardChainRange } from "@shared/forwardChainRange";

type Source = ForwardChainRange & { ruleId?: number; hostId?: number | null; forwardGroupId?: number | null; tunnelId?: number | null; targetRuleId?: number | null; targetLandingServiceId?: number | null; sourcePort: number };
type Props = {
  value: RulePublicationInput; onChange: (value: RulePublicationInput) => void;
  expanded: boolean; onExpandedChange: (value: boolean) => void;
  ruleName: string; source: Source; loading?: boolean; loadError?: boolean;
  nodeId?: number; status?: string; error?: string; conflictNodeIds?: number[]; awaitingAdoption?:boolean;
  onSavedPublication?:(value:RulePublicationInput)=>void; onRetryLoad: () => void;
};

export function RuleSubscriptionPublisher(p: Props) {
  const regionId = useId();
  const pendingAdoption=usePendingPublicationAdoption();
  const valueRef=useRef(p.value);valueRef.current=p.value;
  const [dropdown, setDropdown] = useState(false);
  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState<"client" | "raw">("client");
  const dropdownRef = useRef<HTMLDivElement>(null);
  const utils = trpc.useUtils();
  const options = trpc.rulePublications.options.useQuery(undefined, { enabled: p.expanded && !p.loading && !p.loadError, retry: false, refetchOnWindowFocus: false });
  const preview = trpc.rulePublications.preview.useQuery(p.source, { enabled: !p.loading && !p.loadError, retry: false, refetchOnWindowFocus: false });
  const create = trpc.rulePublications.createSubscription.useMutation({
    onSuccess: async target => {
      await utils.rulePublications.options.invalidate();
      const current = valueRef.current;
      p.onChange({ ...current, subscriptionKeys: [...new Set([...current.subscriptionKeys, target.key])] });
      setNewName("");
      toast.success("订阅已创建并选中；取消当前规则不会删除已创建的订阅");
    },
    onError: error => toast.error(error.message),
  });
  const retry = trpc.rulePublications.retry.useMutation({
    onSuccess: async result => {
      void utils.rulePublications.get.invalidate();
      if (result.awaitingAdoption) {await runPendingAdoption();return;}
      toast[result.status === "synced" ? "success" : "error"](result.status === "synced" ? "订阅节点已同步" : "同步未完成，稍后将自动重试");
    },
    onError: error => toast.error(error.message),
  });
  useEffect(() => {
    if (!dropdown) return;
    const close = (event: PointerEvent) => { if (!dropdownRef.current?.contains(event.target as Node)) setDropdown(false); };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [dropdown]);
  useEffect(() => { if (!p.expanded) setDropdown(false); }, [p.expanded]);
  const toggle = (key: string) => p.onChange({ ...p.value, subscriptionKeys: p.value.subscriptionKeys.includes(key) ? p.value.subscriptionKeys.filter(item => item !== key) : [...p.value.subscriptionKeys, key] });
  const resolvedName = p.value.nameOverride.trim() || p.ruleName.trim() || "未命名转发节点";
  const disabled = !!p.loading || !!p.loadError;
  const inputId = `${regionId}-name`;
  const runPendingAdoption=async()=>{
    if (!p.source.ruleId) return;
    const result=await pendingAdoption.resolve(p.source.ruleId);
    if (result&&JSON.stringify(valueRef.current)===JSON.stringify(result.previous)) (p.onSavedPublication||p.onChange)(result.next);
  };
  const retrySaved=()=>p.awaitingAdoption ? void runPendingAdoption() : p.source.ruleId&&retry.mutate({ruleId:p.source.ruleId});
  const add = () => { if (newName.trim() && !create.isPending) create.mutate({ name: newName.trim(), kind: newKind }); };

  return <section id="rule-subscription-publisher" className={`rounded-xl border transition-colors ${p.value.enabled ? "border-border bg-background" : "border-zinc-200/90 bg-zinc-50/70 dark:border-zinc-800 dark:bg-zinc-950/50"}`}>
    <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
      <button type="button" aria-expanded={p.expanded} aria-controls={regionId} onClick={() => p.onExpandedChange(!p.expanded)} className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500/40">
        <ChevronDown className={`size-4 shrink-0 text-zinc-400 transition-transform ${p.expanded ? "" : "-rotate-90"}`} />
        <span className={`grid size-6 shrink-0 place-items-center rounded-md ${p.value.enabled ? "bg-[#5b3a9e] text-white" : "bg-zinc-200/70 text-zinc-500 dark:bg-zinc-800"}`}><Rss className="size-3.5" /></span>
        <span className="min-w-0">
          <span className="flex flex-wrap items-center gap-2"><b className="text-xs">发布到订阅</b><span className="rounded bg-purple-100 px-1.5 py-0.5 text-[10px] font-medium text-[#5b3a9e] dark:bg-purple-500/20 dark:text-purple-300">{p.loading ? "加载中" : p.loadError ? "读取失败" : p.value.enabled ? `已启用 · ${p.value.subscriptionKeys.length} 个订阅${p.awaitingAdoption ? " · 待确认关联" : p.status === "error" ? " · 同步失败" : p.status === "pending" ? " · 待同步" : ""}` : "未启用"}</span></span>
          <span className="block truncate text-[11px] text-muted-foreground">{p.value.enabled ? "保存规则后，将 SS 节点同步至所选订阅" : "开启后可选择接收此节点的订阅"}</span>
        </span>
      </button>
      <Switch aria-label="将此转发生成的 SS 加入订阅" checked={p.value.enabled} disabled={disabled || (!p.value.enabled && !preview.data)} onCheckedChange={enabled => { p.onChange({ ...p.value, enabled }); p.onExpandedChange(enabled); }} className="shrink-0 data-[state=checked]:bg-[#5b3a9e]" />
    </div>
    {p.expanded && <div id={regionId} className="space-y-3 border-t px-3.5 pb-3.5 pt-3">
      {p.loading ? <p className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" />读取已保存的发布配置…</p> : p.loadError ? <div className="text-xs text-destructive">无法读取发布配置。当前转发仍可保存，已有订阅关联不会被覆盖。<Button type="button" variant="link" size="sm" onClick={p.onRetryLoad}>重试</Button></div> : <>
        {!p.value.enabled && <div className="flex items-center justify-between gap-2 rounded-lg border bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground"><span>使用右侧开关启用发布，设置将在保存规则后生效。</span></div>}
        {(p.status === "error" || p.status === "pending") && !p.nodeId && <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-amber-600 dark:text-amber-400"><span>{p.error || "发布尚未完成，系统将自动重试。"}</span>{p.source.ruleId && <button type="button" disabled={retry.isPending||pendingAdoption.busy} onClick={retrySaved}>{p.awaitingAdoption ? "确认关联已有节点" : "重试已保存的发布配置"}</button>}</div>}
        {p.nodeId && <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]"><a className="inline-flex items-center gap-1 text-[#5b3a9e] hover:underline dark:text-purple-300" href={rulePublicationNodeHref(p.nodeId)} target="_blank" rel="noreferrer">查看关联节点 <ExternalLink className="size-3" /></a><span className={p.status === "error" ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground"}>{p.awaitingAdoption ? "等待用户确认，不会自动接管" : p.status === "error" ? "同步失败，系统将自动重试" : p.status === "pending" ? "待同步" : "● 已同步"}</span>{p.status === "error" && p.source.ruleId && <button type="button" disabled={retry.isPending||pendingAdoption.busy} onClick={retrySaved} className="text-primary">{p.awaitingAdoption ? "确认关联已有节点" : "重试同步"}</button>}</div>}
        {p.status === "error" && p.nodeId && p.error && <p role="alert" className="text-xs text-amber-600 dark:text-amber-400">{p.error}</p>}
        {p.status === "error" && !!p.conflictNodeIds?.length && <div className="flex flex-wrap gap-2">{p.conflictNodeIds.map(id => <a key={id} href={rulePublicationNodeHref(id)} target="_blank" rel="noreferrer" className="text-xs text-primary hover:underline">查看冲突节点 #{id} ↗</a>)}</div>}
        <fieldset disabled={!p.value.enabled} className="min-w-0 space-y-3 disabled:opacity-60">
        <div>
          <div className="mb-1 flex items-center justify-between gap-2"><label htmlFor={inputId} className="text-xs font-medium">节点名称</label><span className="max-w-[65%] truncate text-[11px] text-muted-foreground">保存后：<span className="font-medium text-[#5b3a9e] dark:text-purple-300">{resolvedName}</span></span></div>
          <div className="relative"><Input id={inputId} value={p.value.nameOverride} onChange={event => p.onChange({ ...p.value, nameOverride: event.target.value })} placeholder={p.ruleName || "输入订阅中显示的节点名称"} maxLength={128} className="h-8 rounded-lg pr-8 text-[13px] placeholder:text-muted-foreground/60 focus:placeholder:text-transparent" />{p.value.nameOverride.length > 0 && <button type="button" aria-label="清空节点名称以跟随转发名称" title="清空以跟随当前转发名称" onClick={() => p.onChange({ ...p.value, nameOverride: "" })} className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground"><X className="size-3.5" /></button>}</div>
          <p className="mt-1 text-[11px] text-muted-foreground">留空跟随当前转发名称</p>
        </div>
        <div ref={dropdownRef} onKeyDown={event => { if (event.key === "Escape" && dropdown) { event.preventDefault(); event.stopPropagation(); setDropdown(false); } }}>
          <div className="mb-1.5 flex items-center justify-between"><span className="text-xs font-medium">选择订阅</span><span className={`text-[11px] ${p.value.enabled && !p.value.subscriptionKeys.length ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground"}`}>{p.value.enabled && !p.value.subscriptionKeys.length ? "请至少选择一个订阅" : `已选 ${p.value.subscriptionKeys.length} 个订阅`}</span></div>
          <div className={`flex min-h-[38px] flex-wrap items-center gap-1.5 rounded-lg border bg-background p-1.5 ${p.value.enabled && !p.value.subscriptionKeys.length ? "border-amber-400/80" : ""}`}>
            {p.value.subscriptionKeys.filter(key => options.data && !options.data.some(s => s.key === key)).map(key => <span key={key} className="inline-flex max-w-full items-center gap-1 rounded-md border border-purple-200/80 bg-purple-50 py-0.5 pl-2.5 pr-1.5 text-xs font-medium text-[#5b3a9e] dark:border-purple-500/30 dark:bg-purple-500/20 dark:text-purple-200"><span className="truncate">{options.data?.find(s => s.key === key)?.name || (options.isFetching ? "加载中…" : `订阅 ${key}`)}</span><button type="button" aria-label={`移除订阅 ${key}`} onClick={() => toggle(key)}><X className="size-3.5" /></button></span>)}
            <button type="button" aria-label="选择目标订阅" aria-expanded={dropdown} aria-controls={`${regionId}-subscriptions`} onClick={() => setDropdown(!dropdown)} className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-muted"><span className="truncate">{options.data?.filter(s => p.value.subscriptionKeys.includes(s.key)).map(s => s.name).join("、") || (p.value.subscriptionKeys.length ? `已选 ${p.value.subscriptionKeys.length} 个订阅` : "请选择目标订阅")}</span><ChevronDown className={`size-3 transition-transform ${dropdown ? "rotate-180" : ""}`} /></button>
          </div>
          {dropdown && <div id={`${regionId}-subscriptions`} className="mt-1.5 rounded-lg border bg-background p-2">
            {options.isFetching && <p className="p-2 text-xs text-muted-foreground">加载订阅…</p>}
            {options.isError && <p className="p-2 text-xs text-destructive">订阅加载失败 <button type="button" className="underline" onClick={() => void options.refetch()}>重试</button></p>}
            {options.data?.length === 0 && <p className="p-2 text-xs text-muted-foreground">暂无可选订阅，可在下方新建。</p>}
            <div className="max-h-36 space-y-0.5 overflow-y-auto">
              {(["client", "raw"] as const).filter(kind => options.data?.some(s => s.kind === kind)).map(kind => <div key={kind}><p className="px-2.5 py-1 text-[10px] text-muted-foreground">{kind === "client" ? "客户端订阅" : "原始节点订阅"}</p>{options.data?.filter(s => s.kind === kind).map(s => <label key={s.key} className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs hover:bg-muted"><span className="flex min-w-0 items-center gap-2"><input type="checkbox" checked={p.value.subscriptionKeys.includes(s.key)} onChange={() => toggle(s.key)} className="size-3.5 accent-[#5b3a9e]" /><span className="truncate">{s.name}</span></span><span className="shrink-0 text-[11px] text-muted-foreground">{s.nodeCount} 节点</span></label>)}</div>)}
            </div>
            <details className="mt-1.5 border-t pt-2"><summary className="cursor-pointer text-xs font-medium text-primary">新建订阅</summary>
            <p className="my-2 text-xs text-muted-foreground">新订阅将立即创建，取消编辑规则不会删除它。</p>
            <div className="flex flex-wrap items-center gap-1.5"><select aria-label="新建订阅类型" value={newKind} onChange={event => setNewKind(event.target.value as "client" | "raw")} className="h-7 rounded-md border bg-background px-1 text-[11px]"><option value="client">客户端订阅</option><option value="raw">原始节点订阅</option></select><Input aria-label="新建订阅名称" value={newName} maxLength={128} onChange={event => setNewName(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); add(); } }} placeholder="新建订阅…" className="h-7 min-w-20 flex-1 text-xs" /><Button type="button" size="sm" disabled={!newName.trim() || create.isPending} onClick={add} className="h-7 gap-1 bg-[#5b3a9e] px-2.5 text-xs text-white hover:bg-[#4e3189]">{create.isPending ? <Loader2 className="size-3 animate-spin" /> : <Plus className="size-3" />}创建并选中</Button></div></details>
          </div>}
        </div>
        </fieldset>
        <details key={preview.data ? "ready" : "unavailable"} open={!preview.data} className="border-t pt-2"><summary className="cursor-pointer text-xs font-medium">发布预览</summary><div className="mt-2">
          {preview.data ? <div className="space-y-1.5 rounded-lg border bg-background p-2.5 text-xs"><div className="flex flex-wrap justify-between gap-2"><span className="text-muted-foreground">地址：</span><code className="break-all font-medium">{preview.data.entry.includes(":") ? `[${preview.data.entry}]` : preview.data.entry}:{p.source.sourcePort || "保存时分配"}</code></div><div className="flex flex-wrap justify-between gap-2"><span className="text-muted-foreground">协议：</span><span className="font-mono"><b className="text-[#5b3a9e] dark:text-purple-300">SS</b> · {preview.data.method}</span></div><div className="flex flex-wrap justify-between gap-2"><span className="text-muted-foreground">认证：</span><span className="inline-flex items-center gap-1"><ShieldCheck className="size-3.5 shrink-0 text-emerald-500" />最终落地 SS：{preview.data.serviceName}</span></div><p className="text-[10px] text-muted-foreground">固定使用当前转发入口，不受“复制链接地址”选项影响。</p></div> : <p className="flex items-start gap-1.5 rounded-lg border p-2.5 text-xs text-muted-foreground"><AlertCircle className="mt-0.5 size-3.5 shrink-0" />{preview.isFetching ? "正在解析当前转发的最终 SS…" : preview.error?.message || "请先完成转发及最终落地 SS 配置"}</p>}
        </div></details>
        <p className="flex items-start gap-1.5 pt-0.5 text-[11px] text-muted-foreground"><RefreshCw className="mt-0.5 size-3 shrink-0 text-[#5b3a9e]" />发现已有节点会先弹窗确认，取消不改旧节点；保存后同步，客户端需刷新订阅获取新配置。</p>
      </>}
    </div>}
  </section>;
}
