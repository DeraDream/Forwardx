import { useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { buildAgentEnrollmentCommand, enrollmentPanelUrl } from "@/lib/agentEnrollment";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";

export default function AgentEnrollmentManager({ open, onOpenChange, panelUrl }: { open: boolean; onOpenChange: (open: boolean) => void; panelUrl: string }) {
  const utils = trpc.useUtils();
  const [name, setName] = useState("");
  const [maxHosts, setMaxHosts] = useState("20");
  const [hours, setHours] = useState("24");
  const [secret, setSecret] = useState("");
  const [memberKeyId, setMemberKeyId] = useState<number | null>(null);
  const [page, setPage] = useState(1);
  const [keyPage, setKeyPage] = useState(1);
  const [packagePath, setPackagePath] = useState("/root/forwardx-light");
  const [editing, setEditing] = useState<{ id: number; maxHosts: string; hours: string } | null>(null);
  const { data, isLoading, error } = trpc.agentTokens.enrollmentStatus.useQuery({ page: keyPage }, { enabled: open, refetchInterval: open ? 5000 : false });
  const members = trpc.agentTokens.enrollmentMembers.useQuery({ id: memberKeyId || 0, page, pageSize: 50 }, { enabled: open && memberKeyId !== null, refetchInterval: open && memberKeyId !== null ? 5000 : false });
  const refresh = () => {
    void utils.agentTokens.enrollmentStatus.invalidate();
    void utils.agentTokens.enrollmentMembers.invalidate();
    void utils.agentTokens.list.invalidate();
    void utils.hosts.list.invalidate();
  };
  const failed = (error: { message: string }) => toast.error(error.message);
  const toggle = trpc.agentTokens.setEnrollmentEnabled.useMutation({ onSuccess: refresh, onError: failed });
  const create = trpc.agentTokens.createEnrollmentKey.useMutation({ onSuccess: result => { setSecret(result.key); setName(""); setKeyPage(1); refresh(); }, onError: failed });
  const rotate = trpc.agentTokens.rotateEnrollmentKey.useMutation({ onSuccess: result => { setSecret(result.key); refresh(); }, onError: failed });
  const update = trpc.agentTokens.updateEnrollmentKey.useMutation({ onSuccess: () => { setEditing(null); refresh(); }, onError: failed });
  const pending = create.isPending || update.isPending || rotate.isPending;
  const close = (next: boolean) => {
    if (!next) { setSecret(""); setMemberKeyId(null); setEditing(null); }
    onOpenChange(next);
  };
  const copy = async (value: string) => {
    try { await navigator.clipboard.writeText(value); toast.success("命令已复制；请勿公开分享接入凭证"); }
    catch { toast.error("复制失败，请手动选择命令复制"); }
  };
  const securePanel = enrollmentPanelUrl(panelUrl);
  return <Dialog open={open} onOpenChange={close}>
    <DialogContent className="max-h-[90dvh] max-w-3xl overflow-y-auto">
      <DialogHeader>
        <DialogTitle>主机自动发现 / 批量接入</DialogTitle>
        <DialogDescription>同一命令可在多台机器运行，每个安装实例获得独立 Agent Token。数量为累计接入数，删除主机不会返还名额。</DialogDescription>
      </DialogHeader>
      <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
        <div><Label>允许自动接入</Label><p className="text-xs text-muted-foreground">默认关闭。关闭、停用凭证或到期均不影响已接入主机。</p></div>
        <Switch checked={data?.enabled ?? false} disabled={toggle.isPending || isLoading || !!error} onCheckedChange={enabled => toggle.mutate({ enabled })} />
      </div>
      {!securePanel && <p role="alert" className="text-sm text-destructive">请先将面板公开地址配置为 HTTPS。批量安装不会向非本机 HTTP 地址发送凭证。</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error.message}</p>}
      <div className="space-y-3 rounded-lg border p-3">
        <Label>创建限时接入凭证</Label>
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="space-y-1"><Label htmlFor="enrollment-name">批次名称</Label><Input id="enrollment-name" value={name} maxLength={128} onChange={event => setName(event.target.value)} placeholder="例如：新加坡节点" /></div>
          <div className="space-y-1"><Label htmlFor="enrollment-limit">累计数量上限</Label><Input id="enrollment-limit" type="number" min={1} max={10000} step={1} value={maxHosts} onChange={event => setMaxHosts(event.target.value)} /></div>
          <div className="space-y-1"><Label htmlFor="enrollment-hours">有效期（小时）</Label><Input id="enrollment-hours" type="number" min={1} max={720} step={1} value={hours} onChange={event => setHours(event.target.value)} /></div>
        </div>
        <Button disabled={pending || !name.trim() || !securePanel} onClick={() => create.mutate({ name: name.trim(), maxHosts: Number(maxHosts), expiresInHours: Number(hours) })}>创建凭证并生成命令</Button>
        {!data?.enabled && <p className="text-xs text-muted-foreground">可先创建凭证；打开“允许自动接入”后才能领取独立 Token。</p>}
      </div>
      {secret && <section className="space-y-3 rounded-lg border border-amber-500/40 p-3">
        <p className="text-sm font-medium">凭证仅本次展示，关闭后无法找回；可轮换生成新凭证。</p>
        <p className="text-xs text-muted-foreground">命令含敏感接入凭证，会进入终端历史。需要系统 python3；仅在可信机器执行。安装失败时使用同一命令重试，不要删除本地 enrollment 身份目录。</p>
        <Label>标准 Agent 安装命令</Label>
        {(() => { const command = buildAgentEnrollmentCommand(panelUrl, secret, "standard"); return command ? <><pre className="whitespace-pre-wrap break-all rounded bg-muted p-2 text-xs">{command}</pre><Button variant="outline" onClick={() => void copy(command)}>复制标准版命令</Button></> : null; })()}
        <div className="space-y-1"><Label htmlFor="enrollment-package">轻量版：已解压的本地安装包目录</Label><Input id="enrollment-package" value={packagePath} onChange={event => setPackagePath(event.target.value)} /></div>
        <p className="text-xs text-muted-foreground">先上传并解压轻量安装包。此分支仅运行该目录的离线安装器，不下载标准安装器或隧道程序。</p>
        {(() => { const command = buildAgentEnrollmentCommand(panelUrl, secret, "iptables-only", packagePath); return command ? <><pre className="whitespace-pre-wrap break-all rounded bg-muted p-2 text-xs">{command}</pre><Button variant="outline" disabled={!packagePath.trim()} onClick={() => void copy(command)}>复制轻量版命令</Button></> : null; })()}
      </section>}
      <section className="space-y-2">
        <Label>接入凭证 · 共 {data?.total ?? 0} 个</Label>
        {isLoading && <p className="text-sm text-muted-foreground">加载中…</p>}
        {!isLoading && data?.keys.length === 0 && <p className="text-sm text-muted-foreground">暂无接入凭证。</p>}
        {data?.keys.map(key => <div key={key.id} className="space-y-2 rounded-lg border p-3">
          <div className="flex flex-wrap items-center gap-2"><strong className="break-all text-sm">{key.name}</strong><Badge variant={key.isEnabled && new Date(key.expiresAt).getTime() > Date.now() ? "secondary" : "outline"}>{!key.isEnabled ? "已停用" : new Date(key.expiresAt).getTime() <= Date.now() ? "已过期" : "有效"}</Badge><span className="text-xs text-muted-foreground">{key.usedCount} / {key.maxHosts} · 到期 {new Date(key.expiresAt).toLocaleString()}</span></div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => { setMemberKeyId(key.id); setPage(1); }}>查看主机</Button>
            <Button size="sm" variant="outline" disabled={pending} onClick={() => setEditing({ id: key.id, maxHosts: String(key.maxHosts), hours: "" })}>调整数量 / 有效期</Button>
            <Button size="sm" variant="outline" disabled={pending} onClick={() => { if (window.confirm("轮换后旧批量命令立即失效；已接入主机不受影响。是否继续？")) rotate.mutate({ id: key.id }); }}>轮换凭证</Button>
            <Button size="sm" variant="outline" disabled={pending} onClick={() => update.mutate({ id: key.id, isEnabled: !key.isEnabled })}>{key.isEnabled ? "停用" : "启用"}</Button>
          </div>
          {editing?.id === key.id && <div className="flex flex-wrap items-end gap-2">
            <div><Label htmlFor="edit-enrollment-limit">累计数量上限</Label><Input id="edit-enrollment-limit" type="number" min={Math.max(1, key.usedCount)} max={10000} value={editing?.maxHosts ?? ""} onChange={event => { const value = event.target.value; setEditing(current => current ? { ...current, maxHosts: value } : null); }} /></div>
            <div><Label htmlFor="edit-enrollment-expiry">从现在起延期（小时，留空不改）</Label><Input id="edit-enrollment-expiry" type="number" min={1} max={720} value={editing?.hours ?? ""} onChange={event => { const value = event.target.value; setEditing(current => current ? { ...current, hours: value } : null); }} /></div>
            <Button disabled={pending} onClick={() => { if (editing) update.mutate({ id: key.id, maxHosts: Number(editing.maxHosts), ...(editing.hours ? { expiresInHours: Number(editing.hours) } : {}) }); }}>保存</Button>
          </div>}
        </div>)}
        <div className="flex items-center justify-between"><Button size="sm" variant="outline" disabled={keyPage === 1} onClick={() => setKeyPage(keyPage - 1)}>上一页凭证</Button><span className="text-xs">第 {keyPage} 页</span><Button size="sm" variant="outline" disabled={keyPage * 20 >= (data?.total ?? 0)} onClick={() => setKeyPage(keyPage + 1)}>下一页凭证</Button></div>
      </section>
      {memberKeyId !== null && <section className="space-y-2 rounded-lg border p-3">
        <div className="flex items-center justify-between"><Label>批次主机 · 累计 {members.data?.total ?? 0}</Label><Button size="sm" variant="ghost" onClick={() => setMemberKeyId(null)}>收起</Button></div>
        {members.error && <p role="alert" className="text-sm text-destructive">{members.error.message}</p>}
        {members.isLoading && <p className="text-sm">加载中…</p>}
        {members.data?.items.map(member => <div key={member.claimId} className="flex flex-wrap justify-between gap-2 border-b py-2 text-sm">
          <span>{member.deleted ? `已删除主机 #${member.hostId}` : `${member.name} #${member.hostId}`}</span>
          <span className="break-all text-xs text-muted-foreground">{member.deleted ? "名额保留" : `${member.ipv4 || member.ipv6 || member.ip || "等待首次上线"} · ${member.isOnline ? "在线" : "离线 / 待上线"}`} · 接入 {new Date(member.createdAt).toLocaleString()}</span>
        </div>)}
        <div className="flex items-center justify-between"><Button size="sm" variant="outline" disabled={page === 1} onClick={() => setPage(page - 1)}>上一页</Button><span className="text-xs">第 {page} 页</span><Button size="sm" variant="outline" disabled={page * 50 >= (members.data?.total ?? 0)} onClick={() => setPage(page + 1)}>下一页</Button></div>
      </section>}
    </DialogContent>
  </Dialog>;
}
