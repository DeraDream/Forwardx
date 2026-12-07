import { useEffect, useRef, useState } from "react";
import { Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { pollingInterval } from "@/lib/polling";
import { trpc } from "@/lib/trpc";
import type { AgentExecutionEvent, AgentExecutionTargetKind } from "@shared/agentExecutionEvents";
import {
  READ_ONLY_CHECK_LABELS,
  type AgentDispatchProgress,
  type AgentExecutionCheckTarget,
  type ReadOnlyCheckPreset,
  type ReadOnlyCheckResult,
} from "@shared/agentReadOnlyChecks";

const phaseLabel = {
  unknown: "暂无可确认的批次",
  awaiting_receipt: "未确认收到",
  awaiting_apply: "已收到，等待应用",
  applied: "批次已确认应用",
};

const checkStatusLabel = {
  pending: "等待 Agent 确认", running: "读取中", success: "检查完成", warning: "检查完成，需留意", error: "未能完成", timeout: "检查超时",
};

function checking(result?: ReadOnlyCheckResult) {
  return result?.status === "pending" || result?.status === "running";
}

function revision(value: number | null) {
  return value === null ? "—" : `#${value}`;
}

function localTime(value: string) {
  return new Date(value).toLocaleString();
}

export function AgentDispatchProgressPanel({ hosts, targets, events, loading }: {
  hosts: AgentDispatchProgress[];
  targets: AgentExecutionCheckTarget[];
  events: AgentExecutionEvent[];
  loading: boolean;
}) {
  const applied = hosts.filter(host => host.phase === "applied").length;
  const lastPerSource = new Map(events.filter(event => event.sourceId !== null).map(event => [`${event.hostId}:${event.sourceId}`, event] as const));
  return <details className="min-w-0 flex-1 rounded-md border bg-muted/20 text-xs">
    <summary className="cursor-pointer px-2.5 py-2 font-medium">
      下发进度 <span className="ml-1 font-normal text-muted-foreground">{loading ? "读取中…" : hosts.length ? `${applied}/${hosts.length} 台批次已确认` : "暂无执行节点"}</span>
    </summary>
    <div className="max-h-36 overflow-y-auto border-t px-2.5 py-2">
      <p className="mb-2 text-muted-foreground">主机批次和单条规则回报分开显示；不重新部署，也不探测链路。</p>
      <ul className="space-y-2.5">
        {hosts.map(host => <li key={host.hostId} className="min-w-0">
          <div className="flex flex-wrap items-baseline gap-x-2"><b className="break-all">{host.hostName}</b><span>{phaseLabel[host.phase]}</span></div>
          <div className="text-muted-foreground" title={host.dispatchedAt ? localTime(host.dispatchedAt) : undefined}>
            最近下发 {revision(host.revision)} · 已接收 {revision(host.receivedRevision)} · 已应用 {revision(host.appliedRevision)}
          </div>
          {targets.filter(target => target.hostId === host.hostId).map(target => {
            const event = lastPerSource.get(`${host.hostId}:${target.sourceId}`);
            return <div key={target.sourceId} className="mt-0.5 break-words text-muted-foreground" title={event ? localTime(event.recordedAt) : undefined}>
              {target.label}：{event ? `最近回报 ${event.operation === "apply" ? "应用" : "移除"}${event.outcome === "succeeded" ? "成功" : event.outcome === "failed" ? "失败" : "跳过"}` : "当前日志窗口无回报"}
            </div>;
          })}
        </li>)}
      </ul>
    </div>
  </details>;
}

export function AgentExecutionChecksPanel({ target, targets, visible, truncated }: {
  target: { kind: AgentExecutionTargetKind; id: number };
  targets: AgentExecutionCheckTarget[];
  visible: boolean;
  truncated: boolean;
}) {
  const [sourceId, setSourceId] = useState("");
  const [presetId, setPresetId] = useState<ReadOnlyCheckPreset | "">("");
  const [started, setStarted] = useState<ReadOnlyCheckResult>();
  const output = useRef<HTMLDivElement>(null);
  const selected = targets.find(item => String(item.sourceId) === sourceId) ?? (targets.length === 1 ? targets[0] : undefined);
  const preset = selected?.presets.find(item => item.id === presetId) ?? selected?.presets[0];
  const start = trpc.agentExecutionEvents.startCheck.useMutation({ onSuccess: setStarted });
  const live = trpc.agentExecutionEvents.checkResult.useQuery({ taskId: started?.id ?? "00000000-0000-4000-8000-000000000000" }, {
    enabled: visible && checking(started),
    refetchInterval: query => pollingInterval("realtime", visible && checking(query.state.data ?? started)
      && !["NOT_FOUND", "UNAUTHORIZED", "FORBIDDEN"].includes(query.state.error?.data?.code ?? "")),
    refetchIntervalInBackground: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    retry: false,
    gcTime: 0,
  });
  const result = live.data ?? started;
  const running = checking(result) && !live.isError;
  useEffect(() => {
    if (visible && output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [result, visible]);

  const run = () => {
    if (!selected || !preset || running || start.isPending) return;
    setStarted(undefined);
    start.mutate({ target, sourceId: selected.sourceId, preset: preset.id });
  };

  return <section hidden={!visible} className={visible ? "flex min-h-0 flex-1 flex-col gap-2.5" : "hidden"} aria-label="预设检查">
    <div className="flex shrink-0 flex-wrap items-end gap-2">
      <label className="min-w-0 flex-1 basis-48 text-xs text-muted-foreground">
        执行主机 / 规则
        <select aria-label="执行主机 / 规则" value={selected?.sourceId ?? ""} disabled={running || start.isPending}
          onChange={event => { setSourceId(event.target.value); setPresetId(""); setStarted(undefined); start.reset(); }} className="mt-1 h-9 w-full min-w-0 rounded-md border bg-background px-2 text-xs text-foreground">
          {!selected && <option value="">{targets.length ? "选择要检查的主机和规则" : "暂无下发的规则或服务"}</option>}
          {targets.map(item => <option key={item.sourceId} value={item.sourceId}>{item.label}{item.light ? "（轻量）" : ""}</option>)}
        </select>
      </label>
      <label className="min-w-0 flex-1 basis-28 text-xs text-muted-foreground">
        预设
        <select aria-label="选择预设检查" value={preset?.id ?? ""} disabled={!selected || running || start.isPending}
          onChange={event => { setPresetId(event.target.value as ReadOnlyCheckPreset); setStarted(undefined); start.reset(); }} className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-xs text-foreground">
          {!preset && <option value="">暂无可用预设</option>}
          {selected?.presets.map(item => <option key={item.id} value={item.id}>{READ_ONLY_CHECK_LABELS[item.id]}{item.source === "snapshot" ? "（最近快照）" : item.source === "lightweight" ? "（外部 DNAT）" : ""}</option>)}
        </select>
      </label>
      <Button size="sm" className="gap-1.5" disabled={!selected || !preset || running || start.isPending} onClick={run}><Play className="size-3.5" />执行检查</Button>
    </div>
    {truncated && <p className="text-xs text-muted-foreground">这里只列出部分规则。其他规则可从各自的规则卡片打开。</p>}
    {selected && !preset && <p className="text-xs text-muted-foreground">该服务或规则没有可用的检查；现场检查需支持此能力的标准 Agent。</p>}
    <div role="status" className="text-xs text-muted-foreground">
      {start.isError ? "检查未启动：请刷新资源，并确认该主机没有其他检查正在执行。"
        : live.isError ? "暂时读不到后续回报，保留已收到的结果。"
        : result ? `${result.hostName} · ${checkStatusLabel[result.status]}${result.observedAt ? ` · ${localTime(result.observedAt)}` : ""}`
        : "只读，不修改规则，也不测试联网。"}
    </div>
    <div ref={output} role="log" aria-label="本次检查输出" aria-live="off" tabIndex={0}
      className="h-[min(40svh,22rem)] min-h-0 overflow-y-auto rounded-md border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-xs leading-6 text-slate-100">
      {result?.lines.length ? result.lines.map((line, index) => <div key={index} className="break-words">{line}</div>)
        : <p className="text-slate-400">{running || start.isPending ? "等待本次检查输出…" : "请选择预设并执行检查。"}</p>}
    </div>
  </section>;
}
