import { useState } from 'react';
import { trpc } from '@/lib/trpc';
import { useAuth } from '@/_core/hooks/useAuth';

export function NasProbeCard({ entries }: { entries: { label: string; subtitle?: string | null }[] }) {
  const { user } = useAuth();
  const admin = user?.role === 'admin';
  const status = trpc.nasProbe.status.useQuery(undefined, { enabled: admin, refetchInterval: admin ? 15000 : false });
  const [token, setToken] = useState('');
  const enroll = trpc.nasProbe.enroll.useMutation({ onSuccess: data => { setToken(data.token); void status.refetch(); } });
  const revoke = trpc.nasProbe.revoke.useMutation({ onSuccess: () => { setToken(''); void status.refetch(); } });
  if (!admin) return null;
  const ips = [...new Set(entries.map(e => e.subtitle || '').filter(ip => /^[0-9.]+$/.test(ip) || /^[a-f0-9:]+$/i.test(ip) && ip.includes(':')))];
  const data = status.data;
  return <details className="rounded-xl border bg-card p-3 text-sm"><summary className="cursor-pointer font-semibold">家庭 NAS → 入口 · ICMP</summary>
    <p className="my-2 text-muted-foreground">仅测入口往返延迟，不计入全链路耗时。注册时使用当前入口 IP（最多 64 个）。</p>
    <button className="rounded border px-2 py-1" disabled={!ips.length || ips.length > 64 || enroll.isPending} onClick={() => { if (!data?.ips.length || confirm('重新注册将替换当前目标，使旧令牌失效。继续？')) enroll.mutate(ips); }}>{data?.ips.length ? '重新注册' : '注册探针'}</button>
    {!!data?.ips.length && <button className="ml-2 underline" onClick={() => { if (confirm('撤销家庭探针？')) revoke.mutate(); }}>撤销</button>}
    {token && <p className="my-2 break-all">请复制到 NAS 的 PROBE_TOKEN（仅此次显示）：<code>{token}</code> <button onClick={() => setToken('')}>隐藏</button></p>}
    {(status.error || enroll.error || revoke.error) && <p role="alert">操作失败，请检查权限及入口 IP。</p>}
    {data?.at && <p>最近上报：{new Date(data.at).toLocaleString()} {Date.now() - data.at > 180000 && ' · 数据已过期'}</p>}
    {data?.ips.map(ip => { const row = data.rows.find(r => r.ip === ip); return <div key={ip}>NAS → {entries.find(e => e.subtitle === ip)?.label || ip} ({ip})：{!row ? '等待上报' : row.error ? '探测执行失败' : row.ms == null ? 'ICMP 无响应' : `${row.ms.toFixed(1)} ms`}</div>; })}
  </details>;
}
