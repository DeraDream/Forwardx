import { createContext, useContext, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'wouter';
import { ArrowLeft, Settings, UserRound, type LucideIcon } from 'lucide-react';
import './mobile-admin.css';

type Destination = { path: string; label: string; icon: LucideIcon; externalUrl?: string };
const sections = [ ['/', '概览'], ['/tunnels', '链路'], ['/rules', '规则'], ['/subscription-center', '订阅'] ] as const;
const ActionSlot = createContext<HTMLDivElement | null | undefined>(undefined);

export function useMobileAdminLayout() {
  return useContext(ActionSlot) !== undefined;
}

/** Keep page handlers, permission checks and disabled states with the form owner. */
export function MobileHeaderAction({ children }: { children: ReactNode }) {
  const slot = useContext(ActionSlot);
  return slot === undefined ? children : slot && createPortal(children, slot);
}

export function MobileAdminShell({ path, items, children, onAccount }: {
  path: string; items: Destination[]; children: ReactNode; onAccount: () => void;
}) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const tabs = sections.flatMap(([url, label]) => {
    const item = items.find(i => i.path === url);
    return item ? [{ ...item, label }] : [];
  });
  const home = path === '/';
  const active = tabs.find(i => i.path === path);
  const management = items.filter(i => !sections.some(([url]) => i.path === url) && i.path !== '/settings');
  return <div className="mobile-admin-shell">
    <header className="mobile-admin-top">
      {!home && !active && <Link href="/" aria-label="回到概览"><ArrowLeft /></Link>}
      <strong>{active?.label || items.find(i => i.path === path)?.label || '管理'}</strong>
      <div className="ml-auto flex items-center" ref={setSlot} />
      {home && <><button aria-label="账户操作" onClick={onAccount}><UserRound /></button>{items.some(i => i.path === '/settings') && <Link aria-label="系统设置" href="/settings"><Settings /></Link>}</>}
    </header>
    <main className="mobile-admin-body">
      <ActionSlot.Provider value={slot}>{children}</ActionSlot.Provider>
      {home && <details className="mt-3 rounded-xl border bg-card p-3"><summary className="cursor-pointer font-medium">后台管理</summary><div className="mt-2 grid grid-cols-2 gap-1">{management.map(({icon: Icon, ...item}) => {
        const label = <><Icon size={17}/>{item.label}</>;
        const cls = 'flex min-h-11 items-center gap-2 rounded-lg px-2 text-sm hover:bg-accent';
        return item.externalUrl ? <a key={item.path} className={cls} href={item.externalUrl} target="_blank" rel="noopener noreferrer">{label}</a> : <Link key={item.path} className={cls} href={item.path}>{label}</Link>;
      })}</div></details>}
    </main>
    <nav className="mobile-admin-tabs" aria-label="管理员主导航">{tabs.map(({path: url,label,icon: Icon}) => <Link key={url} href={url} aria-current={url === path ? 'page' : undefined}><Icon size={21}/><span>{label}</span></Link>)}</nav>
  </div>;
}
