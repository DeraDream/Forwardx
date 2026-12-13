import type { ReactNode } from 'react';
import { Activity, ArrowLeft } from 'lucide-react';
import { DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useMobileAdminLayout } from './layoutContext';

/** Keep Radix focus restoration and the native Back handler while changing the page layout. */
export function ProbeScreen({name,children,className}: {name:string;children:ReactNode;className:string}) {
  const mobile = useMobileAdminLayout();
  return <DialogContent hideClose={mobile} data-admin-editor={mobile || undefined} className={mobile ? 'flex min-h-0 flex-col gap-0 bg-background p-0' : className}>
    {mobile ? <DialogHeader className="flex-row items-center gap-2 space-y-0 border-b px-2 py-2 text-left"><DialogClose aria-label="返回列表" className="grid size-11 shrink-0 place-items-center rounded-lg"><ArrowLeft size={20}/></DialogClose><div className="min-w-0"><DialogTitle>链路探测</DialogTitle><DialogDescription className="truncate">{name}</DialogDescription></div></DialogHeader> : <DialogHeader><DialogTitle className="flex items-center gap-2"><Activity className="h-5 w-5"/>延迟探测</DialogTitle><DialogDescription>{name}</DialogDescription></DialogHeader>}
    {children}
  </DialogContent>;
}
export function ProbeBody({children}:{children:ReactNode}) {
  return useMobileAdminLayout() ? <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">{children}</div> : <>{children}</>;
}

export function ProbeTimeline({summary,rows,onCopy}: {summary:string; rows: {name:string;group?:string|null;status:string;tone:string;detail?:string|null;addresses:string[]}[];onCopy:(s:string)=>void}) {
  return <section className="rounded-xl border bg-card p-3"><header className="mb-2 border-b pb-3"><p className="text-xs text-muted-foreground">路径探测结果</p><strong className="text-xl">{summary}</strong></header>
    {!rows.length && <p className="py-3 text-sm text-muted-foreground">暂无分段结果</p>}
    <ol className="divide-y">{rows.map((r,i)=><li key={`${i}-${r.name}`} className="py-3"><div className="flex items-start justify-between gap-2"><span className="min-w-0 break-words text-sm font-medium">{r.group && <small className="block text-muted-foreground">{r.group}</small>}{r.name}</span><span className={`shrink-0 text-sm ${r.tone}`}>{r.status}</span></div>{r.detail && <p className="mt-1 break-words text-xs text-muted-foreground">{r.detail}</p>}{r.addresses.length>0 && <details className="mt-1 text-xs"><summary className="cursor-pointer py-2 text-muted-foreground">节点地址</summary>{r.addresses.map(a=><button type="button" key={a} onClick={()=>onCopy(a)} className="block min-h-11 break-all text-left">{a} · 复制</button>)}</details>}</li>)}</ol>
  </section>;
}
