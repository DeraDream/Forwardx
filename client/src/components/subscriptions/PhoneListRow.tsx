import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

export function PhoneListRow({ title, summary, status, onOpen, actions, id, focused }: {
  title: string; summary: string; status?: string; onOpen: () => void; actions: ReactNode; id?: string; focused?: boolean;
}) {
  return <article id={id} className={`flex min-w-0 items-center gap-2 border-b px-3 last:border-0 ${focused ? 'bg-primary/10' : ''}`}>
    <button type="button" className="min-w-0 flex-1 py-3 text-left" onClick={onOpen}>
      <strong className="block truncate text-sm">{title}</strong>
      <span className="block truncate text-xs text-muted-foreground">{summary}</span>
    </button>
    {status && <span className="shrink-0 rounded-md bg-muted px-2 py-1 text-xs">{status}</span>}{actions}
  </article>;
}
export function PhoneActions({ name, items }: { name: string; items: { label: string; run: () => void; disabled?: boolean }[] }) {
  return <DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label={`${name} 更多操作`}>⋯</Button></DropdownMenuTrigger><DropdownMenuContent align="end">{items.map(item => <DropdownMenuItem key={item.label} disabled={item.disabled} onSelect={item.run}>{item.label}</DropdownMenuItem>)}</DropdownMenuContent></DropdownMenu>;
}
export const phoneEmpty = (message: string) => <p className="py-12 text-center text-sm text-muted-foreground">{message}</p>;
