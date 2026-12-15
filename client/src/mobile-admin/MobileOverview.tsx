import type { ReactNode } from 'react';
import { Activity, ArrowDownLeft, ArrowUpRight, ChevronRight, Route, Server } from 'lucide-react';
import { Link } from 'wouter';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';

type Props = {
  hosts?: number; online?: number; rules?: number; active?: number;
  inbound: string; outbound: string; trend: { label: string; bytesIn: number; bytesOut: number }[];
  trendStatus: string; formatBytes: (bytes: number) => string;
  used: string; billed: string; cost: string; reminders: ReactNode; breakdown: ReactNode;
};
const panel = 'rounded-2xl border border-border/60 bg-card p-4';

export function MobileOverview(p: Props) {
  const offline = p.hosts != null && p.online != null ? Math.max(0, p.hosts - p.online) : null;
  const status = offline == null ? '暂无主机状态' : !p.hosts ? '尚未添加主机' : offline ? `${offline} 台主机离线` : '所有主机在线';
  return <div className="space-y-3">
    <section className={panel}>
      <div className="flex items-center justify-between gap-2"><h2 className="font-semibold">运行概况</h2><span className="flex items-center gap-1.5 text-xs text-muted-foreground"><span className={`size-2 rounded-full ${offline == null || !p.hosts ? 'bg-muted-foreground' : offline ? 'bg-amber-500' : 'bg-emerald-500'}`} />{status}</span></div>
      <div className="mt-3 grid grid-cols-2 divide-x border-t pt-3">
        {[{ url: '/hosts', title: '主机', count: p.hosts, detail: `${p.online ?? '—'} 台在线`, icon: Server }, { url: '/rules', title: '转发规则', count: p.rules, detail: `${p.active ?? '—'} 条启用`, icon: Route }].map(({url,title,count,detail,icon: Icon}, i) => <Link key={url} href={url} className={i ? 'pl-4' : 'pr-4'}>
          <span className="flex items-center gap-1.5 text-sm text-muted-foreground"><Icon size={15}/>{title}<ChevronRight size={14} className="ml-auto"/></span><strong className="mt-1 block text-3xl tabular-nums">{count ?? '—'}</strong><small className="text-muted-foreground">{detail}</small>
        </Link>)}
      </div>
    </section>
    <section className={panel}>
      <h2 className="font-semibold">流量概况</h2>
      <div className="my-3 grid grid-cols-2 gap-2">
        {[{text:'累计入站', value:p.inbound, icon:ArrowDownLeft,color:'text-emerald-600'}, {text:'累计出站',value:p.outbound,icon:ArrowUpRight,color:'text-indigo-500'}].map(({text,value,icon:Icon,color}) => <div key={text} className="rounded-xl bg-muted/60 p-3"><span className="flex items-center gap-1 text-xs text-muted-foreground"><Icon size={15} className={color}/>{text}</span><strong className="mt-1 block text-lg tabular-nums">{value}</strong></div>)}
      </div>
      <p className="mb-1 text-xs text-muted-foreground">近 24 小时 · 每小时流量</p>
      {p.trend.length ? <div className="h-36 min-w-0" aria-label="近24小时入站和出站流量折线图"><ResponsiveContainer width="100%" height="100%"><LineChart data={p.trend} margin={{top:8,left:0,right:8,bottom:0}}><CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="3 3"/><XAxis dataKey="label" minTickGap={45} tick={{fontSize:10}} tickLine={false} axisLine={false}/><YAxis width={52} tickCount={4} tickFormatter={p.formatBytes} tick={{fontSize:10}} tickLine={false} axisLine={false}/><Tooltip formatter={v => p.formatBytes(Number(v))}/><Line type="linear" dataKey="bytesIn" name="入站" stroke="#059669" strokeWidth={2} dot={p.trend.length===1} isAnimationActive={false}/><Line type="linear" dataKey="bytesOut" name="出站" stroke="#6366f1" strokeWidth={2} strokeDasharray="5 2" dot={p.trend.length===1} isAnimationActive={false}/></LineChart></ResponsiveContainer></div> : <p className="py-5 text-center text-sm text-muted-foreground">{p.trendStatus}</p>}
      <details className="mt-2 border-t pt-2"><summary className="cursor-pointer py-2 text-sm">分类流量明细</summary>{p.breakdown}</details>
    </section>
    <section className={panel}><h2 className="mb-2 flex items-center gap-2 font-semibold"><Activity size={16}/>我的消耗</h2><dl className="divide-y">{[['已用流量',p.used],['计费流量',p.billed],['计费消费',p.cost]].map(([label,value]) => <div key={label} className="flex items-center justify-between gap-3 py-2 text-sm"><dt className="text-muted-foreground">{label}</dt><dd className="font-medium tabular-nums">{value}</dd></div>)}</dl></section>
    {p.reminders}
  </div>;
}
