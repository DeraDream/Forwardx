import { STORAGE_HISTORY_TABLES } from "../shared/storage";
import { executeRaw, getDatabaseKind, rawAffectedRows } from "./dbRuntime";
import { quoteIdentifier as q } from "./dbCompat";

/** A bounded automatic sweep, not a stop-the-world multi-million-row DELETE.
 * The explicit storage job can finish larger backlogs in a worker thread. */
export async function pruneProbeHistory(
  table: (typeof STORAGE_HISTORY_TABLES)[number],
  cutoff: Date,
) {
  if (!STORAGE_HISTORY_TABLES.includes(table))
    throw new Error("Not a probe history table");
  const seconds = Math.floor(cutoff.getTime() / 1000);
  if (getDatabaseKind() !== "sqlite")
    return rawAffectedRows(
      await executeRaw(`DELETE FROM ${q(table)} WHERE ${q("recordedAt")} < ?`, [
        seconds,
      ]),
    );
  let removed = 0;
  for (let batch = 0; batch < 200; batch++) {
    const count = rawAffectedRows(
      await executeRaw(
        `DELETE FROM ${q(table)} WHERE ${q("id")} IN (SELECT ${q("id")} FROM ${q(table)} WHERE ${q("recordedAt")} < ? ORDER BY ${q("recordedAt")},${q("id")} LIMIT 500)`,
        [seconds],
      ),
    );
    removed += count;
    if (!count) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return removed;
}
