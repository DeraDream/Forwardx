import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';

type Flow = { step:number; steps:readonly string[]; select:(index:number)=>void };
const EditorContext = createContext<Flow | null>(null);

/** Lives inside the dialog mount, so each new editing session starts at the first screen. */
export function MobileEditorFlow({enabled,steps,children}: {enabled:boolean;steps:readonly string[];children:ReactNode}) {
  const [step,select] = useState(0);
  if (!enabled) return <>{children}</>;
  return <EditorContext.Provider value={{step,steps,select}}>{children}</EditorContext.Provider>;
}
export function EditorNavigation() {
  const flow = useContext(EditorContext);
  if (!flow) return null;
  return <nav aria-label="编辑步骤" className="flex shrink-0 gap-1 border-b px-2 pb-2">{flow.steps.map((name,i)=><button type="button" key={name} aria-current={i===flow.step?'step':undefined} onClick={()=>flow.select(i)} className="min-h-11 min-w-0 flex-1 rounded-lg bg-muted/60 text-xs aria-[current=step]:bg-primary aria-[current=step]:text-primary-foreground">{i+1} · {name}</button>)}</nav>;
}
export function EditorStep({index,children}: {index:number;children:ReactNode}) {
  const flow = useContext(EditorContext);
  const section = useRef<HTMLElement>(null);
  const active = flow?.step === index;
  useLayoutEffect(() => {
    if (active && section.current?.parentElement) section.current.parentElement.scrollTop = 0;
  }, [active]);
  if (!flow) return <>{children}</>;
  // Preserve uncontrolled fields, node ordering and async validation while moving between steps.
  return <section ref={section} hidden={!active} onInvalidCapture={event => {
    const field = event.target;
    if (active || !(field instanceof HTMLElement)) return;
    event.preventDefault();
    if (field.closest('form')?.querySelector('input:invalid,select:invalid,textarea:invalid') !== field) return;
    flow.select(index);
    requestAnimationFrame(() => field.focus());
  }} aria-label={flow.steps[index]} className="space-y-3">{children}</section>;
}
export function EditorReview({values}: {values:readonly [string,string][]}) {
  const flow = useContext(EditorContext);
  if (!flow || flow.step!==flow.steps.length-1) return null;
  return <section className="rounded-xl border bg-card p-3"><h3 className="mb-2 text-sm font-semibold">保存前确认</h3><dl className="divide-y">{values.map(([k,v])=><div key={k} className="flex justify-between gap-4 py-2 text-sm"><dt className="shrink-0 text-muted-foreground">{k}</dt><dd className="min-w-0 break-all text-right">{v || '未填写'}</dd></div>)}</dl></section>;
}
export function EditorFooter({children}: {children:ReactNode}) {
  const flow = useContext(EditorContext);
  if (!flow || flow.step === flow.steps.length-1) return <>{children}</>;
  return <div className="flex shrink-0 justify-between gap-2 border-t bg-background p-3"><Button type="button" variant="ghost" disabled={!flow.step} onClick={()=>flow.select(flow.step-1)}>上一步</Button><Button type="button" onClick={()=>flow.select(flow.step+1)}>下一步：{flow.steps[flow.step+1]}</Button></div>;
}
