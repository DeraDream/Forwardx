import { useId, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { EditorFooter, EditorNavigation, EditorReview, EditorStep, MobileEditorFlow } from '@/mobile-admin/MobileEditorFlow';
import { useMobileAdminLayout } from '@/mobile-admin/layoutContext';
import { DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { copyTextToClipboard } from "@/lib/clipboard";
import { trpc } from "@/lib/trpc";
import { toast } from "sonner";

type CertificateMode = "acme" | "existing" | "selfSigned";
const validPort = (port: number) => Number.isInteger(port) && port >= 1 && port <= 65535;

export function LandingHy2DraftForm({ onCancel, onCreated }: { onCancel: () => void; onCreated: (service: { id: number; name: string }) => void }) {
  const id = useId();
  const mobileAdmin = useMobileAdminLayout();
  const utils = trpc.useUtils();
  const hosts = trpc.landing.deployableHosts.useQuery();
  const defaults = trpc.landing.hy2DraftDefaults.useMutation({ gcTime: 0 });
  const preview = trpc.landing.previewHy2.useMutation({ gcTime: 0 });
  const create = trpc.landing.createHy2.useMutation({ gcTime: 0 });
  const [hostId, setHostId] = useState(0);
  const [name, setName] = useState("");
  const [port, setPort] = useState<number | "">("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [mode, setMode] = useState<CertificateMode>("selfSigned");
  const [domain, setDomain] = useState("");
  const [email, setEmail] = useState("");
  const [cert, setCert] = useState("");
  const [key, setKey] = useState("");
  const [obfs, setObfs] = useState(false);
  const [obfsPassword, setObfsPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [config, setConfig] = useState("");
  const host = hosts.data?.find(item => item.hostId === hostId);
  const online = !!host?.host.isOnline && !host.hostDisabled;

  async function checkPort(candidate: number) {
    setMessage(`正在检测 UDP ${candidate}…`);
    const first = await utils.landing.checkPort.fetch({ hostId, port: candidate, protocol: "udp" }, { staleTime: 0 });
    if (first.complete || !first.checkId) throw new Error(first.message);
    const checkId = first.checkId;
    for (let i = 0; i < 20; i++) {
      await new Promise(resolve => setTimeout(resolve, 850));
      const status = await utils.landing.portCheckStatus.fetch({ checkId }, { staleTime: 0 });
      if (!status.complete) continue;
      if (status.available) {
        setMessage(`UDP ${candidate} 检测通过（未保留端口）`);
        return checkId;
      }
      if (status.message.includes("already in use")) return null;
      throw new Error(status.message || "Agent 未能检测 UDP 端口");
    }
    throw new Error("Agent 未及时返回 UDP 检测结果，请确认在线后重试");
  }

  async function run(task: () => Promise<void>) {
    setConfig("");
    setBusy(true);
    try { await task(); }
    catch (error) { setMessage(error instanceof Error ? error.message : "操作失败，请重试"); }
    finally { setBusy(false); }
  }

  function randomize() {
    void run(async () => {
      for (let i = 0; i < 3; i++) {
        const next = await defaults.mutateAsync({ hostId });
        if (!await checkPort(next.port)) continue;
        setPort(next.port);
        setPassword(next.password);
        setObfsPassword(next.obfsPassword);
        return;
      }
      throw new Error("随机候选端口均被占用，请重试或手动填写");
    });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!online || typeof port !== "number" || !validPort(port) || busy) return;
    void run(async () => {
      const portCheckId = await checkPort(port);
      if (!portCheckId) throw new Error("该 UDP 端口已经被占用");
      const fields = { hostId, name, port, password, obfsPassword: obfs ? obfsPassword : undefined };
      if (mode === "selfSigned") {
        const result = await create.mutateAsync({ portCheckId, service: fields });
        void utils.landing.list.invalidate();
        toast.success("已提交部署，等待 Agent 启动 Hysteria2");
        onCreated({ id: result.id, name: fields.name.trim() });
        return;
      }
      const certificate = mode === "acme" ? { mode, domain, email } : { mode, domain, cert, key };
      const result = await preview.mutateAsync({ portCheckId, draft: { ...fields, certificate } });
      setConfig(result.config);
      setMessage("配置已生成。尚未部署，请将配置放到落地机使用。");
    });
  }

  return <form onSubmit={submit} onChange={() => { setConfig(""); setMessage(""); }} className="flex min-h-0 flex-1 flex-col gap-3">
    <MobileEditorFlow enabled={mobileAdmin} steps={['主机与认证','证书','确认']}><EditorNavigation/>
    <div className="min-h-0 flex-1 overflow-y-auto p-1">
      <fieldset disabled={busy} className="space-y-4"><EditorStep index={0}>
        <p className="text-sm text-muted-foreground">{mode === "selfSigned" ? "Agent 会部署 Hysteria2 并生成自签证书。请在防火墙和安全组允许转发来源访问此 UDP 端口。" : "此证书模式目前只生成服务端配置，不会部署服务。"}</p>
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-host`}>落地机</Label>
          <select id={`${id}-host`} required value={hostId || ""} onChange={event => setHostId(Number(event.target.value))} className="h-10 w-full rounded-md border bg-background px-3 text-sm">
            <option value="">请选择在线落地机</option>
            {hosts.data?.map(host => <option key={host.hostId} value={host.hostId} disabled={!host.host.isOnline || host.hostDisabled}>{host.host.name} · {host.host.ip || "无入口地址"}{host.hostDisabled ? "（落地服务暂停）" : !host.host.isOnline ? "（离线）" : ""}</option>)}
          </select>
          {hosts.isError && <p role="alert" className="text-sm text-destructive">无法加载落地机列表</p>}
        </div>
        <div className="grid gap-3 sm:grid-cols-[1fr_10rem]">
          <div className="space-y-1.5"><Label htmlFor={`${id}-name`}>名称</Label><Input id={`${id}-name`} required maxLength={80} value={name} onChange={event => setName(event.target.value)} placeholder="例如：香港 HY2" /></div>
          <div className="space-y-1.5"><Label htmlFor={`${id}-port`}>监听端口（UDP）</Label><Input id={`${id}-port`} required type="number" min={1} max={65535} step={1} value={port} onChange={event => setPort(event.target.value === "" ? "" : event.target.valueAsNumber)} /></div>
        </div>
        <div className="space-y-1.5"><Label htmlFor={`${id}-password`}>认证密码</Label><div className="flex gap-2"><Input id={`${id}-password`} required minLength={8} maxLength={256} autoComplete="new-password" type={showPassword ? "text" : "password"} value={password} onChange={event => setPassword(event.target.value)} /><Button type="button" variant="outline" onClick={() => setShowPassword(value => !value)}>{showPassword ? "隐藏" : "显示"}</Button></div></div>
        <Button type="button" variant="outline" className="w-full" disabled={!online} onClick={randomize}>一键随机生成端口和密码</Button>
        </EditorStep><EditorStep index={1}><div className="space-y-1.5">
          <Label htmlFor={`${id}-tls`}>TLS 证书</Label>
          <select id={`${id}-tls`} className="h-10 w-full rounded-md border bg-background px-3 text-sm" value={mode} onChange={event => { const value = event.target.value; if (value === "acme" || value === "existing" || value === "selfSigned") setMode(value); }}>
            <option value="acme">自动申请域名证书（ACME / HTTP-01）</option>
            <option value="existing">使用已有域名证书</option>
            <option value="selfSigned">自动生成自签证书并部署（无需域名）</option>
          </select>
        </div>
        {mode !== "selfSigned" && <div className="space-y-1.5"><Label htmlFor={`${id}-domain`}>证书域名（客户端 SNI）</Label><Input id={`${id}-domain`} required maxLength={253} value={domain} onChange={event => setDomain(event.target.value)} placeholder="hy.example.com" /></div>}
        {mode === "acme" ? <div className="space-y-1.5"><Label htmlFor={`${id}-email`}>ACME 联系邮箱</Label><Input id={`${id}-email`} type="email" required maxLength={254} value={email} onChange={event => setEmail(event.target.value)} /><p className="text-xs text-muted-foreground">运行此配置后由 HY2 申请证书。请先将域名解析到落地机并放通 TCP 80。</p></div> : mode === "existing" ? <div className="space-y-2">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5"><Label htmlFor={`${id}-cert`}>证书路径</Label><Input id={`${id}-cert`} required maxLength={512} value={cert} onChange={event => setCert(event.target.value)} placeholder="/etc/hysteria/server.crt" /></div>
            <div className="space-y-1.5"><Label htmlFor={`${id}-key`}>私钥路径</Label><Input id={`${id}-key`} required maxLength={512} value={key} onChange={event => setKey(event.target.value)} placeholder="/etc/hysteria/server.key" /></div>
          </div>
          <p className="text-xs text-muted-foreground">填写落地机上 HY2 服务可读取的证书与私钥绝对路径。</p>
        </div> : <p className="text-xs text-muted-foreground">证书保存在落地机，停用后重新启用不会替换证书。请使用支持 pinSHA256 的客户端。</p>}
        <details className="rounded-md border p-3 text-sm">
          <summary className="cursor-pointer">高级设置</summary>
          <label className="mt-2 flex items-center gap-2"><input type="checkbox" checked={obfs} onChange={event => setObfs(event.target.checked)} />启用 Salamander 混淆</label>
          {obfs && <div className="mt-2 space-y-1.5"><Label htmlFor={`${id}-obfs`}>混淆密码</Label><Input id={`${id}-obfs`} required minLength={8} maxLength={256} autoComplete="new-password" type="password" value={obfsPassword} onChange={event => setObfsPassword(event.target.value)} /></div>}
        </details></EditorStep>
        <EditorReview values={[["名称",name],["主机",hosts.data?.find(h=>h.hostId===hostId)?.host.name || '未选择'],['UDP 端口',String(port)],['提交结果',mode==='selfSigned'?'创建服务并部署自签证书':'仅生成配置，不会部署']]} />
      </fieldset>
      {message && <p role="status" className="mt-3 break-words text-sm">{message}</p>}
      {config && <div className="mt-3 space-y-2">
        <Label htmlFor={`${id}-config`}>服务端配置（含认证密码，请妥善保管）</Label>
        <textarea id={`${id}-config`} readOnly value={config} rows={9} className="w-full rounded-md border bg-background p-2 font-mono text-xs" />
        <Button type="button" variant="outline" onClick={() => void copyTextToClipboard(config).then(() => toast.success("配置已复制"), () => toast.error("复制失败，请手动复制"))}>复制配置</Button>
      </div>}
    </div>
    <EditorFooter><DialogFooter className="shrink-0 border-t pt-3"><Button type="button" variant="outline" onClick={onCancel}>关闭</Button><Button type="submit" disabled={!online || busy || !name.trim() || typeof port !== "number" || !validPort(port)}>{busy ? "处理中…" : mode === "selfSigned" ? "创建并部署" : "生成配置"}</Button></DialogFooter></EditorFooter></MobileEditorFlow>
  </form>;
}
