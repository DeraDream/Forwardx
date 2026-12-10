import { executeRaw, queryRaw, rawAffectedRows } from "./dbRuntime";
import { epochSeconds, quoteIdentifier as q, boolLiteral } from "./dbCompat";

const activeEdge = `SELECT 1 FROM ${q("topology_segment_latest")} edge
  JOIN ${q("forward_rules")} rule ON rule.${q("id")} = edge.${q("ruleId")}
  WHERE edge.${q("sourceHostId")} = incident.${q("sourceHostId")}
    AND edge.${q("segmentKey")} = incident.${q("segmentKey")}
    AND rule.${q("userId")} = incident.${q("userId")}
    AND COALESCE(rule.${q("pendingDelete")}, ${boolLiteral(false)}) = ${boolLiteral(false)}
    AND rule.${q("isEnabled")} = ${boolLiteral(true)}`;

/** End historical incidents, never fabricate a recovery or emit a TG recovery. */
export async function closeDeletedHostIncidents(
  hostId: number,
  now = new Date(),
) {
  const at = epochSeconds(now);
  return rawAffectedRows(
    await executeRaw(
      `UPDATE ${q("topology_segment_incidents")}
    SET ${q("closedAt")} = ?, ${q("closeReason")} = 'target-deleted', ${q("updatedAt")} = ?
    WHERE ${q("recoveredAt")} IS NULL AND ${q("closedAt")} IS NULL
      AND (${q("sourceHostId")} = ? OR ${q("targetHostId")} = ?)`,
      [at, at, hostId, hostId],
    ),
  );
}
export async function closeRetiredRuleIncidents(
  ruleIds: number[],
  now = new Date(),
) {
  const ids = [...new Set(ruleIds)].filter(
    (id) => Number.isInteger(id) && id > 0,
  );
  if (!ids.length) return 0;
  const at = epochSeconds(now);
  let count = 0;
  // Check sharing before removing the retired rules' latest-edge snapshots.
  // An outage belongs to a physical edge, not to a single rule.
  for (let offset = 0; offset < ids.length; offset += 200) {
    const batch = ids.slice(offset, offset + 200),
      marks = batch.map(() => "?").join(",");
    const candidates = await queryRaw<{ id: number }>(
      `SELECT incident.${q("id")} FROM ${q("topology_segment_incidents")} incident
      WHERE incident.${q("recoveredAt")} IS NULL AND incident.${q("closedAt")} IS NULL
      AND EXISTS (SELECT 1 FROM ${q("topology_segment_latest")} retired
        WHERE retired.${q("ruleId")} IN (${marks}) AND retired.${q("sourceHostId")} = incident.${q("sourceHostId")} AND retired.${q("segmentKey")} = incident.${q("segmentKey")})
      AND NOT EXISTS (${activeEdge})`,
      batch,
    );
    for (const row of candidates)
      count += rawAffectedRows(
        await executeRaw(
          `UPDATE ${q("topology_segment_incidents")} SET ${q("closedAt")} = ?, ${q("closeReason")} = 'link-removed', ${q("updatedAt")} = ? WHERE ${q("id")} = ? AND ${q("closedAt")} IS NULL AND ${q("recoveredAt")} IS NULL`,
          [at, at, row.id],
        ),
      );
    await executeRaw(
      `DELETE FROM ${q("topology_segment_latest")} WHERE ${q("ruleId")} IN (${marks})`,
      batch,
    );
  }
  return count;
}
/** Repair old incidents when opening logs, including resources removed by older panels. */
export async function reconcileOrphanedTopologyIncidents(now = new Date()) {
  const rows = await queryRaw<{
    id: number;
    sourceHostId: number;
    targetHostId: number | null;
  }>(`SELECT incident.${q("id")}, incident.${q("sourceHostId")}, incident.${q("targetHostId")}
    FROM ${q("topology_segment_incidents")} incident
    WHERE incident.${q("recoveredAt")} IS NULL AND incident.${q("closedAt")} IS NULL
      AND (NOT EXISTS (SELECT 1 FROM ${q("hosts")} host WHERE host.${q("id")} = incident.${q("sourceHostId")})
        OR (incident.${q("targetHostId")} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${q("hosts")} host WHERE host.${q("id")} = incident.${q("targetHostId")})))`);
  const at = epochSeconds(now);
  for (const row of rows)
    await executeRaw(
      `UPDATE ${q("topology_segment_incidents")} SET ${q("closedAt")} = ?, ${q("closeReason")} = 'target-deleted', ${q("updatedAt")} = ? WHERE ${q("id")} = ? AND ${q("recoveredAt")} IS NULL AND ${q("closedAt")} IS NULL`,
      [at, at, row.id],
    );
  // Older code may leave latest snapshots behind after deleting their rules.
  const orphanRules = await queryRaw<{ ruleId: number }>(
    `SELECT DISTINCT edge.${q("ruleId")} FROM ${q("topology_segment_latest")} edge LEFT JOIN ${q("forward_rules")} rule ON rule.${q("id")} = edge.${q("ruleId")} WHERE rule.${q("id")} IS NULL OR rule.${q("pendingDelete")} = ${boolLiteral(true)}`,
  );
  await closeRetiredRuleIncidents(
    orphanRules.map((row) => Number(row.ruleId)),
    now,
  );
}
