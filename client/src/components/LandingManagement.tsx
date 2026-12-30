import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import QRCode from "qrcode";
import { Activity, ArrowDownToLine, ArrowRightLeft, ArrowUpFromLine, CheckCircle2, ChevronRight, Copy, Fingerprint, GitBranch, Globe2, Link2, Loader2, Pencil, QrCode, RotateCcw, Server, Stethoscope, Trash2, XCircle } from "lucide-react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useConfirmDialog } from "@/components/ui/confirm-dialog";
import { LandingLatencyDialog } from "@/components/LandingLatencyDialog";
import { AgentExecutionEventsButton, AgentExecutionEventsDialog } from "@/components/AgentExecutionEventsDialog";
import { followAgentExecution, type AgentExecutionEventsTarget, type AgentExecutionEventsView } from "@/lib/agentExecutionEventsView";
import { LandingHy2DraftForm } from "@/components/LandingHy2DraftForm";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { HostNetworkProfileDialog } from "@/components/HostNetworkProfileDialog";
import { LatencyRating } from "@/components/LatencyRating";
import { copyTextToClipboard } from "@/lib/clipboard";
import { buildPinnedHy2Uri } from "@/lib/landingHy2Uri";
import { resolveLandingServiceStatus } from "@/lib/landingServiceStatus";
import { resolveReportedRuleDeployment, ruleDeploymentLabel } from "@/lib/forwardRuleStatus";
import { parseShadowsocksUri } from "@/lib/shadowsocksUri";
import { toast } from "sonner";
import { LANDING_SS_METHODS, landingSSCoreChanged, landingSSKeyBytes, landingSSKeyError, type LandingSSMethod } from "@shared/landingSSMethods";

type LandingViewMode = "card" | "compact" | "table";
const normalMethods: readonly string[] = LANDING_SS_METHODS.filter(method => !method.startsWith("2022-"));
const methods2022: readonly string[] = LANDING_SS_METHODS.filter(method => method.startsWith("2022-"));
const DEFAULT_LANDING_LATENCY_TARGET = "https://www.gstatic.com/generate_204";
const base64Url = (value: string) => btoa(unescape(encodeURIComponent(value))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
const endpointOf = (service: any) => String(service?.endpoint || service?.host?.exitIp || service?.host?.ip || "");
const ssUri = (service: any) => {
  const endpoint = endpointOf(service);
  return endpoint && service?.password ? `ss://${base64Url(`${service.method}:${service.password}`)}@${endpoint}:${service.port}#${encodeURIComponent(service.name)}` : "";
};
function formatBytes(value: unknown) {
  const bytes = Number(value || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.max(0, Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1));
  return `${(bytes / 1024 ** index).toFixed(index ? 2 : 0)} ${units[index]}`;
}
function formatRate(value: unknown) {
  const rate = Number(value || 0);
  if (!Number.isFinite(rate) || rate <= 0) return "暂无数据";
  return rate < 1 ? "<1 B/s" : `${formatBytes(rate)}/s`;
}

function landingServiceLink(service: any) {
  if (service?.protocol !== "hy2") return ssUri(service);
  return service.status === "running" ? buildPinnedHy2Uri(service, endpointOf(service), Number(service.port), service.name) : "";
}

function hostPort(address: string, port: number) {
  const host = address.trim();
  return `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;
}
function displayLatencyTarget(service: any) {
  const host = String(service?.latencyTargetHost || "www.gstatic.com").trim();
  const port = Number(service?.latencyTargetPort || 443);
  return port === 443 ? `https://${host}/generate_204` : `${host}:${port}`;
}
function landingStatusBadge(service: any) {
  const status = resolveLandingServiceStatus(service);
  return <Badge variant={status.variant} title={status.title}>{status.label}</Badge>;
}

function Hy2LandingTelemetry({ service }: { service: any }) {
  const traffic = service.traffic;
  const hasSamples = !!service.hasTrafficSamples;
  const latency = service.latestLatencyIsTimeout ? "超时" : service.latestLatencyMs != null ? `${service.latestLatencyMs} ms` : "未采样";
  return <div className="space-y-1 text-xs">
    <div>24H 流量：{hasSamples ? `↓ ${formatBytes(traffic?.bytesOut24h)} / ↑ ${formatBytes(traffic?.bytesIn24h)}` : "未采样"}</div>
    <div>累计：{hasSamples ? formatBytes(Number(traffic?.bytesInTotal || 0) + Number(traffic?.bytesOutTotal || 0)) : "—"}</div>
    <div title={traffic?.lastSampleAt ? new Date(traffic.lastSampleAt).toLocaleString() : undefined}>最近采样速率：↓ {formatRate(traffic?.bytesOutRate)} / ↑ {formatRate(traffic?.bytesInRate)}</div>
    <div title={service.latestLatencyAt ? new Date(service.latestLatencyAt).toLocaleString() : undefined}>落地出口 TCP 延迟：{latency}</div>
  </div>;
}

function LandingProbeDialog({ service, open, onOpenChange }: { service: any | null; open: boolean; onOpenChange: (value: boolean) => void }) {
  const serviceId = Number(service?.id || 0);
  const baseline = String(service?.latestLatencyAt || "");
  const [startedAt, setStartedAt] = useState(0);
  const start = trpc.landing.startLatencyTest.useMutation({ onSuccess: () => setStartedAt(Date.now()), onError: error => toast.error(error.message) });
  const services = trpc.landing.list.useQuery(undefined, { enabled: open && serviceId > 0 && !!startedAt, refetchInterval: startedAt ? 900 : false });
  const current = (services.data || []).find((item: any) => Number(item.id) === serviceId) as any;
  const reportedAt = current?.latestLatencyAt ? new Date(current.latestLatencyAt).getTime() : 0;
  const completed = !!startedAt && reportedAt >= Math.floor(startedAt / 1000) * 1000 && String(current?.latestLatencyAt) !== baseline;
  useEffect(() => { if (!open) setStartedAt(0); }, [open]);
  const latency = completed && !current?.latestLatencyIsTimeout ? Number(current?.latestLatencyMs || 0) : null;
  const isTesting = start.isPending || (!!startedAt && !completed);
  const source = service?.host?.name || service?.name || "落地机";
  const timedOut = completed && current?.latestLatencyIsTimeout;
  const stateText = isTesting ? "探测中" : timedOut ? "超时" : latency !== null ? `${latency} ms` : "待测试";
  const stateClass = isTesting ? "text-foreground" : timedOut ? "text-destructive" : latency !== null ? "text-emerald-600" : "text-muted-foreground";
  const lineClass = isTesting ? "bg-muted-foreground/50 animate-pulse" : timedOut ? "bg-destructive/60" : latency !== null ? "bg-emerald-500" : "bg-border";
  return <Dialog open={open} onOpenChange={onOpenChange}><DialogContent className="max-w-xl"><DialogHeader><DialogTitle className="flex items-center gap-2"><Activity className="h-5 w-5" />延迟探测</DialogTitle><DialogDescription>由落地机 TCP 直连：{service?.latencyTargetHost || "www.gstatic.com"}:{service?.latencyTargetPort || 443}{service?.protocol === "hy2" ? "（不是客户端 HY2 链路延迟）" : ""}</DialogDescription></DialogHeader><div className="py-8"><div className="relative flex items-center justify-between gap-3"><div className="z-10 rounded-lg border bg-card px-3 py-2 text-sm shadow-sm">{source}</div><div className={`absolute left-12 right-12 top-1/2 h-px ${lineClass}`} /><div aria-live="polite" className={`z-10 -mt-10 text-sm font-medium ${stateClass}`}>{stateText}</div><div className="z-10 rounded-lg border bg-card px-3 py-2 text-sm shadow-sm">公网</div></div><div className="mt-12 flex items-center justify-between border-t pt-3 text-sm"><span className="text-muted-foreground">合计</span><span className={`font-medium ${stateClass}`}>{isTesting ? "探测中" : current?.latestLatencyIsTimeout ? "超时" : latency ? `${latency} ms` : "-"}</span></div></div><DialogFooter><Button disabled={isTesting} onClick={() => start.mutate({ id: serviceId })}>{isTesting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Activity className="h-4 w-4" />}{isTesting ? "探测中..." : "链路测试"}</Button></DialogFooter></DialogContent></Dialog>;
}

/** Used inside the unified "add forwarding rule" dialog. `endpoint` is the SS entry IP. */
export type LandingEditService = { id: number; hostId: number; userId: number; isExternal?: boolean; isEnabled?: boolean;
  isFullChainManaged?: boolean; hostPaused?: boolean; landingGroupId?: number | null; name: string; protocol: string; method: string;
  password: string; port: number; endpoint?: string; latencyTargetHost?: string; latencyTargetPort?: number;
  host?: { name?: string; ip?: string; exitIp?: string } };

type LandingCardService = Pick<LandingEditService, "host" | "hostId" | "name" | "endpoint" | "port" | "protocol"> & Parameters<typeof resolveLandingServiceStatus>[0] & {
  hasTrafficSamples?: boolean;
  latestLatencyMs?: number | null;
  latestLatencyIsTimeout?: boolean;
  latestLatencyAt?: Date | string | null;
  traffic?: {
    bytesIn24h?: number;
    bytesOut24h?: number;
    bytesInTotal?: number;
    bytesOutTotal?: number;
    bytesInRate?: number;
    bytesOutRate?: number;
    lastSampleAt?: Date | string | null;
  };
};

import { EditorFooter, EditorNavigation, EditorReview, EditorStep, MobileEditorFlow } from '@/mobile-admin/MobileEditorFlow';
import { useMobileAdminLayout } from '@/mobile-admin/layoutContext';
import { MobileCommands, MobileField, MobileResourceRow } from '@/mobile-admin/MobileResourceRow';

export function LandingServiceCard({ service, link, compact = false, latencyMs, togglePending, onToggle, onCopyAddress, onCopyLink, eventAction, actions }: {
  service: LandingCardService;
  link: string;
  compact?: boolean;
  latencyMs?: number | null;
  togglePending?: boolean;
  onToggle: (isEnabled: boolean) => void;
  onCopyAddress: (address: string) => void;
  onCopyLink: () => void;
  eventAction?: ReactNode;
  actions: ReactNode;
}) {
  const mobileAdmin = useMobileAdminLayout();
  const isHy2 = service.protocol === "hy2";
  const endpoint = endpointOf(service);
  const exitHost = service.isExternal ? endpoint : service.host?.exitIp || service.host?.ip || endpoint;
  const exit = exitHost ? hostPort(exitHost, service.port) : "";
  const linkLabel = isHy2 ? "HY2 直连链接" : "SS 链接";
  // The HY2 password and optional obfuscation password are only revealed by copying the link.
  const linkPreview = isHy2 && link ? `hysteria2://••••••@${hostPort(endpoint, service.port)}` : link;
  const chainLabel = `${service.host?.name || "落地机"} + ${isHy2 ? "HY2" : "SS"}`;
  const visual = resolveLandingServiceStatus(service);
  const dotClass = visual.variant === "default" ? "bg-chart-2 shadow-sm shadow-chart-2/50 animate-pulse" : visual.variant === "destructive" ? "bg-destructive/70 shadow-sm shadow-destructive/40" : "bg-muted-foreground/40";
  const panelClass = compact ? "rounded-md border border-border/50 px-2 py-1.5" : "rounded-md border border-border/50 px-2.5 py-2";
  const traffic = service.traffic;
  const hasSamples = !isHy2 || !!service.hasTrafficSamples;
  const sampledAt = traffic?.lastSampleAt ? new Date(traffic.lastSampleAt).toLocaleString() : null;
  const useServiceLatency = isHy2 || latencyMs === undefined;
  const latencyLabel = isHy2 ? "落地出口 TCP 延迟" : useServiceLatency ? "延迟" : "链路延迟";
  const latencyHint = isHy2 ? "落地机出口探测，不代表客户端 HY2 链路延迟" : null;
  const latencyAt = useServiceLatency && service.latestLatencyAt ? new Date(service.latestLatencyAt).toLocaleString() : null;
  const copyRows = [
    { label: "出口（公网）", value: exit, copyLabel: "复制公网地址", onCopy: () => onCopyAddress(exit), highlight: false },
    { label: linkLabel, value: linkPreview, copyLabel: `复制 ${linkLabel}`, onCopy: onCopyLink, highlight: true },
  ];
  const directions = [
    { label: "24H 入向", bytes: traffic?.bytesIn24h, rate: traffic?.bytesInRate, Icon: ArrowDownToLine, color: "text-emerald-600 dark:text-emerald-400" },
    { label: "24H 出向", bytes: traffic?.bytesOut24h, rate: traffic?.bytesOutRate, Icon: ArrowUpFromLine, color: "text-amber-600 dark:text-amber-400" },
  ];

  if (mobileAdmin) return <MobileResourceRow name={service.name} subtitle={`${chainLabel} · ${visual.label}`} controls={<Switch checked={service.isEnabled !== false} disabled={togglePending || service.status === 'removing'} onCheckedChange={onToggle} aria-label={`${service.name} 启用状态`}/>}>
    {service.statusMessage && <p className="py-1 text-xs text-muted-foreground">{service.statusMessage}</p>}
    <MobileField label="公网出口">{exit || '暂不可用'}</MobileField>
    <MobileField label="协议">{isHy2 ? 'HY2 · UDP' : 'SS · TCP + UDP'}</MobileField>
    {directions.map(d=><MobileField key={d.label} label={d.label}>{hasSamples ? `${formatBytes(d.bytes)} · ${formatRate(d.rate)}` : '未采样'}</MobileField>)}
    <MobileField label="累计流量">{hasSamples ? formatBytes(Number(traffic?.bytesInTotal || 0) + Number(traffic?.bytesOutTotal || 0)) : '—'}</MobileField>
    <MobileField label={latencyLabel}><LatencyRating latencyMs={useServiceLatency ? service.latestLatencyMs : latencyMs} isTimeout={useServiceLatency && service.latestLatencyIsTimeout} /></MobileField>
    <MobileCommands items={[{label:'复制出口',disabled:!exit,run:()=>onCopyAddress(exit)}, {label:`复制${isHy2 ? ' HY2' : ' SS'} 链接`,disabled:!link,run:onCopyLink}]} />
    <div className="flex flex-wrap items-center justify-end gap-1">{eventAction}{actions}</div>
  </MobileResourceRow>;
  return <Card className="action-card w-full min-w-0 border-border/40 bg-card/60 backdrop-blur-md">
    <CardContent className={`action-card-content ${compact ? "gap-2.5 p-3" : "gap-3 p-4"}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2">
          <span role="img" aria-label={visual.label} title={visual.title} className={`mt-2 h-2.5 w-2.5 shrink-0 rounded-full ${dotClass}`} />
          <div className="min-w-0">
            <div className="truncate font-medium">{service.name}</div>
            <p className="mt-1 truncate text-xs text-muted-foreground">所属机器：{service.host?.name || `主机 #${service.hostId}`}</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {eventAction}
          <Switch checked={service.isEnabled !== false} disabled={togglePending || service.status === "removing"} onCheckedChange={onToggle} aria-label={`${service.name} 启用状态`} />
        </div>
      </div>
      {isHy2 && service.statusMessage && <p className="break-words text-xs text-muted-foreground" role="status">{service.statusMessage}</p>}
      <div className="min-w-0 space-y-1.5 font-mono text-xs">
        {copyRows.map(({ label, value, copyLabel, onCopy, highlight }) => <div key={label} className={`${panelClass} ${highlight ? "border-emerald-500/20 bg-emerald-500/5" : "bg-background/55"}`}>
          <div className="mb-1 text-[10px] font-medium text-muted-foreground">{label}</div>
          <button type="button" disabled={!value} aria-label={copyLabel} onClick={onCopy} className={`group flex w-full min-w-0 items-center justify-between gap-1.5 rounded px-1.5 py-1 text-left disabled:cursor-not-allowed disabled:text-muted-foreground ${highlight ? "bg-background/70 enabled:hover:bg-background" : "bg-muted/35 enabled:hover:bg-muted/70"}`}>
            <code className="min-w-0 truncate text-[11px]">{value || "暂不可用"}</code>
            <Copy className="h-3 w-3 shrink-0 text-muted-foreground opacity-60 group-hover:opacity-100" />
          </button>
        </div>)}
      </div>
      <div className="grid grid-cols-2 gap-3 text-xs">
        <div className="min-w-0">
          <div className="mb-1 text-muted-foreground">链路</div>
          <Badge variant="outline" className="h-5 max-w-full border-emerald-500/30 px-1.5 text-[10px] text-emerald-600 dark:text-emerald-400"><span className="truncate" title={chainLabel}>{chainLabel}</span></Badge>
        </div>
        <div className="min-w-0">
          <div className="mb-1 text-muted-foreground">协议</div>
          <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">{isHy2 ? "UDP" : "TCP + UDP"}</Badge>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-x-3 gap-y-2 border-t border-border/40 pt-2 text-xs">
        {directions.map(({ label, bytes, rate, Icon, color }) => {
          const recentRate = isHy2 && hasSamples ? formatRate(rate) : null;
          const rateHint = recentRate ? `最近采样速率：${recentRate}${sampledAt ? ` · ${sampledAt}` : ""}` : undefined;
          return <div className="min-w-0" key={label} title={rateHint}>
            <div className="mb-1 flex items-baseline justify-between gap-1 text-muted-foreground">
              <span className="shrink-0">{label}</span>
              {recentRate && <span className="min-w-0 truncate text-[10px] tabular-nums">{recentRate}</span>}
            </div>
            <div className={`flex items-center gap-1 ${color}`}>
              <Icon className="h-3 w-3 shrink-0" />{hasSamples ? formatBytes(bytes) : "未采样"}
            </div>
          </div>;
        })}
        <div className="min-w-0">
          <div className="mb-1 text-muted-foreground">累计流量</div>
          <div className="flex items-center gap-1"><ArrowRightLeft className="h-3 w-3 shrink-0" />{hasSamples ? formatBytes(Number(traffic?.bytesInTotal || 0) + Number(traffic?.bytesOutTotal || 0)) : "—"}</div>
        </div>
        <div className="min-w-0" title={[latencyHint, latencyAt].filter(Boolean).join(" · ") || undefined}>
          <div className="mb-1 text-muted-foreground">{latencyLabel}</div>
          <LatencyRating latencyMs={useServiceLatency ? service.latestLatencyMs : latencyMs} isTimeout={useServiceLatency && service.latestLatencyIsTimeout} emptyText={isHy2 ? "未采样" : "未测试"} timeoutText="超时" />
        </div>
      </div>
      <div className="action-card-footer border-t border-border/40 pt-2">{actions}</div>
    </CardContent>
  </Card>;
}

export type LandingSaveResult = { events?: AgentExecutionEventsView | null; keepEditing?: boolean };

type LandingCreateFormProps = { onCancel: () => void; onCreated: (result?: LandingSaveResult) => void; service?: LandingEditService };

export function LandingCreateForm(props: LandingCreateFormProps) {
  if (props.service) return <LandingSSForm {...props} />;
  return <Tabs defaultValue="ss" className="flex min-h-0 flex-1 flex-col gap-2">
    <TabsList aria-label="落地服务协议" className="grid w-full shrink-0 grid-cols-2">
      <TabsTrigger value="ss">SS / SS2022</TabsTrigger>
      <TabsTrigger value="hy2">Hysteria2</TabsTrigger>
    </TabsList>
    <TabsContent value="ss" forceMount className="mt-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"><LandingSSForm {...props} /></TabsContent>
    <TabsContent value="hy2" forceMount className="mt-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden"><LandingHy2DraftForm onCancel={props.onCancel}
      onCreated={service => props.onCreated({ events: followAgentExecution("create", [{ kind: "landing", ...service }]) })} /></TabsContent>
  </Tabs>;
}

function LandingSSForm({ onCancel, onCreated, service }: LandingCreateFormProps) {
  const mobileAdmin = useMobileAdminLayout();
  const utils = trpc.useUtils();
  const eligibleQuery = trpc.landing.deployableHosts.useQuery(undefined, { refetchInterval: 5000 });
  const groupsQuery = trpc.landing.groups.useQuery();
  const eligible = eligibleQuery.data || [];
  const originalHostId = service ? (service.isExternal ? -2 : Number(service.hostId)) : -1;
  const [hostId, setHostId] = useState(originalHostId);
  const groupId = !service && hostId <= -1001 ? -1000 - hostId : 0;
  const selectedGroup = (groupsQuery.data || []).find((group: { id: number }) => group.id === groupId);
  const [groupResults, setGroupResults] = useState<Array<{ hostId: number; status: string; message?: string }>>([]);
  const [name, setName] = useState(service?.name ?? "");
  const [protocol, setProtocol] = useState<"ss" | "ss2022">(service?.protocol === "ss2022" ? "ss2022" : "ss");
  const [method, setMethod] = useState(service?.method ?? normalMethods[1]);
  const [password, setPassword] = useState(service?.password ?? "");
  const [port, setPort] = useState(service?.port ?? 30000);
  const [entryIp, setEntryIp] = useState(service ? endpointOf(service) : "");
  const [ssLink, setSsLink] = useState("");
  const [ssLinkStatus, setSsLinkStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [latencyTargetHost, setLatencyTargetHost] = useState(service ? displayLatencyTarget(service) : DEFAULT_LANDING_LATENCY_TARGET);
  const [latencyTargetPort, setLatencyTargetPort] = useState(service?.latencyTargetPort ?? 443);
  const [portCheck, setPortCheck] = useState<{ available: boolean | null; message: string } | null>(null);
  const portCheckGeneration = useRef(0);
  const resetPortCheck = () => { portCheckGeneration.current++; setPortCheck(null); };
  const selectedHost = eligible.find((item: any) => Number(item.hostId) === hostId)?.host;
  const moving = !!service && hostId !== originalHostId;
  const lockNetwork = !!service?.landingGroupId;
  const canMove = !!service && !service.isExternal && !service.isFullChainManaged && !lockNetwork && service.isEnabled !== false;
  const keyError = hostId === -2 ? null : landingSSKeyError(method, password);
  const coreChanged = !!service && landingSSCoreChanged(service, { protocol, method, password: password.trim(), port });

  const checkPort = async (nextPort = port, nextHostId = hostId) => {
    const generation = ++portCheckGeneration.current;
    if (nextHostId < 1 || nextPort < 1 || nextPort > 65535 || (nextHostId === originalHostId && nextPort === service?.port)) {
      setPortCheck(null);
      return;
    }
    setPortCheck({ available: null, message: "正在检测…" });
    const first = await utils.landing.checkPort.fetch({ hostId: nextHostId, port: nextPort });
    if (generation !== portCheckGeneration.current) return;
    if (first.complete || !first.checkId) {
      setPortCheck({ available: first.available, message: first.available ? "可用" : "不可用" });
      return;
    }
    for (let index = 0; index < 12; index += 1) {
      await new Promise((resolve) => window.setTimeout(resolve, 900));
      if (generation !== portCheckGeneration.current) return;
      const next = await utils.landing.portCheckStatus.fetch({ checkId: first.checkId });
      if (generation !== portCheckGeneration.current) return;
      if (next.complete) {
        setPortCheck({ available: next.available, message: next.available ? "可用" : "不可用" });
        return;
      }
    }
    setPortCheck({ available: null, message: "检测中" });
  };
  const create = trpc.landing.create.useMutation({
    onSuccess: (result, input) => {
      void utils.landing.list.invalidate();
      toast.success(result.external ? "外部 SS 已保存" : "已提交部署，等待 Agent 执行");
      onCreated({ events: result.external ? null : followAgentExecution("create", [{ kind: "landing", id: result.id, name: input.name.trim() }]) });
    },
    onError: (error) => toast.error(error.message),
  });
  const deployGroup = trpc.landing.deployGroup.useMutation({
    onSuccess: ({ results }, input) => {
      setGroupResults(results);
      void utils.landing.list.invalidate();
      const failed = results.filter(item => item.status === "failed").length;
      if (failed) toast.error(`${results.length - failed} 台已创建或已存在，${failed} 台失败；请查看各主机结果`);
      else toast.success(`${results.length} 台落地组 SS 已创建或已存在`);
      onCreated({ keepEditing: failed > 0, events: followAgentExecution("create", results.map(item => item.status === "created" && item.serviceId ? {
        kind: "landing", id: item.serviceId,
        name: `${input.name.trim()} · ${eligible.find(host => host.hostId === item.hostId)?.host.name || `主机 #${item.hostId}`}`,
      } : null)) });
    },
    onError: error => toast.error(error.message),
  });
  const update = trpc.landing.update.useMutation({
    onSuccess: (result, input) => {
      void utils.landing.list.invalidate();
      const { action } = result;
      toast.success(action === "migration" ? "已提交迁移，目标启动后才清理原服务" : action === "rebuild" ? "核心配置已变更，已保存" : "落地 SS 已保存，关联转发已请求同步");
      const events = action === "migration"
        ? followAgentExecution("migration", [{ kind: "landing", id: result.serviceId, name: input.name.trim() }])
        : action === "rebuild" && service && !service.isExternal && service.isEnabled !== false && !service.hostPaused
          ? followAgentExecution("rebuild", [{ kind: "landing", id: input.id, name: input.name.trim() }]) : null;
      onCreated({ events });
    },
    onError: error => toast.error(error.message),
  });
  const randomize = async () => {
    try {
      const next = await utils.landing.random.fetch({ method: method as LandingSSMethod }, { staleTime: 0 });
      setPassword(next.password);
      if (!service) {
        setPort(next.port);
        await checkPort(next.port);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "随机生成失败");
    }
  };
  const parseSsLink = (value: string) => {
    setSsLink(value);
    if (!value.trim()) return setSsLinkStatus(null);
    try {
      const parsed = parseShadowsocksUri(value);
      setProtocol(parsed.protocol); setMethod(parsed.method); setPassword(parsed.password); setPort(parsed.port); setEntryIp(parsed.endpoint);
      if (parsed.name) setName(parsed.name);
      setPortCheck(null); setSsLinkStatus({ ok: true, message: "解析成功，已填入 SS 信息" });
    } catch (error: any) {
      setSsLinkStatus({ ok: false, message: error.message || "SS 链接解析失败" });
    }
  };
  const save = () => {
    if (keyError) return toast.error(keyError);
    if (hostId === -1) return toast.error("请选择落地机、落地组或“不关联落地机”");
    const fields = { name, protocol, method: method as LandingSSMethod, password, port, latencyTargetHost, latencyTargetPort };
    if (service) return update.mutate({ ...fields, id: service.id, ...(hostId > 0 ? { hostId } : {}), endpoint: entryIp });
    if (groupId) return deployGroup.mutate({ ...fields, groupId });
    if (hostId === -2 && !ssLinkStatus?.ok) return toast.error("请粘贴并解析有效的 SS 链接");
    create.mutate({ ...fields, ...(hostId > 0 ? { hostId } : {}), endpoint: entryIp });
  };
  const saving = create.isPending || deployGroup.isPending || update.isPending;
  const portClass = portCheck?.available === false ? "border-destructive pr-16" : portCheck?.available === true ? "border-emerald-500 pr-14" : "pr-16";
  return <MobileEditorFlow enabled={mobileAdmin} steps={['部署位置','连接配置','确认']}><EditorNavigation/>
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pb-5 pr-1">
      <EditorStep index={0}><div className="space-y-2 rounded-md border border-emerald-500/20 bg-emerald-500/5 p-2.5">
        <Label>{service ? "落地主机（标准 Agent）" : "部署到主机或落地组（标准 Agent）"}</Label>
        <select className="h-10 w-full rounded-md border bg-background px-3 text-sm" disabled={!!service && !canMove} value={hostId} onChange={event => { const next = Number(event.target.value); const host = eligible.find((item: any) => Number(item.hostId) === next)?.host; setHostId(next); setGroupResults([]); setEntryIp(service && next === originalHostId ? endpointOf(service) : String(host?.exitIp || host?.ip || "")); resetPortCheck(); setSsLink(""); setSsLinkStatus(null); }}>
          {!service && <option value="-1">请选择落地机</option>}
          {(!service || service.isExternal) && <option value="-2">不关联落地机（手动填写外部 SS）</option>}
          {service && originalHostId > 0 && !eligible.some(item => Number(item.hostId) === originalHostId) && <option value={originalHostId}>{service.host?.name || `主机 #${originalHostId}`}</option>}
          {eligible.filter(item => !service || Number(item.hostId) === originalHostId || Number(item.host.userId) === Number(service.userId)).map(item => <option key={item.hostId} value={item.hostId} disabled={item.hostDisabled && Number(item.hostId) !== originalHostId}>{item.host.name} · {item.host.ip}{item.hostDisabled ? "（SS 总开关已关闭）" : ""}</option>)}
          {!service && (groupsQuery.data || []).map((group: { id: number; name: string; hostIds: number[] }) => <option key={`group-${group.id}`} value={-1000 - group.id}>落地组 · {group.name}（{group.hostIds.length} 台）</option>)}
        </select>
        {moving && <p className="text-xs text-muted-foreground">先在新主机部署，确认启动后才切换规则引用并清理旧主机。</p>}
        {lockNetwork && <p className="text-xs text-muted-foreground">落地组成员只能单独编辑名称和延迟测试设置。</p>}
        {selectedGroup && <p className="text-xs text-muted-foreground">按组内优先级批量部署；成员共用端口与密码，每台使用自己的公网 IP。已有 SS 不会被覆盖；创建后在转发规则中选择此组才能启用主备。</p>}
        {selectedHost ? <p className="text-xs text-muted-foreground">1. {selectedHost.name}</p> : hostId === -2 ? <p className="text-xs text-muted-foreground">外部 SS 不会部署到任何落地机，但可被端口转发和转发链引用。</p> : null}
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-2"><Label>名称</Label><Input value={name} placeholder="例如：香港 SS" onChange={event => setName(event.target.value)} /></div>
        <div className="space-y-2"><Label>类型</Label><select className="h-10 w-full rounded-md border bg-background px-3 text-sm" disabled={lockNetwork} value={protocol} onChange={event => { const next = event.target.value as "ss" | "ss2022"; setProtocol(next); setMethod(next === "ss" ? normalMethods[1] : methods2022[0]); }}><option value="ss">Shadowsocks</option><option value="ss2022">Shadowsocks 2022</option></select></div>
        <div className="space-y-2"><Label>加密方式</Label><select className="h-10 w-full rounded-md border bg-background px-3 text-sm" disabled={lockNetwork} value={method} onChange={event => setMethod(event.target.value)}>{(protocol === "ss" ? normalMethods : methods2022).map(item => <option key={item}>{item}</option>)}</select></div>
      </div>
      </EditorStep><EditorStep index={1}><div className="grid gap-3 sm:grid-cols-[10rem_minmax(0,1fr)]"><div className="space-y-2"><Label>端口</Label><Input type="number" min={1} max={65535} disabled={lockNetwork} value={port} className={portClass} onChange={event => { setPort(Number(event.target.value)); resetPortCheck(); }} onBlur={() => void checkPort().catch(error => toast.error(error.message))} />{portCheck && <p className="text-xs text-muted-foreground">{portCheck.message}</p>}</div><div className="space-y-2"><Label>密码</Label><Input value={password} disabled={lockNetwork} aria-invalid={!!password && !!keyError} onChange={event => setPassword(event.target.value)} />{password && keyError ? <p className="text-xs text-destructive" role="alert">{keyError}</p> : hostId !== -2 && landingSSKeyBytes(method) > 0 && <p className="text-xs text-muted-foreground">Base64 密钥，解码后须为 {landingSSKeyBytes(method)} 字节。</p>}</div></div>
      {!groupId && <div className="space-y-2"><Label>入口 IP</Label><Input value={entryIp} disabled={lockNetwork} placeholder={selectedHost?.exitIp || selectedHost?.ip || "例如：203.0.113.10"} onChange={event => setEntryIp(event.target.value)} /><p className="text-xs text-muted-foreground">{selectedHost ? "默认使用落地机公网出口 IP；有独立入口 IP 时填写它。" : "填写外部 SS 的公网 IP 或域名；引用此 SS 会连接该地址。"}</p></div>}
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]"><div className="space-y-2"><Label>延迟测试地址</Label><Input value={latencyTargetHost} onChange={event => setLatencyTargetHost(event.target.value)} /></div><div className="space-y-2"><Label>测试端口</Label><Input type="number" value={latencyTargetPort} onChange={event => setLatencyTargetPort(Number(event.target.value))} /></div></div>
      {!lockNetwork && (selectedHost || selectedGroup || service && hostId > 0) ? <Button type="button" variant="outline" className="w-full" onClick={() => void randomize()}>{service ? "随机生成密码（保留端口）" : "随机生成密码和端口"}</Button> : !service && hostId === -2 ? <div className="space-y-1"><Label>SS 链接</Label><Input value={ssLink} placeholder="粘贴 ss:// 链接后自动解析" onChange={event => parseSsLink(event.target.value)} />{ssLinkStatus && <p className={`text-xs ${ssLinkStatus.ok ? "text-sky-600" : "text-destructive"}`}>{ssLinkStatus.message}</p>}</div> : null}
      </EditorStep><EditorReview values={[["名称",name],["部署位置",selectedGroup?.name || selectedHost?.name || (hostId === -2 ? '外部 SS' : service?.host?.name || '未选择')],["协议",`${protocol} · ${method}`],["端口",String(port || '—')]]}/>
    </div>
    {groupResults.length > 0 && <div className="max-h-32 overflow-y-auto text-xs">{groupResults.map(item => <div key={item.hostId}>{eligible.find(host => host.hostId === item.hostId)?.host.name || `主机 #${item.hostId}`}：{item.status === "created" ? "已提交部署" : item.status === "existing" ? "已有服务" : item.message || "创建失败"}</div>)}</div>}
    <EditorFooter><DialogFooter className="shrink-0 gap-2 border-t border-border/60 bg-background/95 pt-3">
      {service && !service.isExternal && !moving && coreChanged && <p className="mr-auto self-center text-xs text-muted-foreground">保存将重建落地服务。</p>}
      <Button variant="outline" onClick={onCancel}>取消</Button><Button onClick={save} disabled={saving || !!keyError || !name.trim() || !password.trim() || (!groupId && !entryIp.trim()) || port < 1 || port > 65535 || portCheck?.available === false || !service && hostId === -2 && !ssLinkStatus?.ok}>{saving ? "处理中..." : service ? "保存" : groupId ? "批量创建" : "创建"}</Button>
    </DialogFooter></EditorFooter>
  </MobileEditorFlow>;
  /*
  return <><div className="min-h-0 flex-1 space-y-3 overflow-y-auto pb-5 pr-1"><div className="space-y-2 rounded-md border border-emerald-500/20 bg-emerald-500/5 p-2.5"><div className="space-y-2"><Label>使用落地机</Label><select className="h-10 w-full rounded-md border bg-background px-3 text-sm" value={hostId} onChange={(event) => { const nextHostId = Number(event.target.value); const host = eligible.find((item: any) => Number(item.hostId) === nextHostId)?.host; setHostId(nextHostId); setEntryIp(String(host?.exitIp || host?.ip || "")); setPortCheck(null); setSsLinkStatus(null); }}><option value="-1">请选择落地机</option><option value="-2">不关联落地机（手动填写外部 SS）</option>{eligible.map((item: any) => <option key={item.hostId} value={item.hostId}>{item.host.name} · {item.host.ip}</option>)}</select></div>{selectedHost ? <div className="flex items-center gap-1.5 text-xs text-muted-foreground"><span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />1. {selectedHost.name}</div> : hostId === -2 ? <p className="text-xs text-muted-foreground">外部 SS 不会部署到任何落地机，但可被端口转发和转发链引用。</p> : null}</div><div className="grid gap-3 sm:grid-cols-3"><div className="space-y-2"><Label>名称</Label><Input value={name} placeholder="例如：香港 SS" onChange={(event) => setName(event.target.value)} /></div><div className="space-y-2"><Label>类型</Label><select className="h-10 w-full rounded-md border bg-background px-3 text-sm" value={protocol} onChange={(event) => { const next = event.target.value as "ss" | "ss2022"; setProtocol(next); setMethod(next === "ss" ? normalMethods[1] : methods2022[0]); }}><option value="ss">Shadowsocks</option><option value="ss2022">Shadowsocks 2022</option></select></div><div className="space-y-2"><Label>加密方式</Label><select className="h-10 w-full rounded-md border bg-background px-3 text-sm" value={method} onChange={(event) => setMethod(event.target.value)}>{(protocol === "ss" ? normalMethods : methods2022).map((item) => <option key={item}>{item}</option>)}</select></div></div><div className="grid gap-3 sm:grid-cols-[10rem_minmax(0,1fr)]"><div className="space-y-2"><Label>端口</Label><div className="relative"><Input type="number" min={1} max={65535} value={port} className={portClass} onChange={(event) => { setPort(Number(event.target.value)); setPortCheck(null); }} onBlur={() => void checkPort()} />{portCheck && <span className={`absolute right-2.5 top-1/2 inline-flex -translate-y-1/2 items-center gap-1 text-[11px] font-medium ${portCheck.available === false ? "text-destructive" : portCheck.available === true ? "text-emerald-600" : "text-muted-foreground"}`}>{portCheck.available === false ? <XCircle className="h-3.5 w-3.5" /> : portCheck.available === true ? <CheckCircle2 className="h-3.5 w-3.5" /> : null}{portCheck.message}</span>}</div></div><div className="space-y-2"><Label>密码</Label><Input value={password} onChange={(event) => setPassword(event.target.value)} /></div></div><div className="space-y-2"><Label>入口 IP</Label><Input value={entryIp} placeholder={selectedHost?.exitIp || selectedHost?.ip || "例如：203.0.113.10"} onChange={(event) => setEntryIp(event.target.value)} /><p className="text-xs text-muted-foreground">{selectedHost ? "默认使用落地机公网出口 IP；有独立入口 IP 时填写它。" : "填写外部 SS 的公网 IP 或域名；引用此 SS 会连接该地址。"}</p></div><div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]"><div className="space-y-2"><Label>延迟测试地址</Label><Input value={latencyTargetHost} onChange={(event) => setLatencyTargetHost(event.target.value)} /></div><div className="space-y-2"><Label>测试端口</Label><Input type="number" value={latencyTargetPort} onChange={(event) => setLatencyTargetPort(Number(event.target.value)} /></div></div>{selectedHost ? <Button type="button" variant="outline" className="w-full" onClick={() => void randomize()}>随机生成密码和端口</Button> : hostId === -2 ? <div className="space-y-1"><Input value={ssLink} placeholder="粘贴 ss:// 链接后自动解析" onChange={(event) => parseSsLink(event.target.value)} />{ssLinkStatus && <p className={`text-xs ${ssLinkStatus.ok ? "text-sky-600" : "text-destructive"}`}>{ssLinkStatus.message}</p>}</div> : null}</div><DialogFooter className="shrink-0 gap-2 border-t border-border/60 bg-background/95 pt-3"><Button variant="outline" onClick={onCancel}>取消</Button><Button onClick={save} disabled={create.isPending || !name.trim() || !password || !entryIp.trim() || port < 1 || port > 65535 || portCheck?.available === false}>{create.isPending ? "处理中..." : "创建"}</Button></DialogFooter></>;
  /*
  return <><div className="min-h-0 flex-1 space-y-3 overflow-y-auto pb-5 pr-1"><div className="space-y-2 rounded-md border border-emerald-500/20 bg-emerald-500/5 p-2.5"><div className="space-y-2"><Label>使用落地机</Label><select className="h-10 w-full rounded-md border bg-background px-3 text-sm" value={hostId} onChange={(event) => { const nextHostId = Number(event.target.value); const host = eligible.find((item: any) => Number(item.hostId) === nextHostId)?.host; setHostId(nextHostId); setEntryIp(String(host?.exitIp || host?.ip || "")); setPortCheck(null); }}><option value="-1">请选择落地机</option><option value="-2">不关联落地机（手动填写外部 SS）</option>{eligible.map((item: any) => <option key={item.hostId} value={item.hostId}>{item.host.name} · {item.host.ip}</option>)}</select></div>{selectedHost ? <div className="flex items-center gap-1.5 text-xs text-muted-foreground"><span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />1. {selectedHost.name}</div> : hostId === -2 ? <p className="text-xs text-muted-foreground">外部 SS 不会部署到任何落地机，但可被端口转发和转发链引用。</p> : null}</div><div className="grid gap-3 sm:grid-cols-3"><div className="space-y-2"><Label>名称</Label><Input value={name} placeholder="例如：香港 SS" onChange={(event) => setName(event.target.value)} /></div><div className="space-y-2"><Label>类型</Label><select className="h-10 w-full rounded-md border bg-background px-3 text-sm" value={protocol} onChange={(event) => { const next = event.target.value as "ss" | "ss2022"; setProtocol(next); setMethod(next === "ss" ? normalMethods[1] : methods2022[0]); }}><option value="ss">Shadowsocks</option><option value="ss2022">Shadowsocks 2022</option></select></div><div className="space-y-2"><Label>加密方式</Label><select className="h-10 w-full rounded-md border bg-background px-3 text-sm" value={method} onChange={(event) => setMethod(event.target.value)}>{(protocol === "ss" ? normalMethods : methods2022).map((item) => <option key={item}>{item}</option>)}</select></div></div><div className="grid gap-3 sm:grid-cols-[10rem_minmax(0,1fr)]"><div className="space-y-2"><Label>端口</Label><div className="relative"><Input type="number" min={1} max={65535} value={port} className={portClass} onChange={(event) => { setPort(Number(event.target.value)); setPortCheck(null); }} onBlur={() => void checkPort()} />{portCheck && <span className={`absolute right-2.5 top-1/2 inline-flex -translate-y-1/2 items-center gap-1 text-[11px] font-medium ${portCheck.available === false ? "text-destructive" : portCheck.available === true ? "text-emerald-600" : "text-muted-foreground"}`}>{portCheck.available === false ? <XCircle className="h-3.5 w-3.5" /> : portCheck.available === true ? <CheckCircle2 className="h-3.5 w-3.5" /> : null}{portCheck.message}</span>}</div></div><div className="space-y-2"><Label>密码</Label><Input value={password} onChange={(event) => setPassword(event.target.value)} /></div></div><div className="space-y-2"><Label>入口 IP</Label><Input value={entryIp} placeholder={selectedHost?.exitIp || selectedHost?.ip || "例如：203.0.113.10"} onChange={(event) => setEntryIp(event.target.value)} /><p className="text-xs text-muted-foreground">{selectedHost ? "默认使用落地机公网出口 IP；有独立入口 IP 时填写它。" : "填写外部 SS 的公网 IP 或域名；引用此 SS 会连接该地址。"}</p></div><div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]"><div className="space-y-2"><Label>延迟测试地址</Label><Input value={latencyTargetHost} onChange={(event) => setLatencyTargetHost(event.target.value)} /></div><div className="space-y-2"><Label>测试端口</Label><Input type="number" value={latencyTargetPort} onChange={(event) => setLatencyTargetPort(Number(event.target.value))} /></div></div><Button type="button" variant="outline" className="w-full" onClick={() => void randomize()}>随机生成密码和端口</Button></div><DialogFooter className="shrink-0 gap-2 border-t border-border/60 bg-background/95 pt-3"><Button variant="outline" onClick={onCancel}>取消</Button><Button onClick={save} disabled={create.isPending || !name.trim() || !password || !entryIp.trim() || port < 1 || port > 65535 || portCheck?.available === false}>{create.isPending ? "处理中..." : "创建"}</Button></DialogFooter></>;
  /*
  return <><div className="min-h-0 flex-1 space-y-3 overflow-y-auto pb-5 pr-1"><div className="space-y-2 rounded-md border border-emerald-500/20 bg-emerald-500/5 p-2.5"><div className="space-y-2"><Label>使用落地机（可选）</Label><select className="h-10 w-full rounded-md border bg-background px-3 text-sm" value={hostId || ""} onChange={(event) => { const nextHostId = Number(event.target.value); const host = eligible.find((item: any) => Number(item.hostId) === nextHostId)?.host; setHostId(nextHostId); setEntryIp(String(host?.exitIp || host?.ip || "")); setPortCheck(null); }}><option value="">不关联落地机（手动填写外部 SS）</option>{eligible.map((item: any) => <option key={item.hostId} value={item.hostId}>{item.host.name} · {item.host.ip}</option>)}</select></div>{selectedHost ? <div className="flex items-center gap-1.5 text-xs text-muted-foreground"><span className="h-2.5 w-2.5 rounded-full bg-emerald-500" />1. {selectedHost.name}</div> : <p className="text-xs text-muted-foreground">外部 SS 不会部署到任何落地机，但可被端口转发和转发链引用。</p>}</div><div className="grid gap-3 sm:grid-cols-3"><div className="space-y-2"><Label>名称</Label><Input value={name} placeholder="例如：香港 SS" onChange={(event) => setName(event.target.value)} /></div><div className="space-y-2"><Label>类型</Label><select className="h-10 w-full rounded-md border bg-background px-3 text-sm" value={protocol} onChange={(event) => { const next = event.target.value as "ss" | "ss2022"; setProtocol(next); setMethod(next === "ss" ? normalMethods[1] : methods2022[0]); }}><option value="ss">Shadowsocks</option><option value="ss2022">Shadowsocks 2022</option></select></div><div className="space-y-2"><Label>加密方式</Label><select className="h-10 w-full rounded-md border bg-background px-3 text-sm" value={method} onChange={(event) => setMethod(event.target.value)}>{(protocol === "ss" ? normalMethods : methods2022).map((item) => <option key={item}>{item}</option>)}</select></div></div><div className="grid gap-3 sm:grid-cols-[10rem_minmax(0,1fr)]"><div className="space-y-2"><Label>端口</Label><div className="relative"><Input type="number" min={1} max={65535} value={port} className={portClass} onChange={(event) => { setPort(Number(event.target.value)); setPortCheck(null); }} onBlur={() => void checkPort()} />{portCheck && <span className={`absolute right-2.5 top-1/2 inline-flex -translate-y-1/2 items-center gap-1 text-[11px] font-medium ${portCheck.available === false ? "text-destructive" : portCheck.available === true ? "text-emerald-600" : "text-muted-foreground"}`}>{portCheck.available === false ? <XCircle className="h-3.5 w-3.5" /> : portCheck.available === true ? <CheckCircle2 className="h-3.5 w-3.5" /> : null}{portCheck.message}</span>}</div></div><div className="space-y-2"><Label>密码</Label><Input value={password} onChange={(event) => setPassword(event.target.value)} /></div></div><div className="space-y-2"><Label>入口 IP</Label><Input value={entryIp} placeholder={selectedHost?.exitIp || selectedHost?.ip || "例如：203.0.113.10"} onChange={(event) => setEntryIp(event.target.value)} /><p className="text-xs text-muted-foreground">{selectedHost ? "默认使用落地机公网出口 IP；有独立入口 IP 时填写它。" : "填写外部 SS 的公网 IP 或域名；引用此 SS 会连接该地址。"}</p></div><div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]"><div className="space-y-2"><Label>延迟测试地址</Label><Input value={latencyTargetHost} onChange={(event) => setLatencyTargetHost(event.target.value)} /></div><div className="space-y-2"><Label>测试端口</Label><Input type="number" value={latencyTargetPort} onChange={(event) => setLatencyTargetPort(Number(event.target.value))} /></div></div><Button type="button" variant="outline" className="w-full" onClick={() => void randomize()}>随机生成密码和端口</Button></div><DialogFooter className="shrink-0 gap-2 border-t border-border/60 bg-background/95 pt-3"><Button variant="outline" onClick={onCancel}>取消</Button><Button onClick={save} disabled={create.isPending || !name.trim() || !password || !entryIp.trim() || port < 1 || port > 65535 || portCheck?.available === false}>{create.isPending ? "处理中..." : "创建"}</Button></DialogFooter></>;
  */
}

export function LandingHostCreateForm({ onCancel, onCreated }: { onCancel: () => void; onCreated: () => void }) {
  const hostsQuery = trpc.hosts.list.useQuery(undefined, { refetchInterval: 5000 });
  const eligibleQuery = trpc.landing.eligibleHosts.useQuery(undefined, { refetchInterval: 5000 });
  const [hostId, setHostId] = useState("");
  const eligible = eligibleQuery.data || [];
  const candidates = (hostsQuery.data || []).filter((host: any) => !eligible.some((entry: any) => Number(entry.hostId) === Number(host.id)));
  const mark = trpc.landing.markHost.useMutation({ onSuccess: () => { void eligibleQuery.refetch(); onCreated(); }, onError: error => toast.error(error.message) });
  return <><div className="space-y-2 py-2"><Label>选择 VPS</Label><select className="h-10 w-full rounded-md border bg-background px-3 text-sm" value={hostId} onChange={event => setHostId(event.target.value)}><option value="">请选择要标记为落地机的 VPS</option>{candidates.map((host: any) => <option key={host.id} value={host.id}>{host.name} · {host.entryIp || host.ip}</option>)}</select>{candidates.length === 0 && <p className="text-xs text-muted-foreground">暂无可标记的 VPS。</p>}</div><DialogFooter><Button variant="outline" onClick={onCancel}>取消</Button><Button disabled={!hostId || mark.isPending} onClick={() => mark.mutate({ hostId: Number(hostId) })}>{mark.isPending ? "处理中..." : "添加落地机"}</Button></DialogFooter></>;
}

function LandingHostReferencesDialog({ host, type, onOpenChange }: { host: any; type: "services" | "portForwards" | "forwardChains"; onOpenChange: (open: boolean) => void }) {
  const query = trpc.landing.references.useQuery({ hostId: Number(host.id) }, { enabled: !!host?.id, refetchInterval: 5000 });
  const config = type === "services" ? { title: "落地服务", icon: Link2, items: query.data?.services || [] } : type === "portForwards" ? { title: "端口转发引用", icon: Server, items: query.data?.portForwards || [] } : { title: "转发链引用", icon: GitBranch, items: query.data?.forwardChains || [] };
  const Icon = config.icon;
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const selected = config.items.find((item: any) => item.id === selectedId) as any;
  const statusBadge = (item: any) => {
    if (type === "services") return landingStatusBadge(item);
    const status = resolveReportedRuleDeployment(item, item.sourceAgentOnline);
    return <Badge title={status.title} variant={status.state === "running" ? "default" : status.state === "error" ? "destructive" : "secondary"}>{ruleDeploymentLabel(status)}</Badge>;
  };
  return <><Dialog open onOpenChange={onOpenChange}><DialogContent className="max-w-xl"><DialogHeader><DialogTitle className="flex items-center gap-2"><Icon className="h-5 w-5 text-primary" />{config.title}引用关系</DialogTitle><DialogDescription>「{host.name} · {host.ip}」以下内容被关联使用</DialogDescription></DialogHeader><div className="max-h-[60vh] space-y-2 overflow-y-auto py-2">{query.isLoading ? <div className="py-10 text-center text-sm text-muted-foreground">加载中…</div> : config.items.length === 0 ? <div className="rounded-lg border border-dashed py-10 text-center text-sm text-muted-foreground">暂无关联记录</div> : config.items.map((item: any) => <button type="button" key={item.id} onClick={() => setSelectedId(item.id)} className="group w-full rounded-lg border bg-muted/20 p-3 text-left transition-colors hover:border-primary/40 hover:bg-primary/5"><div className="flex items-center gap-3"><div className="min-w-0 flex-1"><div className="flex items-center gap-2"><b className="truncate">{item.name}</b>{statusBadge(item)}</div><div className="mt-2 grid gap-1 text-xs text-muted-foreground sm:grid-cols-2">{type === "services" ? <><span>入口：{item.endpoint || host.ip}:{item.port}</span><span>协议：{item.protocol} · {item.method}</span>{item.latestLatencyMs ? <span>最近延迟：{item.latestLatencyMs} ms</span> : null}</> : <><span>监听：{item.sourceHost} :{item.sourcePort} · {item.protocol}</span><span>目标：{item.targetIp}:{item.targetPort}</span>{item.groupName ? <span className="sm:col-span-2">所属转发链：{item.groupName}</span> : null}</>}</div></div><ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground group-hover:text-primary" /></div></button>)}</div><DialogFooter><span className="mr-auto text-xs text-muted-foreground">共 {config.items.length} 条 · 点击条目查看详情</span><Button onClick={() => onOpenChange(false)}>关闭</Button></DialogFooter></DialogContent></Dialog>{selected && <Dialog open onOpenChange={value => { if (!value) setSelectedId(null); }}><DialogContent className="max-w-lg"><DialogHeader><DialogTitle>{selected.name}</DialogTitle><DialogDescription>{type === "services" ? "落地服务详情" : type === "portForwards" ? "端口转发详情" : "转发链节点详情"}</DialogDescription></DialogHeader><div className="space-y-3 rounded-lg border bg-muted/20 p-4 text-sm"><div className="flex justify-between gap-4"><span className="text-muted-foreground">状态</span>{statusBadge(selected)}</div>{type === "services" ? <><div className="flex justify-between gap-4"><span className="text-muted-foreground">入口地址</span><span className="font-mono">{selected.endpoint || host.ip}:{selected.port}</span></div><div className="flex justify-between gap-4"><span className="text-muted-foreground">协议 / 加密</span><span>{selected.protocol} · {selected.method}</span></div><div className="flex justify-between gap-4"><span className="text-muted-foreground">所属落地机</span><span>{host.name}</span></div></> : <><div className="flex justify-between gap-4"><span className="text-muted-foreground">监听</span><span>{selected.sourceHost} :{selected.sourcePort} · {selected.protocol}</span></div><div className="flex justify-between gap-4"><span className="text-muted-foreground">最终目标</span><span className="font-mono">{selected.targetIp}:{selected.targetPort}</span></div>{selected.groupName ? <div className="flex justify-between gap-4"><span className="text-muted-foreground">转发链</span><span>{selected.groupName}</span></div> : null}{type === "forwardChains" ? <div className="border-t pt-3 text-xs text-muted-foreground">{selected.sourceHost} :{selected.sourcePort}　→　{host.name}　→　{selected.targetIp}:{selected.targetPort}</div> : null}</>}</div><DialogFooter><Button onClick={() => setSelectedId(null)}>返回引用列表</Button></DialogFooter></DialogContent></Dialog>}</>;
}

export function LandingHostManagement({ viewMode = "card" }: { viewMode?: "card" | "table" }) {
  const [networkProfileHost, setNetworkProfileHost] = useState<any>(null);
  const [referenceTarget, setReferenceTarget] = useState<{ host: any; type: "services" | "portForwards" | "forwardChains" } | null>(null);
  const hostsQuery = trpc.hosts.list.useQuery();
  const eligibleQuery = trpc.landing.eligibleHosts.useQuery(undefined, { refetchInterval: 5000 });
  const servicesQuery = trpc.landing.list.useQuery(undefined, { refetchInterval: 5000 });
  const mark = trpc.landing.markHost.useMutation({ onSuccess: () => void eligibleQuery.refetch(), onError: error => toast.error(error.message) });
  const unmark = trpc.landing.unmarkHost.useMutation({ onSuccess: () => void eligibleQuery.refetch(), onError: error => toast.error(error.message) });
  const setEnabled = trpc.landing.setHostEnabled.useMutation({ onSuccess: () => { void eligibleQuery.refetch(); void servicesQuery.refetch(); }, onError: error => toast.error(error.message) });
  const eligible = eligibleQuery.data || [];
  const services = servicesQuery.data || [];
  const candidates = (hostsQuery.data || []).filter((host: any) => !eligible.some((entry: any) => Number(entry.hostId) === Number(host.id)));
  const openReferences = (entry: any, type: "services" | "portForwards" | "forwardChains") => setReferenceTarget({ host: entry.host, type });
  const referenceButton = (entry: any, type: "services" | "portForwards" | "forwardChains", count: number, label: string, Icon: any) => <Button variant="ghost" disabled={!count} onClick={() => openReferences(entry, type)} className="h-auto min-h-20 w-full flex-col gap-0.5 rounded-md px-1 py-2 text-xs hover:bg-primary/10 hover:text-primary"><Icon className="h-4 w-4 text-muted-foreground" /><b className="text-base">{count}</b><span>{label}</span></Button>;
  const hostCard = (entry: any) => <Card key={entry.id} className="w-full max-w-[34rem] border-border/45 bg-card/60 backdrop-blur-md"><CardContent className="space-y-4 p-4"><div className="flex items-start justify-between gap-3"><div className="min-w-0"><div className="flex flex-wrap items-center gap-2 font-medium"><Server className="h-4 w-4" />{entry.host.name}<Badge variant={entry.host.isOnline ? "default" : "secondary"}>{entry.host.isOnline ? "在线" : "离线"}</Badge></div><p className="mt-1 font-mono text-sm text-muted-foreground">{entry.host.ip}</p></div><Switch checked={entry.isEnabled !== false} disabled={setEnabled.isPending} onCheckedChange={isEnabled => setEnabled.mutate({ hostId: entry.hostId, isEnabled })} /></div><p className="text-xs text-muted-foreground">{entry.isEnabled !== false ? "已启用：Agent 将保持此机已启用的落地服务运行。" : "已请求暂停：Agent 将停止此机落地服务，服务与引用保留。"}</p><div className="grid grid-cols-3 gap-2 border-t pt-3 text-center">{referenceButton(entry, "services", Number(entry.landingServiceCount || 0), "落地服务", Link2)}{referenceButton(entry, "portForwards", Number(entry.portForwardReferenceCount || 0), "端口转发引用", Server)}{referenceButton(entry, "forwardChains", Number(entry.forwardChainReferenceCount || 0), "转发链引用", GitBranch)}</div><div className="flex justify-end gap-1"><Button size="icon" variant="ghost" title="网络画像" onClick={() => setNetworkProfileHost(entry.host)}><Globe2 className="h-4 w-4" /></Button><Button size="sm" variant="ghost" disabled={services.some((item: any) => Number(item.hostId) === Number(entry.hostId))} onClick={() => unmark.mutate({ hostId: entry.hostId })}>取消标记</Button></div></CardContent></Card>;
  return <div className="space-y-5"><Card className="border-border/45 bg-card/65 backdrop-blur-md"><CardContent className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between"><div><h2 className="text-lg font-semibold">落地机</h2><p className="text-sm text-muted-foreground">创建落地服务无需预先标记主机。关闭主机总开关会请求 Agent 停止此机落地服务，服务与引用保留。</p></div><select className="h-10 rounded-md border bg-background px-3 text-sm" defaultValue="" onChange={event => { const hostId = Number(event.target.value); if (hostId) mark.mutate({ hostId }); event.currentTarget.value = ""; }}><option value="">添加 VPS 为落地机…</option>{candidates.map((host: any) => <option key={host.id} value={host.id}>{host.name} · {host.entryIp || host.ip}</option>)}</select></CardContent></Card>{eligible.length === 0 ? <p className="rounded-lg border border-dashed p-10 text-center text-muted-foreground">选择一台已有 VPS，将它标记为落地机。</p> : viewMode === "table" ? <Card className="overflow-x-auto"><Table><TableHeader><TableRow><TableHead>启用</TableHead><TableHead>状态</TableHead><TableHead>落地机</TableHead><TableHead>公共 IP</TableHead><TableHead>落地服务</TableHead><TableHead>端口转发引用</TableHead><TableHead>转发链引用</TableHead><TableHead className="text-right">操作</TableHead></TableRow></TableHeader><TableBody>{eligible.map((entry: any) => <TableRow key={entry.id}><TableCell><Switch checked={entry.isEnabled !== false} disabled={setEnabled.isPending} onCheckedChange={isEnabled => setEnabled.mutate({ hostId: entry.hostId, isEnabled })} /></TableCell><TableCell><Badge variant={entry.host.isOnline ? "default" : "secondary"}>{entry.host.isOnline ? "在线" : "离线"}</Badge></TableCell><TableCell>{entry.host.name}</TableCell><TableCell className="font-mono text-xs">{entry.host.ip}</TableCell><TableCell><Button variant="ghost" size="sm" className="-ml-3 font-medium hover:text-primary" disabled={!Number(entry.landingServiceCount || 0)} onClick={() => openReferences(entry, "services")}>{Number(entry.landingServiceCount || 0)}</Button></TableCell><TableCell><Button variant="ghost" size="sm" className="-ml-3 font-medium hover:text-primary" disabled={!Number(entry.portForwardReferenceCount || 0)} onClick={() => openReferences(entry, "portForwards")}>{Number(entry.portForwardReferenceCount || 0)}</Button></TableCell><TableCell><Button variant="ghost" size="sm" className="-ml-3 font-medium hover:text-primary" disabled={!Number(entry.forwardChainReferenceCount || 0)} onClick={() => openReferences(entry, "forwardChains")}>{Number(entry.forwardChainReferenceCount || 0)}</Button></TableCell><TableCell className="text-right"><div className="flex justify-end gap-1"><Button size="icon" variant="ghost" title="网络画像" onClick={() => setNetworkProfileHost(entry.host)}><Globe2 className="h-4 w-4" /></Button><Button size="sm" variant="ghost" disabled={services.some((item: any) => Number(item.hostId) === Number(entry.hostId))} onClick={() => unmark.mutate({ hostId: entry.hostId })}>取消标记</Button></div></TableCell></TableRow>)}</TableBody></Table></Card> : <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,30rem),34rem))] justify-start gap-3">{eligible.map(hostCard)}</div>}{networkProfileHost && <HostNetworkProfileDialog hostId={Number(networkProfileHost.id)} hostName={networkProfileHost.name} open onOpenChange={(value) => { if (!value) setNetworkProfileHost(null); }} />}{referenceTarget && <LandingHostReferencesDialog host={referenceTarget.host} type={referenceTarget.type} onOpenChange={(value) => { if (!value) setReferenceTarget(null); }} />}</div>;
}

export function LandingManagement({ viewMode = "card", serviceId, serviceIds, showTraffic = true, showServices = true, onEdit, onRemove, latencyMs, onLatencyHistory, onLatencyProbe }: { viewMode?: LandingViewMode; serviceId?: number; serviceIds?: number[]; showTraffic?: boolean; showServices?: boolean; onEdit?: (service: LandingEditService) => void; onRemove?: (service: any) => void; latencyMs?: number | null; onLatencyHistory?: () => void; onLatencyProbe?: () => void }) {
  const utils = trpc.useUtils();
  const confirmDialog = useConfirmDialog();
  const eligibleQuery = trpc.landing.deployableHosts.useQuery(undefined, { refetchInterval: 5000 });
  const servicesQuery = trpc.landing.list.useQuery(undefined, { refetchInterval: 5000 });
  const [qrService, setQrService] = useState<any>(null);
  const [qrData, setQrData] = useState("");
  const [agentEventsTarget, setAgentEventsTarget] = useState<AgentExecutionEventsTarget | null>(null);
  const [historyService, setHistoryService] = useState<any>(null);
  const [testingService, setTestingService] = useState<any>(null);
  const [networkProfileHost, setNetworkProfileHost] = useState<any>(null);
  const eligible = eligibleQuery.data || [];
  const services = useMemo(() => (servicesQuery.data || []).filter((item: any) => serviceIds?.length ? serviceIds.includes(Number(item.id)) : !serviceId || Number(item.id) === serviceId).map((item: any) => {
    const entry = eligible.find((candidate) => Number(candidate.hostId) === Number(item.hostId));
    return {
      ...item,
      host: item.isExternal ? { name: "外部 SS", ip: endpointOf(item) } : entry?.host,
      agentOnline: entry?.host.isOnline ?? null,
      hostPaused: entry?.hostDisabled === true,
    };
  }), [eligible, serviceId, serviceIds, servicesQuery.data]);
  const cancelMigration = trpc.landing.cancelMigration.useMutation({ onSuccess: () => { void servicesQuery.refetch(); toast.success("已取消迁移，原服务保留"); }, onError: error => toast.error(error.message) });
  const toggle = trpc.landing.toggle.useMutation({ onSuccess: (_data, input) => { void servicesQuery.refetch(); toast.success(services.find((item: any) => Number(item.id) === input.id)?.isExternal ? "外部 SS 状态已更新" : "已下发给 Agent 执行"); }, onError: error => toast.error(error.message) });
  const remove = trpc.landing.remove.useMutation({ onSuccess: (_data, input) => { void servicesQuery.refetch(); toast.success(services.find((item: any) => Number(item.id) === input.id)?.isExternal ? "外部 SS 已删除" : "已下发删除任务，正在等待 Agent 清理"); }, onError: error => toast.error(error.message) });
  const forceRemove = trpc.landing.forceRemove.useMutation({ onSuccess: () => { void servicesQuery.refetch(); toast.success("已从面板移除落地服务"); }, onError: error => toast.error(error.message) });
  const resetTraffic = trpc.landing.resetTraffic.useMutation({ onSuccess: () => { void servicesQuery.refetch(); toast.success("该落地 SS 的流量统计已清除"); }, onError: error => toast.error(error.message) });
  const trafficTotals = useMemo(() => services.reduce((total: any, service: any) => ({
    bytesIn24h: total.bytesIn24h + Number(service.traffic?.bytesIn24h || 0),
    bytesOut24h: total.bytesOut24h + Number(service.traffic?.bytesOut24h || 0),
    connections24h: total.connections24h + Number(service.traffic?.connections24h || 0),
    bytesInTotal: total.bytesInTotal + Number(service.traffic?.bytesInTotal || 0),
    bytesOutTotal: total.bytesOutTotal + Number(service.traffic?.bytesOutTotal || 0),
    connectionsTotal: total.connectionsTotal + Number(service.traffic?.connectionsTotal || 0),
  }), { bytesIn24h: 0, bytesOut24h: 0, connections24h: 0, bytesInTotal: 0, bytesOutTotal: 0, connectionsTotal: 0 }), [services]);
  useEffect(() => { if (!qrService) return void setQrData(""); void QRCode.toDataURL(ssUri(qrService), { width: 240, margin: 1 }).then(setQrData).catch(() => setQrData("")); }, [qrService]);
  const confirmRemove = async (service: any) => {
    if (onRemove) return onRemove(service);
    try {
      const impact = await utils.landing.removeImpact.fetch({id:service.id});
      if (!await confirmDialog({title:'删除落地服务及关联转发', description:<div className="space-y-2"><p>删除“{service.name}”并通知 Agent 清理对应监听。下列直接或间接依赖规则将同步删除，离线节点回连后继续清理。</p><p>关联规则：{impact.rules.length} 条</p><ul className="max-h-48 overflow-y-auto">{impact.rules.map(rule=><li key={rule.id}>{rule.name} · 主机 #{rule.hostId} · {rule.port}</li>)}</ul>{impact.preservedGroups.length>0 && <p>有可用替代成员的落地组将保留并切换成员；无关规则不受影响。</p>}</div>,confirmText:'确认删除',tone:'destructive'}))return;
      remove.mutate({id:service.id,expectedRuleIds:impact.rules.map(rule=>rule.id)});
    } catch(error) { toast.error(error instanceof Error ? error.message : '无法读取删除影响范围'); }
  };
  const confirmForceRemove = async (service: any) => {
    if (!await confirmDialog({ title: "强制从面板移除", description: <>该 VPS 当前离线，面板无法确认落地服务是否已经清理。将它从面板移除后，若该 VPS 日后恢复，遗留的服务和相关配置需在 VPS 上手动清理。确定继续吗？</>, confirmText: "强制移除", tone: "destructive" })) return;
    forceRemove.mutate({ id: service.id });
  };
  const confirmResetTraffic = async (service: any) => {
    if (!await confirmDialog({ title: "重置落地 SS 数据", description: <>确认清除落地 SS“{service.name}”的所有流量统计？其他 SS 的统计不会被清除。</>, confirmText: "确认重置", tone: "destructive" })) return;
    resetTraffic.mutate({ id: Number(service.id) });
  };
  const copyService = (service: any, link = landingServiceLink(service)) => void copyTextToClipboard(link).then(copied => {
    if (!copied) toast.error("复制失败");
    else if (service.protocol === "hy2") toast.success("HY2 直连链接已复制", { description: "请使用支持 pinSHA256 的客户端。" });
    else toast.success("SS 链接已复制");
  }).catch(() => toast.error("复制失败"));
  const copyAddress = (address: string) => void copyTextToClipboard(address).then(copied => copied ? toast.success(`已复制公网地址: ${address}`) : toast.error("复制失败")).catch(() => toast.error("复制失败"));
  const actionButtons = (service: any, link: string) => {
    const isHy2 = service.protocol === "hy2";
    const canProbe = !service.isExternal && !service.hostPaused && service.agentOnline === true && service.isEnabled !== false && service.status === "running";
    if (service.migration) {
      const { hostId, status, message } = service.migration;
      const hostName = eligible.find(item => Number(item.hostId) === hostId)?.host.name || `主机 #${hostId}`;
      return <div className="flex flex-wrap items-center justify-end gap-1 text-xs">
        <span title={message || undefined}>{status === "error" ? "目标部署失败" : status === "removing" ? "正在清理迁移目标" : `正在迁移到 ${hostName}`}</span>
        {status !== "removing" && <Button size="sm" variant="ghost" disabled={cancelMigration.isPending} onClick={() => cancelMigration.mutate({ id: service.id })}>取消迁移</Button>}
      </div>;
    }
    const history = isHy2 ? undefined : onLatencyHistory;
    const probe = isHy2 ? undefined : onLatencyProbe;
    const historyTitle = isHy2 ? "落地出口 TCP 延迟历史" : history ? "全链路延迟记录" : "TCP 延迟探测历史";
    const probeTitle = isHy2 ? "探测落地出口 TCP 延迟" : probe ? "全链路延迟探测" : "立即 TCP 延迟探测";
    const copyTitle = isHy2 ? "复制 HY2 直连链接" : "复制 SS 链接";
    const canForceRemove = !service.isExternal && service.status === "removing" && service.host?.isOnline === false;
    const table = viewMode === "table";
    // On narrow cards, fit eight icon actions and seven gap-1 spacers without reducing the button height.
    const iconBtn = { size: "icon", variant: "ghost", className: table ? "" : "w-[clamp(1.5rem,(100%_-_1.75rem)/8,2.5rem)]" } as const;
    return <div className={`flex items-center justify-end gap-1 ${table ? "" : "flex-wrap"}`}>
      {!isHy2 && <Button {...iconBtn} title="编辑" disabled={service.status === "removing"} onClick={() => onEdit?.(service)}><Pencil className="h-4 w-4" /></Button>}
      <Button {...iconBtn} title={historyTitle} aria-label={historyTitle} disabled={service.isExternal} onClick={() => history ? history() : setHistoryService(service)}><Activity className="h-3.5 w-3.5" /></Button>
      <Button {...iconBtn} title={probeTitle} aria-label={probeTitle} disabled={probe ? service.status === "removing" || service.isExternal : !canProbe} onClick={() => probe ? probe() : setTestingService(service)}><Stethoscope className="h-3.5 w-3.5" /></Button>
      <Button {...iconBtn} title={copyTitle} aria-label={copyTitle} disabled={!link} onClick={() => copyService(service, link)}><Copy className="h-4 w-4" /></Button>
      {isHy2 ? <Button {...iconBtn} title="复制证书指纹" aria-label="复制证书指纹" disabled={!service.hy2Fingerprint} onClick={() => void copyTextToClipboard(service.hy2Fingerprint).then(copied => copied ? toast.success("证书指纹已复制") : toast.error("复制失败")).catch(() => toast.error("复制失败"))}><Fingerprint className="h-4 w-4" /></Button> : <>
        <Button {...iconBtn} title="显示二维码" onClick={() => setQrService(service)}><QrCode className="h-4 w-4" /></Button>
        {!service.isExternal && Number(service.hostId) > 0 && <Button {...iconBtn} title="所属落地机网络画像" onClick={() => setNetworkProfileHost(service.host || { id: service.hostId, name: `主机 #${service.hostId}` })}><Globe2 className="h-4 w-4" /></Button>}
        <Button {...iconBtn} title="重置流量统计" disabled={resetTraffic.isPending} onClick={() => void confirmResetTraffic(service)}><RotateCcw className="h-4 w-4" /></Button>
      </>}
      {canForceRemove ? <Button size="sm" variant="destructive" disabled={forceRemove.isPending} onClick={() => void confirmForceRemove(service)}>强制移除</Button> : <Button {...iconBtn} title="删除" aria-label="删除" className={`${iconBtn.className} text-destructive`} disabled={remove.isPending || service.status === "removing"} onClick={() => void confirmRemove(service)}><Trash2 className="h-4 w-4" /></Button>}
      {testingService && Number(testingService.id) === Number(service.id) && <LandingProbeDialog open service={testingService} onOpenChange={value => { if (!value) setTestingService(null); }} />}
    </div>;
  };
  const eventButton = (service: any, className?: string) => service.isExternal ? null : <AgentExecutionEventsButton className={className} onClick={() => setAgentEventsTarget({ kind: "landing", id: Number(service.id), name: service.name })} />;
  const card = (service: any) => {
    const link = landingServiceLink(service);
    return <LandingServiceCard key={service.id} service={service} link={link} compact={viewMode === "compact"} latencyMs={latencyMs}
      togglePending={toggle.isPending} onToggle={isEnabled => toggle.mutate({ id: service.id, isEnabled })}
      onCopyAddress={copyAddress} onCopyLink={() => copyService(service, link)} eventAction={eventButton(service, "-my-1")} actions={actionButtons(service, link)} />;
  };
  return <div className="space-y-5">{showTraffic && <div className="grid gap-3 md:grid-cols-3"><Card><CardContent className="p-4"><div className="text-xs text-muted-foreground">入向流量</div><div className="mt-1 flex items-baseline gap-2 text-emerald-600"><span className="font-semibold">累计 {formatBytes(trafficTotals.bytesInTotal)}</span><span className="text-xs">24H {formatBytes(trafficTotals.bytesIn24h)}</span></div></CardContent></Card><Card><CardContent className="p-4"><div className="text-xs text-muted-foreground">出向流量</div><div className="mt-1 flex items-baseline gap-2 text-amber-600"><span className="font-semibold">累计 {formatBytes(trafficTotals.bytesOutTotal)}</span><span className="text-xs">24H {formatBytes(trafficTotals.bytesOut24h)}</span></div></CardContent></Card><Card><CardContent className="p-4"><div className="text-xs text-muted-foreground">连接次数</div><div className="mt-1 flex items-baseline gap-2"><span className="font-semibold">累计 {trafficTotals.connectionsTotal.toLocaleString()}</span><span className="text-xs text-muted-foreground">24H {trafficTotals.connections24h.toLocaleString()} · TCP</span></div></CardContent></Card></div>}{showServices && (viewMode === "table" ? <Card className="overflow-x-auto"><Table><TableHeader><TableRow><TableHead>启用</TableHead><TableHead>状态</TableHead><TableHead>名称 / 用户</TableHead><TableHead>落地机</TableHead><TableHead>入口</TableHead><TableHead>出口</TableHead><TableHead>协议</TableHead><TableHead>24H / 速度 / 延迟</TableHead><TableHead className="text-right">操作</TableHead></TableRow></TableHeader><TableBody>{services.map((service: any) => <TableRow key={service.id}><TableCell><Switch checked={service.isEnabled !== false} disabled={toggle.isPending || service.status === "removing"} onCheckedChange={isEnabled => toggle.mutate({ id: service.id, isEnabled })} /></TableCell><TableCell>{landingStatusBadge(service)}{service.protocol === "hy2" && service.statusMessage && <p className="mt-1 max-w-64 whitespace-normal text-xs text-muted-foreground">{service.statusMessage}</p>}</TableCell><TableCell><div className="font-medium">{service.name}</div><div className="text-xs text-muted-foreground">所属机器：{service.host?.name || `主机 #${service.hostId}`}</div></TableCell><TableCell>{service.host?.name || `主机 #${service.hostId}`}</TableCell><TableCell className="font-mono text-xs">{endpointOf(service)}:{service.port}</TableCell><TableCell className="font-mono text-xs">{service.host?.ip || "-"}:{service.port}</TableCell><TableCell>{service.protocol === "hy2" ? "Hysteria2 · UDP" : `${String(service.protocol).toUpperCase()} · TCP + UDP`}</TableCell><TableCell className="text-xs">{service.protocol === "hy2" ? <Hy2LandingTelemetry service={service} /> : <>↓ {formatBytes(service.traffic?.bytesIn24h)} / ↑ {formatBytes(service.traffic?.bytesOut24h)}<br />↓ {formatRate(service.traffic?.bytesInRate)} · ↑ {formatRate(service.traffic?.bytesOutRate)} · <span className={service.latestLatencyIsTimeout ? "text-destructive" : "text-emerald-600"}>{service.latestLatencyIsTimeout ? "超时" : service.latestLatencyMs != null ? `${service.latestLatencyMs}ms` : "未采样"}</span></>}</TableCell><TableCell><div className="flex items-center justify-end gap-1">{eventButton(service)}{actionButtons(service, landingServiceLink(service))}</div></TableCell></TableRow>)}</TableBody></Table></Card> : <div className={viewMode === "compact" ? "standard-card-grid-compact gap-3" : "standard-card-grid gap-4"}>{services.map(card)}</div>)}{agentEventsTarget && <AgentExecutionEventsDialog view={{ targets: [agentEventsTarget] }} onClose={() => setAgentEventsTarget(null)} />}<LandingLatencyDialog open={!!historyService} onOpenChange={value => { if (!value) setHistoryService(null); }} service={historyService} /><Dialog open={!!qrService} onOpenChange={value => { if (!value) setQrService(null); }}><DialogContent className="max-w-sm"><DialogTitle>{qrService?.name || "落地 SS"} 二维码</DialogTitle><DialogDescription>使用 Shadowsocks 客户端扫码添加。</DialogDescription><div className="flex justify-center py-3">{qrData ? <img className="h-60 w-60 rounded-md bg-white p-2" src={qrData} alt="SS 二维码" /> : <div className="grid h-60 w-60 place-items-center text-sm text-muted-foreground">二维码生成中…</div>}</div><DialogFooter><Button variant="outline" onClick={() => copyService(qrService)}>复制 SS 链接</Button><Button onClick={() => setQrService(null)}>关闭</Button></DialogFooter></DialogContent></Dialog>{networkProfileHost && <HostNetworkProfileDialog hostId={Number(networkProfileHost.id || networkProfileHost.hostId)} hostName={networkProfileHost.name} open onOpenChange={(value) => { if (!value) setNetworkProfileHost(null); }} />}</div>;
}
