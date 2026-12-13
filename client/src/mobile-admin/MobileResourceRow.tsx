import { useId, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';

/** Controls are siblings of the disclosure button: toggling a resource never opens its details. */
export function MobileResourceRow({name, subtitle, indicator, controls, children}: {
  name: string; subtitle: ReactNode; indicator?: ReactNode; controls?: ReactNode; children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <article className="min-w-0 rounded-xl border bg-card text-card-foreground">
    <div className="flex items-center gap-1 px-3"><button type="button" aria-expanded={open} aria-controls={id} onClick={()=>setOpen(!open)} className="flex min-h-16 min-w-0 flex-1 items-center gap-2 py-2 text-left">
      <span className="min-w-0 flex-1"><strong className="block truncate text-sm">{name}</strong><span className="mt-1 block truncate text-xs text-muted-foreground">{subtitle}</span></span><ChevronDown aria-hidden size={16} className={open ? 'rotate-180' : ''}/>
    </button>{indicator}{controls}</div>
    <div id={id} hidden={!open} className="border-t px-3 py-2">{open && children}</div>
  </article>;
}

export function MobileField({label, children}: {label:string; children:ReactNode}) {
  return <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-start gap-2 py-2 text-sm"><span className="text-muted-foreground">{label}</span><div className="min-w-0 break-words">{children}</div></div>;
}

export function MobileCommands({items}: {items: {label:string;run:()=>void; danger?:boolean; disabled?:boolean}[]}) {
  return <div className="mt-2 grid grid-cols-3 gap-1 border-t py-2">{items.map(item => <button key={item.label} type="button" disabled={item.disabled} onClick={item.run} className={`min-h-11 rounded-lg bg-muted/60 px-1 text-xs disabled:opacity-50 ${item.danger ? 'text-destructive' : 'text-foreground'}`}>{item.label}</button>)}</div>;
}
