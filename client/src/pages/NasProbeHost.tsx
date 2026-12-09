import { useState } from 'react';
import { trpc } from '@/lib/trpc';

export function NasProbeHost() {
  const [editing, edit] = useState(false);
  const [name, setName] = useState('家庭 NAS');
  const [ids, select] = useState<number[]>([]);
  const [token, setToken] = useState('');
  const status = trpc.nasProbe.status.useQuery(undefined, {refetchInterval:30000});
  const hosts = trpc.hosts.options.useQuery(undefined,{enabled:editing});
  const create = trpc.nasProbe.enroll.useMutation({onSuccess:r=>{ setToken(r.token); edit(false); void status.refetch(); }});
  const remove = trpc.nasProbe.revoke.useMutation({onSuccess:()=>{setToken(''); edit(false); void status.refetch();}});
  const data = status.data;
  const command = `docker run -d --name forwardx-nas-probe --restart unless-stopped --read-only --cap-drop ALL --cap-add NET_RAW -e PANEL_URL='${window.location.origin}' -e PROBE_TOKEN='${token}' ghcr.io/deradream/forwardx-nas-probe:nas-v1`;
  return <section className="space-y-2 rounded-xl border bg-card p-4 text-sm"><div className="flex flex-wrap items-center gap-3"><strong>{data?.name || '用户端探针'}</strong>
    {data?.name && <span>用户端探针 · 我的默认用户端 · {!data.at ? '等待连接' : Date.now()-data.at>180000 ? '上报已过期' : '已连接'}</span>}
    <button className="rounded border px-2 py-1" onClick={()=>{setName(data?.name || '家庭 NAS'); select(data?.entries.map(e=>e.id)||[]); edit(!editing);}}>{data?.name ? '重新配置 / 安装' : '添加用户端探针主机'}</button>
    {data?.name && <button onClick={()=>{if(confirm('移除此探针并撤销安装凭证？')) remove.mutate();}}>移除</button>}</div>
    {editing && <div className="space-y-2"><label>主机名称 <input className="rounded border bg-background p-1" value={name} maxLength={64} onChange={e=>setName(e.target.value)}/></label>
      <p>角色：用户端探针（仅 ICMP，不接收转发任务）。选择要测量的入口主机：</p>
      <div className="max-h-48 overflow-y-auto">{hosts.data?.map(h=><label key={h.id} className="block"><input type="checkbox" checked={ids.includes(h.id)} onChange={e=>select(e.target.checked?[...ids,h.id]:ids.filter(id=>id!==h.id))}/> {h.name} · {h.entryIp || h.ipv4 || h.ip || h.ipv6}</label>)}</div>
      <button className="rounded border px-2 py-1" disabled={!name.trim() || !ids.length || ids.length>64 || create.isPending} onClick={()=>{if(!data?.name || confirm('生成新安装命令会使旧凭证失效，继续？')) create.mutate({name,hostIds:ids});}}>生成 Docker 安装命令</button></div>}
    {token && <div>请在 NAS 执行（如重新安装，先移除旧容器；面板地址必须为 NAS 可访问的 HTTPS 地址）。命令含私密凭证，仅本次显示。<textarea aria-label="NAS 安装命令" readOnly value={command} className="block w-full rounded border bg-background p-2 font-mono" onFocus={e=>e.target.select()}/><button onClick={()=>setToken('')}>隐藏命令</button></div>}
    {(create.error || remove.error || status.error || hosts.error) && <p role="alert">操作失败，请检查主机权限、入口 IP 和面板连接。</p>}
  </section>;
}
