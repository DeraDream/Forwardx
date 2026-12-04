import type Database from "better-sqlite3";
import { CONFIG_PORT_COLUMNS } from "./portValidation";

// Normalize malformed legacy values only after pausing affected resources and
// dependent rules. Never silently start forwarding to a guessed integer port.
// Originals remain available for manual review; restored backups are rescanned.
export function repairSqliteFractionalPorts(sqlite: Database.Database) {
  const repaired: Array<{ table: string; column: string; id: number; before: number; after: number; quarantined: boolean }> = [];
  sqlite.transaction(() => {
    const schema = new Map<string, Set<string>>();
    const columnsFor = (table: string) => {
      if (!schema.has(table)) schema.set(table, new Set((sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(column => column.name)));
      return schema.get(table)!;
    };
    const paused = new Set<string>();
    const pause = (table: string, id: number) => {
      const identity = `${table}:${id}`;
      if (paused.has(identity)) return;
      paused.add(identity);
      const columns = columnsFor(table);
      const flags = ["isEnabled", "isRunning"].filter(column => columns.has(column));
      if (flags.length) sqlite.prepare(`UPDATE "${table}" SET ${flags.map(column => `"${column}" = 0`).join(", ")} WHERE id = ?`).run(id);
      const related = (child: string, field: string) => {
        if (!columnsFor(child).has(field)) return;
        for (const row of sqlite.prepare(`SELECT id FROM "${child}" WHERE "${field}" = ?`).all(id) as Array<{ id: number }>) pause(child, row.id);
      };
      if (table === "forward_rules") {
        related("forward_rules", "targetRuleId");
        related("forward_rules", "forwardGroupRuleId");
      } else if (table === "tunnels") related("forward_rules", "tunnelId");
      else if (table === "forward_groups") {
        related("forward_rules", "forwardGroupId");
        related("tunnels", "entryGroupId"); related("tunnels", "exitGroupId");
      } else if (table === "landing_services") {
        related("forward_rules", "targetLandingServiceId"); related("full_chains", "landingServiceId");
      } else if (table === "full_chains" && columnsFor("full_chain_nodes").has("generatedRuleId")) {
        for (const row of sqlite.prepare('SELECT generatedRuleId FROM full_chain_nodes WHERE chainId = ?').all(id) as Array<{ generatedRuleId: number }>) if (row.generatedRuleId) pause("forward_rules", row.generatedRuleId);
      } else if (table === "tunnel_hops" || table === "tunnel_exit_nodes" || table === "forward_rule_tunnel_exits") {
        const row = sqlite.prepare(`SELECT * FROM "${table}" WHERE id = ?`).get(id) as Record<string, number>;
        if (row.tunnelId) pause("tunnels", row.tunnelId);
        if (row.ruleId) pause("forward_rules", row.ruleId);
      } else if (table === "hosts") {
        related("forward_rules", "hostId"); related("tunnels", "entryHostId"); related("tunnels", "exitHostId");
        related("tunnel_hops", "hostId"); related("tunnel_exit_nodes", "hostId");
      }
    };
    for (const [table, columns] of Object.entries(CONFIG_PORT_COLUMNS)) {
      const existing = new Set((sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(column => column.name));
      for (const column of columns) {
        if (!existing.has(column)) continue;
        const rows = sqlite.prepare(
          `SELECT "id", "${column}" AS "port" FROM "${table}" WHERE typeof("${column}") = 'real' AND "${column}" != CAST("${column}" AS INTEGER)`,
        ).all() as Array<{ id: number; port: number }>;
        for (const row of rows) {
          pause(table, row.id);
          let after = Math.max(0, Math.min(65535, Math.trunc(row.port)));
          // Landing ports have a (hostId, port) unique constraint even when
          // disabled. Pick an unused placeholder instead of failing startup or
          // changing another service. The affected service stays paused.
          if (table === "landing_services" && column === "port") {
            const service = sqlite.prepare('SELECT hostId FROM landing_services WHERE id = ?').get(row.id) as { hostId: number };
            const used = new Set((sqlite.prepare('SELECT port FROM landing_services WHERE hostId = ? AND id <> ?').all(service.hostId, row.id) as Array<{ port: number }>).map(item => item.port));
            if (after < 1 || used.has(after)) {
              after = 1;
              while (used.has(after) && after < 65535) after++;
              if (used.has(after)) throw new Error("No unused placeholder port for quarantined landing service");
            }
          }
          const repair = { table, column, id: row.id, before: row.port, after, quarantined: true };
          sqlite.prepare(
            'INSERT INTO system_settings (key, value, updatedAt) VALUES (?, ?, unixepoch()) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt',
          ).run(`portRepair:v1:${table}:${row.id}:${column}`, JSON.stringify(repair));
          sqlite.prepare(`UPDATE "${table}" SET "${column}" = ? WHERE "id" = ?`).run(repair.after, row.id);
          repaired.push(repair);
        }
      }
    }
  })();
  if (repaired.length) console.warn(
    `[Database] Repaired ${repaired.length} fractional port value(s) with affected resources/dependent rules PAUSED; review before manually enabling. Originals retained in system_settings (portRepair:v1:*).`,
  );
  return repaired;
}
