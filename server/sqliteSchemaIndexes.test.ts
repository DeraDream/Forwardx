import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { ensureSqliteSchemaIndex } from "./sqliteSchemaIndexes";

const list = (db: Database.Database, table: string) =>
  db.prepare(`PRAGMA index_list("${table}")`).all() as {
    name: string;
    unique: number;
    origin: string;
    partial: number;
  }[];

test("SQLite schema startup avoids and migrates duplicate history indexes without losing records or uniqueness", async () => {
  const { ensureDatabaseSchema } = await import("./dbSchema");
  const db = new Database(":memory:");
  try {
    await ensureDatabaseSchema(db);
    const cases = [
      ["agent_link_latency_stats", "edgeKey"],
      ["service_health_stats", "serviceKey"],
      ["rule_endpoint_latency_stats", "endpointKey"],
    ] as const;
    const snapshots = new Map<string, unknown>();
    for (const [table, key] of cases) {
      const uniques = list(db, table).filter((row) => row.unique);
      assert.equal(
        uniques.length,
        1,
        table + " must have only its table constraint",
      );
      assert.equal(uniques[0].origin, "u");
      const required = (
        db.prepare(`PRAGMA table_info("${table}")`).all() as {
          name: string;
          type: string;
          notnull: number;
          dflt_value: unknown;
        }[]
      ).filter((c) => c.notnull && c.dflt_value === null && c.name !== "id");
      const values = required.map((c) => (/INT/i.test(c.type) ? 1 : "fixture"));
      const insert = db.prepare(
        `INSERT INTO "${table}" (${required.map((c) => '"' + c.name + '"').join(",")}) VALUES (${required.map(() => "?").join(",")})`,
      );
      insert.run(...values);
      assert.throws(() => insert.run(...values), /UNIQUE constraint failed/);
      snapshots.set(table, db.prepare(`SELECT * FROM "${table}"`).all());
      // Reproduce exactly the extra index installed by previous panel versions.
      const name = `uniq_${table}_${key}_probeRoundId`.slice(0, 60);
      db.exec(
        `CREATE UNIQUE INDEX "${name}" ON "${table}" ("${key}","probeRoundId")`,
      );
      assert.equal(list(db, table).filter((row) => row.unique).length, 2);
    }
    await ensureDatabaseSchema(db);
    for (const [table] of cases) {
      assert.equal(list(db, table).filter((row) => row.unique).length, 1);
      assert.deepEqual(
        db.prepare(`SELECT * FROM "${table}"`).all(),
        snapshots.get(table),
      );
    }
    // A second startup must not create the named copy again.
    await ensureDatabaseSchema(db);
    for (const [table, key] of cases) {
      assert.equal(list(db, table).filter((row) => row.unique).length, 1);
      assert.throws(
        () =>
          db.exec(
            `INSERT INTO "${table}" SELECT NULL, ${(
              db.prepare(`PRAGMA table_info("${table}")`).all() as {
                name: string;
              }[]
            )
              .slice(1)
              .map((c) => '"' + c.name + '"')
              .join(",")} FROM "${table}" LIMIT 1`,
          ),
        /UNIQUE constraint failed/,
      );
      assert.equal(
        list(db, table).some(
          (row) =>
            row.name === `uniq_${table}_${key}_probeRoundId`.slice(0, 60),
        ),
        false,
      );
    }
  } finally {
    db.close();
  }
});

test("only exact managed duplicates are removed; custom, partial, expression and differently ordered/collated indexes stay", () => {
  for (const definition of [
    "a COLLATE NOCASE, b",
    "a DESC, b",
    "lower(a), b",
    "b, a",
  ]) {
    const db = new Database(":memory:");
    try {
      db.exec(
        `CREATE TABLE t(a TEXT,b TEXT,UNIQUE(a,b)); CREATE UNIQUE INDEX uniq_t_a_b ON t(${definition});`,
      );
      ensureSqliteSchemaIndex(db, "t", ["a", "b"], true);
      assert.ok(
        list(db, "t").some((row) => row.name === "uniq_t_a_b"),
        definition,
      );
    } finally {
      db.close();
    }
  }
  const db = new Database(":memory:");
  try {
    db.exec(
      "CREATE TABLE t(a TEXT,b TEXT,UNIQUE(a,b));CREATE UNIQUE INDEX uniq_t_a_b ON t(a,b) WHERE b IS NOT NULL;CREATE UNIQUE INDEX custom_unique_copy ON t(a,b)",
    );
    ensureSqliteSchemaIndex(db, "t", ["a", "b"], true);
    assert.ok(
      list(db, "t").some(
        (row) => row.name === "uniq_t_a_b" && row.partial === 1,
      ),
    );
    assert.ok(list(db, "t").some((row) => row.name === "custom_unique_copy"));
  } finally {
    db.close();
  }
});

test("legacy tables without a table constraint keep their named unique index and ordinary indexes are unchanged", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE t(a TEXT,b TEXT)");
    ensureSqliteSchemaIndex(db, "t", ["a", "b"], true);
    ensureSqliteSchemaIndex(db, "t", ["a", "b"], true);
    ensureSqliteSchemaIndex(db, "t", ["b"], false);
    assert.deepEqual(
      list(db, "t")
        .map((r) => r.name)
        .sort(),
      ["idx_t_b", "uniq_t_a_b"],
    );
    db.exec("INSERT INTO t VALUES ('x','y')");
    assert.throws(
      () => db.exec("INSERT INTO t VALUES ('x','y')"),
      /UNIQUE constraint failed/,
    );
  } finally {
    db.close();
  }
});
