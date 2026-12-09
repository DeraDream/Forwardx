import { trpc } from '@/lib/trpc';

/** Read-only: both views consume the same latest samples, never dispatch a test. */
export function NasProbeCard({ hostIds }: { hostIds: number[] }) {
  const query = trpc.nasProbe.status.useQuery(undefined, { refetchInterval: 30000 });
  const data = query.data;
  if (!data?.name) return null;
  const entries = data.entries.filter(entry => hostIds.includes(entry.id));
  if (!entries.length) return null;
  return <section className="rounded-lg border bg-card p-3 text-sm"><h3 className="font-semibold">用户端 → 入口 · ICMP</h3>
    {entries.map(entry => { const row = data.rows.find(r => r.ip === entry.ip); return <p key={entry.id}>{data.name} → {entry.label} ({entry.ip})：{!row ? '等待上报' : row.error ? '探测执行失败' : row.ms == null ? 'ICMP 无响应' : `${row.ms.toFixed(1)} ms`}</p>; })}
    <small className="text-muted-foreground">不计入全链路耗时。{data.at && `最近上报 ${new Date(data.at).toLocaleTimeString()}${Date.now()-data.at > 180000 ? ' · 数据已过期' : ''}`}</small>
  </section>;
}
