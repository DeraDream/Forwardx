import { executeRaw, getDatabaseKind } from "./dbRuntime";
import { quoteIdentifier as q } from "./dbCompat";
import {queryRaw} from './dbRuntime';
import {getSetting,setSetting} from './repositories/settingsRepository';

const BACKFILL_MARKER='tcping-current-backfill-v1';
/** Read legacy history without modifying it, and initialize only rules that
 * still exist. Keyset batches avoid loading every rule or sample in memory.
 * Upserts are timestamp fenced, so retries cannot overwrite newer probes. */
export async function backfillCurrentTcping() {
  if(await getSetting(BACKFILL_MARKER)) return 0;
  let lastId=0, count=0;
  for (;;) {
    const rules=await queryRaw<{id:number}>(`SELECT ${q('id')} FROM ${q('forward_rules')} WHERE ${q('id')} > ? ORDER BY ${q('id')} ASC LIMIT 200`,[lastId]);
    if(!rules.length) break;
    for(const rule of rules) {
      const id=Number(rule.id);
      const rows=await queryRaw<Record<string,any>>(`SELECT ${['ruleId','hostId','latencyMs','isTimeout','probeCount','probeSuccesses','healthStatus','healthPending','recordedAt'].map(q).join(',')} FROM ${q('tcping_stats')} WHERE ${q('ruleId')} = ? ORDER BY ${q('recordedAt')} DESC, ${q('id')} DESC LIMIT 1`,[id]);
      if(rows[0]) {await recordCurrentTcping(rows[0],{preserveOnEqual:true});count++;}
      lastId=id;
    }
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
  await setSetting(BACKFILL_MARKER,String(Math.floor(Date.now()/1000)));
  return count;
}

/** Durable current health. This table is never pruned with history. */
export async function recordCurrentTcping(row: Record<string, any>, options: {preserveOnEqual?:boolean} = {}) {
  const columns = [
    "ruleId",
    "hostId",
    "latencyMs",
    "isTimeout",
    "probeCount",
    "probeSuccesses",
    "healthStatus",
    "healthPending",
    "recordedAt",
  ];
  const values = [
    row.ruleId,
    row.hostId,
    row.latencyMs ?? null,
    row.isTimeout === true || row.isTimeout === 1 || row.isTimeout === '1',
    row.probeCount ?? 1,
    row.probeSuccesses ?? 0,
    row.healthStatus ?? null,
    row.healthPending === true || row.healthPending === 1 || row.healthPending === '1',
    row.recordedAt ?? new Date(),
  ];
  const mysql = getDatabaseKind() === "mysql";
  const comparison=options.preserveOnEqual?'>':'>=';
  const incoming = (column: string) =>
    mysql ? `VALUES(${q(column)})` : `excluded.${q(column)}`;
  const mutable = columns.filter((column) => column !== "ruleId");
  // recordedAt is deliberately last: MySQL assignments execute left-to-right.
  const updates = mutable.map(
    (column) =>
      `${q(column)} = ${mysql ? `IF(${incoming("recordedAt")} ${comparison} ${q("recordedAt")}, ${incoming(column)}, ${q(column)})` : incoming(column)}`,
  );
  const conflict = mysql
    ? `ON DUPLICATE KEY UPDATE ${updates.join(", ")}`
    : `ON CONFLICT (${q("ruleId")}) DO UPDATE SET ${updates.join(", ")} WHERE excluded.${q("recordedAt")} ${comparison} ${q("tcping_latest")}.${q("recordedAt")}`;
  await executeRaw(
    `INSERT INTO ${q("tcping_latest")} (${columns.map(q).join(",")}) VALUES (${columns.map(() => "?").join(",")}) ${conflict}`,
    values,
  );
}
