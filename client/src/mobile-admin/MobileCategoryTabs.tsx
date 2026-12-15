import { useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown, X } from 'lucide-react';
import * as Primitive from '@radix-ui/react-dialog';
import { Dialog, DialogPortal } from '@/components/ui/dialog';
import type { SlidingTabItem } from '@/components/ui/sliding-tabs';

type Item<T extends string> = SlidingTabItem<T> & { group?: string; shortLabel?: string };
export function MobileCategoryTabs<T extends string>({ label, value, items, onChange, align = 'fill' }: {
  label:string; value:T; items:readonly Item<T>[]; onChange:(v:T)=>void; align?:'fill'|'start';
}) {
  const bar = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const [overflow,setOverflow] = useState(false);
  const [open,setOpen] = useState(false);
  const labels = items.map(i=>i.shortLabel || i.label).join('\n');
  useLayoutEffect(()=>{
    const root=bar.current, rail=strip.current;
    if (!root || !rail) return;
    const measure=()=>{
      // Compare with the *whole* bar, otherwise the chevron can keep itself visible after rotation.
      setOverflow(rail.scrollWidth > root.clientWidth + 1);
      const selected=rail.querySelector<HTMLElement>('[aria-pressed="true"]');
      if (!selected) return;
      const rect=selected.getBoundingClientRect(), bounds=rail.getBoundingClientRect();
      if (rect.left < bounds.left) rail.scrollLeft += rect.left-bounds.left;
      else if (rect.right > bounds.right) rail.scrollLeft += rect.right-bounds.right;
    };
    measure();
    const observer=typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    [root,rail,...rail.children].forEach(el=>observer?.observe(el));
    window.addEventListener('resize',measure);
    return ()=>{observer?.disconnect();window.removeEventListener('resize',measure);};
  },[value,labels,overflow]);
  const groups=Array.from(new Set(items.map(i=>i.group || '')));
  return <div className="mobile-category-bar" ref={bar}>
    <div ref={strip} role="group" aria-label={label} className="mobile-category-strip" data-align={align}>
      {items.map(item=><button type="button" key={item.value} disabled={item.disabled} aria-label={item.label} aria-pressed={item.value===value} onClick={()=>onChange(item.value)}><span>{item.shortLabel || item.label}</span></button>)}
    </div>
    {(overflow || open) && <Dialog open={open} onOpenChange={setOpen}><Primitive.Trigger className="mobile-category-expand" aria-label={`展开全部${label}`}><ChevronDown size={18}/></Primitive.Trigger>
      <DialogPortal><Primitive.Overlay className="fixed inset-0 z-50 bg-black/45"/><Primitive.Content aria-describedby={undefined} className="mobile-category-sheet fixed inset-x-0 bottom-0 z-50 max-h-[80dvh] overflow-y-auto rounded-t-2xl bg-background text-foreground">
        <header className="flex items-center justify-between"><Primitive.Title className="font-semibold">{label}</Primitive.Title><Primitive.Close className="grid size-11 place-items-center" aria-label="关闭分类"><X size={18}/></Primitive.Close></header>
        {groups.map(group=><section key={group} className="mb-3">{group && <h3 className="mb-2 text-xs text-muted-foreground">{group}</h3>}<div className="grid grid-cols-3 gap-2">{items.filter(item=>(item.group || '')===group).map(item=><button type="button" key={item.value} disabled={item.disabled} aria-pressed={value===item.value} onClick={()=>{onChange(item.value);setOpen(false);}} className="min-h-11 rounded-lg bg-muted px-1 text-sm aria-pressed:bg-primary/10 aria-pressed:text-primary">{item.label} {typeof item.badge==='number' && <small>{item.badge}</small>}{item.value===value && <Check size={13} className="inline"/>}</button>)}</div></section>)}
      </Primitive.Content></DialogPortal></Dialog>}
  </div>;
}
