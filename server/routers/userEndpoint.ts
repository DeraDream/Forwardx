import { realtimeEdges } from '../endpointRealtime';
import { isAgentVersionAtLeast } from '../agentRouteUtils';
import { isIP } from "node:net";
import { z } from "zod";
import { protectedProcedure, router } from "../_core/trpc";
import { getHostById, getHostOptions } from "../repositories/hostRepository";
import { getSetting } from "../repositories/settingsRepository";
import { getUserEndpoint, pingAverage } from "../userEndpoint";
import { visibleHostQueryScope } from "./hosts";
import {
  getLookingGlassAgentTaskStatus,
  hasActiveLookingGlassTask,
} from "../lookingGlassAgentTasks";
import { hasActiveIperf3Task } from "../iperf3AgentTasks";
import { lookingGlassRouter } from "./lookingGlass";
import { isRestrictedOutboundIp } from "../ssrf";
import { setBoundedMapValue } from "../boundedCache";

// Cache opaque task IDs only. Success, timeout and ownership come from the Agent task store.
const samples = new Map<string, { taskId: string; at: number }>();
export const userEndpointRouter = router({
  selected: protectedProcedure.query(({ ctx }) => getUserEndpoint(ctx.user.id)),
  measure: protectedProcedure
    .input(z.object({ hostIds: z.array(z.number().int().positive()).max(256), realtime: z.boolean().optional() }))
    .mutation(async ({ ctx, input }) => {
      const user = ctx.user;
      const sourceId = await getUserEndpoint(user.id);
      const source = sourceId ? await getHostById(sourceId) : null;
      if (
        !source?.agentVersion ||
        source.agentVersion.includes("iptables-only") ||
        (user.role !== "admin" && source.userId !== user.id)
      )
        return null;
      if (
        user.role !== "admin" &&
        (await getSetting("lookingGlassUserEnabled")) === "false"
      )
        throw new Error("网络测试已关闭");
      const scope = await visibleHostQueryScope(user);
      const hosts = (await getHostOptions(
        scope.ownerUserId,
        scope.allowedHostIds,
        scope.sortUserId,
      )) as {
        id: number;
        name: string;
        entryIp?: string;
        ipv4?: string;
        ipv6?: string;
        ip?: string;
      }[];
      const ids = new Set(input.hostIds);
      const entries = hosts
        .filter((h) => ids.has(h.id))
        .map((h) => ({
          id: h.id,
          name: h.name,
          ip: (h.entryIp || h.ipv4 || h.ip || h.ipv6 || "").trim(),
        }));
      if (input.realtime) {
        const unavailable = !source.isOnline ? '观测点离线' : !isAgentVersionAtLeast(source.agentVersion, '2.2.258') ? '需升级 Agent' : '';
        return {name:source.name, entries:realtimeEdges(source.id,entries,unavailable)};
      }
      const prefix = `${user.id}:${source.id}:`;
      const valid = (ip: string) => !!isIP(ip) && !isRestrictedOutboundIp(ip);
      const age = (ip: string) => samples.get(prefix + ip)?.at || 0;
      const next = entries
        .filter((e) => valid(e.ip) && Date.now() - age(e.ip) > 60000)
        .sort((a, b) => age(a.ip) - age(b.ip))[0];
      if (
        source.isOnline &&
        next &&
        !hasActiveLookingGlassTask(source.id) &&
        !hasActiveIperf3Task(source.id)
      ) {
        try {
          const task = await lookingGlassRouter.createCaller(ctx).start({
            hostId: source.id,
            target: next.ip,
            method: isIP(next.ip) === 6 ? "ping6" : "ping",
          });
          setBoundedMapValue(
            samples,
            prefix + next.ip,
            { taskId: task.taskId, at: Date.now() },
            4096,
          );
        } catch {
          // Concurrent views or manual diagnostics may have claimed the same host.
          if (
            !hasActiveLookingGlassTask(source.id) &&
            !hasActiveIperf3Task(source.id)
          )
            setBoundedMapValue(
              samples,
              prefix + next.ip,
              { taskId: "", at: Date.now() },
              4096,
            );
        }
      }
      return {
        name: source.name,
        entries: entries.map((e) => {
          const sample = samples.get(prefix + e.ip);
          const task =
            sample && getLookingGlassAgentTaskStatus(source.id, sample.taskId);
          const ms =
            task?.status === "success" ? pingAverage(task.output) : null;
          const label = !source.isOnline
            ? "观测点离线"
            : !valid(e.ip)
              ? "需要公网 IP"
              : !task
                ? sample?.taskId === ""
                  ? "无法启动探测"
                  : "等待采样"
                : task.status === "running" || task.status === "queued"
                  ? "探测中"
                  : ms !== null
                    ? `${ms.toFixed(1)} ms`
                    : /100% packet loss|0 (?:packets )?received/.test(
                          task.output,
                        )
                      ? "ICMP 无响应"
                      : "探测失败";
          return {
            id: e.id,
            name: e.name,
            label,
            at: task?.finishedAt || null,
          };
        }),
      };
    }),
});
