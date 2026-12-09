import { useEffect, useState } from "react";
import { trpc } from "@/lib/trpc";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../server/routers";

type Snapshot = inferRouterOutputs<AppRouter>["userEndpoint"]["measure"];
export function UserEndpointLatency({ hostIds }: { hostIds: number[] }) {
  const selected = trpc.userEndpoint.selected.useQuery();
  const ids = [...new Set(hostIds.filter((id) => id > 0))]
    .sort((a, b) => a - b)
    .slice(0, 256)
    .join(",");
  const selection = `${selected.data}:${ids}`;
  const [snapshot, setSnapshot] = useState<{
    key: string;
    value: Snapshot;
    failed: boolean;
  } | null>(null);
  const { mutateAsync } = trpc.userEndpoint.measure.useMutation();
  useEffect(() => {
    if (!selected.data || !ids) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      if (!document.hidden) {
        try {
          const value = await mutateAsync({
            hostIds: ids.split(",").map(Number),
          });
          if (active) setSnapshot({ key: selection, value, failed: false });
        } catch {
          if (active)
            setSnapshot({ key: selection, value: null, failed: true });
        }
      }
      if (active) timer = setTimeout(refresh, 10000);
    };
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [selected.data, ids, selection, mutateAsync]);
  if (!selected.data || !ids || snapshot?.key !== selection) return null;
  if (snapshot.failed)
    return (
      <p className="text-xs text-muted-foreground">用户端 ICMP 探测暂不可用</p>
    );
  const data = snapshot.value;
  if (!data?.entries.length) return null;
  return (
    <section className="rounded-lg border bg-card p-3 text-sm">
      <strong>用户端 → 入口 · ICMP</strong>
      {data.entries.map((e) => (
        <p key={e.id}>
          {data.name} → {e.name}：{e.label}{" "}
          {e.at && (
            <small>
              {new Date(e.at).toLocaleTimeString()}
              {Date.now() - Date.parse(e.at) > 180000 && " · 已过期"}
            </small>
          )}
        </p>
      ))}
      <small className="text-muted-foreground">
        按需采样，不计入全链路耗时。
      </small>
    </section>
  );
}
