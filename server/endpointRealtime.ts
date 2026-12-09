import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { pushEndpointPing } from "./agentEvents";
import { isRestrictedOutboundIp } from "./ssrf";
import { setBoundedMapValue } from "./boundedCache";

const pending = new Map<number, { id: string; ips: string[]; at: number }>();
const samples = new Map<string, { ms: number | null; at: number }>();
const report = z.object({
  id: z.string().uuid(),
  rows: z
    .array(
      z.object({
        ip: z.string().max(45),
        ms: z.number().int().min(0).max(60000).nullable(),
      }),
    )
    .max(8),
});
export function endpointSample(host: number, ip: string) {
  return samples.get(`${host}:${ip}`);
}
export function acceptEndpointReport(
  host: number,
  body: unknown,
  now = Date.now(),
) {
  const p = pending.get(host),
    r = report.safeParse(body);
  if (
    !p ||
    !r.success ||
    r.data.id !== p.id ||
    now - p.at > 10000 ||
    r.data.rows.length !== p.ips.length ||
    new Set(r.data.rows.map((row) => row.ip)).size !== p.ips.length ||
    r.data.rows.some((row) => !p.ips.includes(row.ip))
  )
    return false;
  for (const row of r.data.rows)
    setBoundedMapValue(
      samples,
      `${host}:${row.ip}`,
      { ms: row.ms, at: now },
      8192,
    );
  pending.delete(host);
  return true;
}
export function realtimeEdges(
  host: number,
  entries: { id: number; name: string; ip: string }[],
  unavailable: string,
  now = Date.now(),
  push = pushEndpointPing,
  intervalMs = 2000,
) {
  const valid = (ip: string) => !!isIP(ip) && !isRestrictedOutboundIp(ip);
  const sample = (ip: string) => samples.get(`${host}:${ip}`);
  const prior = pending.get(host);
  let disconnected = false;
  if (!unavailable && (!prior || now - prior.at > 10000)) {
    const ips = [
      ...new Set(
        entries
          .map((e) => e.ip)
          .filter((ip) => valid(ip) && now - (sample(ip)?.at || 0) >= intervalMs),
      ),
    ]
      .sort((a, b) => (sample(a)?.at || 0) - (sample(b)?.at || 0))
      .slice(0, 8);
    if (ips.length) {
      const id = randomUUID();
      if (push(host, { id, ips }))
        setBoundedMapValue(pending, host, { id, ips, at: now }, 2048);
      else disconnected = true;
    }
  }
  return entries.map((e) => {
    const s = sample(e.ip);
    return {
      id: e.id,
      name: e.name,
      at: s ? new Date(s.at).toISOString() : null,
      label:
        unavailable ||
        (!valid(e.ip)
          ? "需要公网 IP"
          : disconnected
            ? "事件流未连接"
            : !s
              ? "探测中"
              : now - s.at > 15000
                ? "已过期"
                : s.ms === null
                  ? "无响应"
                  : `${s.ms} ms`),
    };
  });
}
