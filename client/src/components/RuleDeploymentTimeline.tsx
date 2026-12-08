import type { RuleDeployment, RuleDeploymentEndpoint, RuleDeploymentStep, RuleDeploymentTask } from "@shared/ruleDeployment";

const taskLabel = {
  add: "新增转发规则",
  reapply: "重新应用转发规则",
  retire: "清理退役规则",
  retain: "沿用转发规则",
} as const;

function endpointLabel(endpoint: RuleDeploymentEndpoint, kind: RuleDeploymentTask["kind"]) {
  const listener = `:${endpoint.sourcePort}${endpoint.protocol ? `/${endpoint.protocol.toUpperCase()}` : ""}`;
  const tool = endpoint.forwardType ? ` · ${endpoint.forwardType}` : "";
  const host = endpoint.targetIp.includes(":") ? `[${endpoint.targetIp}]` : endpoint.targetIp;
  const target = host && endpoint.targetPort ? ` → ${host}:${endpoint.targetPort}` : "";
  return kind === "retire" ? `${listener}${tool}` : `${listener}${tool}${target}`;
}

function labelStep(task: RuleDeploymentTask, step: RuleDeploymentStep) {
  const taskName = taskLabel[task.kind];
  const endpoint = endpointLabel(step.endpoint ?? task.endpoint, task.kind);
  switch (step.kind) {
    case "dispatch":
      return { actor: `面板 → ${task.hostName}`, text: `已下发：${taskName} ${endpoint}`, tone: "text-sky-200" };
    case "resend":
      return { actor: `面板 → ${task.hostName}`, text: `再次下发：${taskName} ${endpoint}`, tone: "text-sky-200" };
    case "succeeded":
      return { actor: `Agent · ${task.hostName}`,
        text: `${taskName}${step.detail?.startsWith("Agent 沿用已匹配") ? "：沿用已匹配的本机状态" : "任务完成"} · ${endpoint}`, tone: "text-emerald-300" };
    case "failed":
      return { actor: `Agent · ${task.hostName}`, text: `${taskName}任务失败 · ${endpoint}`, tone: "text-rose-300" };
    case "skipped":
      return { actor: `Agent · ${task.hostName}`, text: `跳过${taskName} · ${endpoint}`, tone: "text-amber-300" };
    case "snapshot":
      return { actor: `Agent 快照 · ${task.hostName}`, text: `核对${taskName} · ${endpoint}`, tone: "text-sky-200" };
    case "released":
      return { actor: `面板 · ${task.hostName}`, text: `已释放旧规则的端口预留 · ${endpoint}`, tone: "text-emerald-300" };
    case "reassigned":
      return { actor: `面板 · ${task.hostName}`, text: `${step.detail ? "同端口仍被占用" : "同端口已由其他监听或新配置接管"}，未标记为空闲 · ${endpoint}`, tone: "text-amber-300" };
  }
}

type LogLine = { key: string; at: number; order?: number; actor: string; text: string; tone?: string; detail?: string; taskId?: number; sourceId?: number };

export function RuleDeploymentTimeline({ deployment, hostId }: { deployment: RuleDeployment; hostId?: string }) {
  const { tasks, supersededAt } = deployment;
  const retained = tasks.filter(task => task.state === "retained").length;
  const actionCount = tasks.length - retained;
  const waiting = tasks.filter(task => (!supersededAt || task.kind === "retire")
    && (task.state === "queued" || task.state === "dispatched" || task.state === "awaiting_release"));
  const failed = tasks.filter(task => task.state === "failed").length;
  const completed = tasks.filter(task => task.state === "succeeded").length;
  const skipped = tasks.filter(task => task.state === "skipped").length;
  const visibleWaiting = waiting.filter(task => !hostId || String(task.hostId) === hostId);
  const waitingToSend = visibleWaiting.filter(task => task.state === "queued").length;
  const waitingForResult = visibleWaiting.filter(task => task.state === "dispatched").length;
  const waitingForRelease = visibleWaiting.filter(task => task.state === "awaiting_release").length;
  const observed = tasks.filter(task => task.state === "snapshot").length;
  const allActionsConfirmed = !supersededAt && actionCount > 0 && completed === actionCount;
  const lines: LogLine[] = [
    { key: "started", at: deployment.startedAt, actor: "面板", text: `启动转发链重建 #${deployment.id}` },
    { key: "saved", at: deployment.savedAt, actor: "面板", text: actionCount ? `配置保存完成，生成 ${actionCount} 项部署任务` : "配置保存完成；没有需要下发的监听变更" },
  ];
  for (const task of tasks) {
    if (hostId && String(task.hostId) !== hostId) continue;
    const meta = { taskId: task.id, sourceId: task.sourceId };
    const endpoint = endpointLabel(task.endpoint, task.kind);
    const oldEndpoint = task.previous ? endpointLabel(task.previous, task.kind) : "";
    lines.push({ ...meta, key: `plan:${task.id}`, at: deployment.savedAt, actor: `面板 · ${task.hostName}`,
      text: task.kind === "retain" ? `配置未变，沿用 ${endpoint}（不代表已运行）` : `已排队：${taskLabel[task.kind]} ${endpoint}`,
      detail: oldEndpoint && oldEndpoint !== endpoint ? `原配置 ${oldEndpoint}` : undefined,
    });
    if (task.earlierStepsOmitted) lines.push({ ...meta, key: `omitted:${task.id}`, at: task.steps[0]?.at ?? deployment.savedAt, actor: "面板", text: "该任务此前还有重试记录，此处仅展示最近的步骤" });
    for (const step of task.steps) lines.push({ ...meta, key: `step:${task.id}:${step.at}:${step.order}`, at: step.at, order: step.order, ...labelStep(task, step), detail: step.detail });
  }
  if (supersededAt) lines.push({ key: "superseded", at: supersededAt, actor: "面板", text: "已保存后续变更；旧规则清理仍归入本次任务", tone: "text-amber-300" });
  lines.sort((a, b) => a.at - b.at || (a.order ?? 0) - (b.order ?? 0));
  return <>
    <p className="border-b border-slate-800 px-3 py-2 text-slate-300" role="status">
      {actionCount ? `Agent 回报成功 ${completed} 项${failed ? ` · 失败 ${failed} 项` : ""}${skipped ? ` · 跳过 ${skipped} 项` : ""}${observed ? ` · 快照核对 ${observed} 项` : ""}${waiting.length ? ` · 待确认 ${waiting.length} 项` : ""}` : "无需下发"}
      {retained > 0 && ` · 沿用 ${retained} 项`}
      {supersededAt ? " · 已有后续变更" : failed > 0 ? " · 本次重建未完成" : ""}
      。下发不等于开始执行，回报不等于链路可达。
    </p>
    <ol>{lines.map(line => <li key={line.key} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 break-words border-b border-slate-800/75 px-3 py-2 last:border-0">
      <time dateTime={new Date(line.at).toISOString()} className="shrink-0 text-slate-400">{new Date(line.at).toLocaleString(undefined, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}</time>
      <span className="max-w-full break-words text-sky-200">[{line.actor}{line.taskId ? ` · 任务 #${line.taskId} · 子规则 #${line.sourceId}` : ""}]</span>
      <span className={`min-w-0 break-words ${line.tone ?? "text-slate-100"}`}>{line.text}</span>
      {line.detail && <span className="min-w-0 break-words text-slate-300">— {line.detail}</span>}
    </li>)}</ol>
    {visibleWaiting.length > 0 && <p className="border-t border-slate-800 px-3 py-2 text-slate-400">
      {[waitingToSend ? `${waitingToSend} 项排队中，等待下发` : "", waitingForResult ? `${waitingForResult} 项已下发，等待 Agent 回报` : "", waitingForRelease ? `${waitingForRelease} 项等待旧端口预留确认` : ""].filter(Boolean).join("；")}。
    </p>}
    {allActionsConfirmed && <p className="border-t border-slate-800 px-3 py-2 text-emerald-300">
      本次下发任务均已收到成功回报{retained ? "；沿用项未重新验证" : ""}。
    </p>}
  </>;
}
