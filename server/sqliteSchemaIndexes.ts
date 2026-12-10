import type Database from "better-sqlite3";

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
type IndexRow = {
  name: string;
  unique: number;
  origin: string;
  partial: number;
};
type KeyRow = {
  cid: number;
  name: string | null;
  desc: number;
  coll: string;
  key: number;
};
function keys(sqlite: Database.Database, name: string) {
  return (
    sqlite.prepare(`PRAGMA index_xinfo(${quote(name)})`).all() as KeyRow[]
  ).filter((row) => row.key === 1);
}
function covers(rows: KeyRow[], columns: string[]) {
  return (
    rows.length === columns.length &&
    rows.every((row, i) => row.cid >= 0 && row.name === columns[i])
  );
}
function equivalent(left: KeyRow[], right: KeyRow[]) {
  return (
    left.length === right.length &&
    left.every(
      (row, i) =>
        row.cid >= 0 &&
        row.name === right[i].name &&
        row.cid === right[i].cid &&
        row.desc === right[i].desc &&
        row.coll === right[i].coll,
    )
  );
}

/** Only remove our own named index when an identical UNIQUE constraint
 * index is known to remain. Never drop an autoindex, custom index, expression
 * index, partial index, or an index with different collation/order. */
export function ensureSqliteSchemaIndex(
  sqlite: Database.Database,
  table: string,
  columns: string[],
  unique: boolean,
) {
  const name = `${unique ? "uniq" : "idx"}_${table}_${columns.join("_")}`.slice(
    0,
    60,
  );
  if (unique) {
    const indexes = sqlite
      .prepare(`PRAGMA index_list(${quote(table)})`)
      .all() as IndexRow[];
    const constraints = indexes
      .filter(
        (row) => row.unique === 1 && row.partial === 0 && row.origin === "u",
      )
      .map((row) => keys(sqlite, row.name))
      .filter((rows) => covers(rows, columns));
    const managed = indexes.find((row) => row.name === name);
    if (managed) {
      if (
        managed.unique === 1 &&
        managed.partial === 0 &&
        managed.origin === "c"
      ) {
        const managedKeys = keys(sqlite, name);
        if (
          covers(managedKeys, columns) &&
          constraints.some((rows) => equivalent(rows, managedKeys))
        ) {
          sqlite.exec(`DROP INDEX ${quote(name)}`);
        }
      }
      return;
    }
    // A table-level constraint is the canonical definition, including its
    // inherited column collations. Do not build another copy on each startup.
    if (constraints.length) return;
  }
  sqlite.exec(
    `CREATE ${unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${quote(name)} ON ${quote(table)} (${columns.map(quote).join(", ")})`,
  );
}
