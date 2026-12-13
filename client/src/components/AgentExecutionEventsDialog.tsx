import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, FileText, Pause, Play, Terminal } from "lucide-react";
import { useMobileAdminLayout } from '@/mobile-admin/layoutContext';
import { AgentDispatchProgressPanel, AgentExecutionChecksPanel } from "@/components/AgentExecutionChecksPanel";
import { RuleDeploymentTimeline } from "@/components/RuleDeploymentTimeline";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { AgentExecutionEventsTarget, AgentExecutionEventsView, AgentExecutionFollow } from "@/lib/agentExecutionEventsView";
import { pollingInterval } from "@/lib/polling";
import { trpc } from "@/lib/trpc";
import { cn } from "@/lib/utils";
import { AGENT_EXECUTION_EVENT_LIMIT, AGENT_EXECUTION_EVENT_RETENTION_DAYS, type AgentExecutionEvent, type AgentExecutionTargetKind } from "@shared/agentExecutionEvents";

const followLabel: Record<AgentExecutionFollow, string> = {
  create: "新建请求已提交",
  rebuild: "重建请求已提交",
  sync: "规则同步请求已提交",
  migration: "迁移部署请求已提交",
};

export function AgentExecutionEventsButton({ onClick, className }: { onClick: () => void; className?: string }) {
  return <Button type="button" variant="ghost" size="icon" className={cn("size-8", className)} title="查看 Agent 事件" aria-label="查看 Agent 事件" onClick={onClick}><FileText className="size-3.5" /></Button>;
}

const outcomeDisplay = {
  succeeded: { label: "成功", className: "text-emerald-300" },
  failed: { label: "失败", className: "text-rose-300" },
  skipped: { label: "跳过", className: "text-amber-300" },
};

function denied(code: string | undefined) {
  return code === "NOT_FOUND" || code === "FORBIDDEN" || code === "UNAUTHORIZED";
}

function AgentExecutionLine({ event, targetKind }: { event: AgentExecutionEvent; targetKind: AgentExecutionTargetKind }) {
  const mobile = useMobileAdminLayout();
  const result = outcomeDisplay[event.outcome];
  const dateLabel = new Date(event.recordedAt).toLocaleString(undefined, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  const scope = targetKind === "forward_group" ? ` · 规则 #${event.resourceId}` : "";
  const child = targetKind !== "landing" && event.sourceId !== null && event.sourceId !== event.resourceId ? ` · 子规则 #${event.sourceId}` : "";
  const operation = targetKind === "landing" ? (event.operation === "apply" ? "启动/应用服务" : "停止/清理服务") : (event.operation === "apply" ? "应用转发规则" : "移除转发规则");
  const detail = event.detail || (event.outcome === "failed" ? "未提供可展示的错误详情" : "");
  if (mobile) return <li className="space-y-1 border-b p-3 last:border-0"><div className="flex items-baseline justify-between gap-3"><strong className="text-sm">{operation}</strong><span className={event.outcome === 'failed' ? 'text-destructive' : event.outcome === 'succeeded' ? 'text-emerald-600' : 'text-muted-foreground'}>{result.label}</span></div><p className="break-words">{event.hostName}{scope}{child}</p><time className="text-muted-foreground" dateTime={event.recordedAt}>{dateLabel}</time>{detail && <p className="break-words text-muted-foreground">{detail}</p>}</li>;
  return <li className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 break-words border-b border-slate-800/75 px-3 py-2 last:border-0">
    <time dateTime={event.recordedAt} className="whitespace-nowrap text-slate-400">{dateLabel}</time>
    <span className="max-w-full break-words text-sky-200">[{event.hostName}{scope}{child}]</span>
    <span>{operation}</span>
    <span className={result.className}>{result.label}</span>
    {detail && <span className="min-w-0 text-slate-300">— {detail}</span>}
  </li>;
}

export function AgentExecutionEventsDialog({ view, onClose }: { view: AgentExecutionEventsView; onClose: () => void }) {
  const mobile = useMobileAdminLayout();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const target = view.targets[selectedIndex] ?? view.targets[0];
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent data-admin-editor={mobile || undefined} className={mobile ? 'flex min-h-0 flex-col gap-3 overflow-y-auto bg-background p-3' : 'flex max-h-[90svh] min-h-0 max-w-3xl flex-col gap-3'}>
      <DialogHeader className="min-w-0 shrink-0 pr-9 text-left">
        <DialogTitle className="flex min-w-0 items-center gap-2"><Terminal className="size-5 shrink-0 text-primary" /><span className="truncate" title={target.name}>Agent 事件 · {target.name}</span></DialogTitle>
        <DialogDescription>历史回报只记录 Agent 的执行结果，最近 {AGENT_EXECUTION_EVENT_RETENTION_DAYS} 天最多显示 {AGENT_EXECUTION_EVENT_LIMIT} 条。转发链规则重建的任务流水单独查看。</DialogDescription>
      </DialogHeader>
      {view.follow && <p className="shrink-0 rounded-md border bg-muted/20 px-2.5 py-2 text-xs">
        <b>{followLabel[view.follow]}</b>。{target.deploymentId ? "本次流水分别记录面板下发与 Agent 回报。" : "下方是该资源最近的批次和回报，历史记录不代表本次部署成功。"}
      </p>}
      {view.targets.length > 1 && <label className="flex min-w-0 shrink-0 items-center gap-2 text-xs text-muted-foreground">
        <span className="shrink-0">查看资源（{view.targets.length}）</span>
        <select aria-label="选择要查看事件的资源" value={selectedIndex} onChange={event => setSelectedIndex(Number(event.currentTarget.value))}
          className="h-8 min-w-0 flex-1 rounded-md border bg-background px-2 text-foreground">
          {view.targets.map((item, index) => <option key={`${item.kind}:${item.id}`} value={index}>{item.name} · #{item.id}</option>)}
        </select>
      </label>}
      <AgentExecutionEventsContent key={`${target.kind}:${target.id}:${target.deploymentId ?? "latest"}`} target={target} followingDeployment={!!view.follow} />
    </DialogContent>
  </Dialog>;
}

function AgentExecutionEventsContent({ target, followingDeployment }: { target: AgentExecutionEventsTarget; followingDeployment: boolean }) {
  const mobile = useMobileAdminLayout();
  const [paused, setPaused] = useState(false);
  const [checkOpen, setCheckOpen] = useState(false);
  const [hostId, setHostId] = useState("");
  const [showHistory, setShowHistory] = useState(false);
  const screen = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  // An automatic follow without a journal ID is for a different operation
  // (e.g. create or manual sync), not the last saved chain edit.
  const mayShowDeployment = target.kind === "rule" && (!followingDeployment || target.deploymentId !== undefined);
  const deployment = trpc.agentExecutionEvents.deployment.useQuery({ id: target.id, deploymentId: target.deploymentId }, {
    enabled: mayShowDeployment,
    refetchInterval: query => pollingInterval("live", !paused && !showHistory && !checkOpen
      && !!(query.state.data || target.deploymentId) && !denied(query.state.error?.data?.code)),
    refetchOnWindowFocus: !paused && !showHistory && !checkOpen,
    refetchOnReconnect: !paused && !showHistory && !checkOpen,
    refetchOnMount: followingDeployment ? "always" : true,
    refetchIntervalInBackground: false,
    retry: false,
    gcTime: 0,
  });
  const hasDeploymentView = mayShowDeployment && !!(target.deploymentId || deployment.data);
  const showingDeployment = hasDeploymentView && !showHistory;
  const query = trpc.agentExecutionEvents.list.useQuery({ kind: target.kind, id: target.id }, {
    enabled: !showingDeployment,
    refetchInterval: query => pollingInterval("live", !paused && !denied(query.state.error?.data?.code)),
    refetchOnWindowFocus: !paused,
    refetchOnReconnect: !paused,
    refetchIntervalInBackground: false,
    retry: false,
    gcTime: 0,
    // A deployment can report between the response and opening the dialog.
    refetchOnMount: followingDeployment ? "always" : true,
  });
  const activeQuery = showingDeployment ? deployment : query;
  const accessDenied = denied(activeQuery.error?.data?.code);
  const overview = trpc.agentExecutionEvents.overview.useQuery({ kind: target.kind, id: target.id }, {
    enabled: !accessDenied,
    refetchInterval: overview => pollingInterval("fast", !paused && !accessDenied && (!showingDeployment || checkOpen) && !denied(overview.state.error?.data?.code)),
    refetchOnWindowFocus: !paused,
    refetchIntervalInBackground: false,
    retry: false,
    gcTime: 0,
    refetchOnMount: followingDeployment ? "always" : true,
  });
  const canRunChecks = !accessDenied && !denied(overview.error?.data?.code) && overview.data?.canRunChecks === true;
  const showingChecks = canRunChecks && checkOpen;
  const events = accessDenied ? undefined : query.data;
  const activeDeployment = showingDeployment && !accessDenied ? deployment.data : null;
  const scopedHosts = showingDeployment ? activeDeployment?.tasks : events;
  const hostOptions = useMemo(() => Array.from(new Map(scopedHosts?.map(event => [String(event.hostId), event.hostName])).entries()), [scopedHosts]);
  const visible = useMemo(() => events?.filter(event => !hostId || String(event.hostId) === hostId) || [], [events, hostId]);
  useEffect(() => {
    if (following.current && screen.current) screen.current.scrollTop = screen.current.scrollHeight;
  }, [visible, activeDeployment, hostId, showingChecks]);

  const togglePaused = () => {
    if (paused) void activeQuery.refetch();
    setPaused(!paused);
  };
  const switchFeed = (history: boolean) => {
    setShowHistory(history);
    setHostId("");
    following.current = true;
  };
  const empty = accessDenied ? "此资源不存在或无权查看 Agent 事件。"
    : showingDeployment ? (deployment.isLoading ? "正在读取本次任务…"
      : deployment.isError ? "读取任务流水失败。" : "没有找到本次任务记录，不会使用历史回报补齐。")
    : query.isLoading ? "正在加载 Agent 事件…"
    : query.isError ? "读取 Agent 事件失败。"
    : hostId ? "所选主机暂无最近的执行回报。"
    : followingDeployment && target.kind === "forward_group" && overview.isSuccess && !overview.data.targets.length
      ? "此资源暂无需要下发的转发规则。仅保存链路资源，不会部署监听。"
    : followingDeployment ? "正在等待 Agent 执行回报。收到实际结果后，这里才会出现记录。"
    : "暂无 Agent 执行回报。只有收到实际执行结果后，这里才会出现记录。";

  return <>
      {!accessDenied && !denied(overview.error?.data?.code) && <div className="flex shrink-0 items-start gap-2">
        {showingDeployment ? <span className="grow" /> : <AgentDispatchProgressPanel hosts={overview.data?.hosts ?? []} targets={overview.data?.targets ?? []} events={events ?? []}
          loading={overview.isLoading} readError={overview.isError} truncated={overview.data?.truncated ?? false} initiallyOpen={followingDeployment} />}
        {canRunChecks && <Button size="sm" variant="outline" className="h-8 shrink-0 gap-1.5" aria-expanded={showingChecks} onClick={() => setCheckOpen(value => !value)}>
          {showingChecks ? (showingDeployment ? "返回本次任务" : "返回历史事件") : <>预设检查<ChevronDown className="size-3.5" /></>}
        </Button>}
      </div>}
      {canRunChecks && <AgentExecutionChecksPanel key={`${target.kind}:${target.id}`} target={target} targets={overview.data?.targets ?? []} truncated={overview.data?.truncated ?? false} visible={showingChecks} />}
      {!showingChecks && <><div className="flex shrink-0 flex-wrap items-center gap-2 text-xs">
        {!accessDenied && hasDeploymentView && <div role="group" aria-label="事件视图" className="flex gap-1">
          <Button size="sm" variant={showingDeployment ? "secondary" : "ghost"} className="h-8" aria-pressed={showingDeployment} onClick={() => switchFeed(false)}>{target.deploymentId ? "本次任务" : "最近一次重建"}</Button>
          <Button size="sm" variant={showHistory ? "secondary" : "ghost"} className="h-8" aria-pressed={showHistory} onClick={() => switchFeed(true)}>历史回报</Button>
        </div>}
        <span role="status" className={activeQuery.isError ? "text-destructive" : "text-muted-foreground"}>
          {accessDenied ? "无查看权限" : activeQuery.isError ? (events?.length || activeDeployment ? "刷新失败，保留上次记录" : "刷新失败") : paused ? "刷新已暂停" : "自动刷新 · 2 秒"}
        </span>
        {!accessDenied && <Button size="sm" variant="outline" className="ml-auto h-8 gap-1.5" onClick={togglePaused}>{paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}{paused ? "继续刷新" : "暂停刷新"}</Button>}
        {(hostOptions.length > 1 || hostId) && <select aria-label="按主机筛选" value={hostId} onChange={event => { following.current = true; setHostId(event.currentTarget.value); }} className="h-8 max-w-40 rounded-md border bg-background px-2 text-xs">
          <option value="">全部主机</option>
          {hostId && !hostOptions.some(([id]) => id === hostId) && <option value={hostId}>主机 #{hostId}</option>}
          {hostOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>}
      </div>
      <div ref={screen} role="log" aria-label={showingDeployment ? "本次任务流水" : "Agent 执行回报"} aria-live="off" tabIndex={0} onScroll={event => {
        const node = event.currentTarget;
        following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
      }} className={mobile && !showingDeployment ? 'min-h-44 flex-1 overflow-y-auto overscroll-contain rounded-xl border bg-card text-xs' : 'h-[min(50svh,28rem)] min-h-0 overflow-y-auto overscroll-contain rounded-md border border-slate-800 bg-slate-950 font-mono text-xs leading-relaxed text-slate-100'}>
        {activeDeployment ? <RuleDeploymentTimeline deployment={activeDeployment} hostId={hostId} />
          : !showingDeployment && visible.length ? <ol>{visible.map(event => <AgentExecutionLine key={event.id} event={event} targetKind={target.kind} />)}</ol>
            : <p className="p-4 text-slate-400">{empty}</p>}
      </div></>}
  </>;
}
