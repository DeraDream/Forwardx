import type { ReactNode } from 'react';
import type { SlidingTabItem } from '@/components/ui/sliding-tabs';

/** Native picker keeps even the last category reachable without horizontal scrolling. */
export function MobileCategory<T extends string>({ label, value, items, onChange }: {
  label: string; value: T; items: readonly SlidingTabItem<T>[]; onChange: (value: T) => void;
}) {
  return <label className="flex min-h-11 items-center gap-3 rounded-xl border bg-card px-3 text-sm"><span className="text-muted-foreground">{label}</span><select aria-label={label} className="min-h-11 min-w-0 flex-1 bg-transparent text-right font-medium" value={value} onChange={e => onChange(e.target.value as T)}>{items.map(item => <option key={item.value} value={item.value} disabled={item.disabled}>{item.label}{typeof item.badge === 'number' ? `（${item.badge}）` : ''}</option>)}</select></label>;
}

export function MobileFold({ enabled, label, children }: { enabled: boolean; label: string; children: ReactNode }) {
  if (!enabled) return <>{children}</>;
  return <details className="rounded-xl border bg-card px-3"><summary className="cursor-pointer py-3 text-sm font-medium">{label}</summary><div className="grid gap-2 pb-3">{children}</div></details>;
}

export function MobileSections<T extends string>({ value, options, onChange }: { value: T; options: readonly {value:T;label:string}[]; onChange:(v:T)=>void }) {
  return <div aria-label="内容分类" role="group" className="flex gap-1 rounded-xl border bg-card p-1">{options.map(item => <button key={item.value} type="button" aria-pressed={item.value === value} className="min-h-10 flex-1 rounded-lg text-sm aria-pressed:bg-primary aria-pressed:font-medium aria-pressed:text-primary-foreground" onClick={()=>onChange(item.value)}>{item.label}</button>)}</div>;
}
