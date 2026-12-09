import { useEffect, useState } from "react";
import { trpc } from "@/lib/trpc";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../server/routers";
type Snapshot = inferRouterOutputs<AppRouter>["userEndpoint"]["measure"];
export function useRealtimeEndpoint(hostIds: number[], enabled: boolean) {
  const selected = trpc.userEndpoint.selected.useQuery();
  const ids = [...new Set(hostIds.filter((id) => id > 0))]
    .sort((a, b) => a - b)
    .slice(0, 256)
    .join(",");
  const key = `${selected.data}:${ids}`;
  const [sample, setSample] = useState<{ key: string; value: Snapshot } | null>(
    null,
  );
  const { mutateAsync } = trpc.userEndpoint.measure.useMutation();
  useEffect(() => {
    if (!enabled || !selected.data || !ids) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      if (!document.hidden) {
        try {
          const value = await mutateAsync({
            hostIds: ids.split(",").map(Number),
            realtime: true,
          });
          if (active) setSample({ key, value });
        } catch {
          /* Existing data expires visually; never invent latency. */
        }
      }
      if (active) timer = setTimeout(tick, 2000);
    };
    void tick();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [enabled, selected.data, ids, key, mutateAsync]);
  return enabled && sample?.key === key ? sample.value : null;
}
