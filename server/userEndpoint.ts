import { getSetting, setSetting } from "./repositories/settingsRepository";

const key = (userId: number) => `userEndpointHost:${userId}`;
export async function getUserEndpoint(userId: number) {
  return Number(await getSetting(key(userId))) || null;
}
export async function saveUserEndpoint(
  userId: number,
  hostId: number,
  enabled: boolean,
) {
  if (enabled || (await getUserEndpoint(userId)) === hostId) {
    await setSetting(key(userId), enabled ? String(hostId) : null);
  }
}

// Linux iputils and BusyBox both print min/avg/max; do not use command runtime as RTT.
export function pingAverage(output: string) {
  const match = /(?:rtt|round-trip)[^\n]*?=\s*[\d.]+\/([\d.]+)\/[\d.]+/.exec(
    output,
  );
  if (!match) return null;
  const ms = Number(match[1]);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}
