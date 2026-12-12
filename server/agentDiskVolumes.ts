import { z } from "zod";
import { setBoundedMapValue } from "./boundedCache";

const volume = z.object({
  mount: z.string().startsWith("/").max(512),
  used: z.number().int().nonnegative().safe(),
  total: z.number().int().positive().safe(),
  usage: z.number().int().min(0).max(100),
});
export type DiskVolume = z.infer<typeof volume>;
const report = z.array(volume).max(64);
const latest = new Map<number, DiskVolume[]>();

// Live card detail only: do not duplicate a volume list in every history row.
export function updateDiskVolumes(hostId: number, input: unknown) {
  const result = report.safeParse(input);
  if (!result.success || !result.data.length) latest.delete(hostId);
  else setBoundedMapValue(latest, hostId, result.data, 4096);
}

export function getDiskVolumes(hostId: number) {
  return latest.get(hostId) ?? [];
}
