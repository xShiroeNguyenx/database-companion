import { describe, expect, it } from "vitest";
import type { ColumnInfo, Engine, EntityMeta } from "../types/db";
import { editableTarget, parseSingleTable, resolveTable, type EditableTarget } from "./editableResult";
import { buildRowChanges, toggleDeletes } from "./rowChanges";

const col = (name: string, is_pk = false): ColumnInfo => ({ name, data_type: "int", nullable: !is_pk, default: null, is_pk });
const meta: EntityMeta = {
  columns: [col("id", true), col("name"), col("owner")],
  indexes: [],
  foreign_keys: [{ name: "f", columns: ["owner"], ref_table: "people", ref_columns: ["id"] }],
};
const ns = { database: "shop", schema: "shop" };

/** The target, or the reason there is none. */
function target(sql: string, result: string[], engine: Engine = "mysql", m = meta): EditableTarget | string {
  const q = parseSingleTable(sql, engine);
  if ("reason" in q) return q.reason;
  const e = resolveTable(q, engine, ns);
  if ("reason" in e) return e.reason;
  const t = editableTarget(q, e, m, result.map((name) => ({ name, type_name: "INT" })), engine);
  return "reason" in t ? t.reason : t;
}
const all = ["id", "name", "owner"];
const ok = (sql: string, result = all, engine: Engine = "mysql", m = meta) => {
  const t = target(sql, result, engine, m);
  if (typeof t === "string") throw new Error(`${sql}: ${t}`);
  return t;
};

describe("editable results", () => {
  it("accepts a plain SELECT from one table", () => {
    for (const sql of [
      "SELECT * FROM t",
      "select t.* from shop.t where id in (select a from b join c group by a) order by name limit 5;  -- done",
      "SELECT x.id, x.name, owner FROM `shop`.`t` AS x FOR UPDATE",
      "SELECT 1; UPDATE u SET a = 1; SELECT * FROM t",
      "SELECT SQL_NO_CACHE * FROM t USE INDEX (i)",
    ]) {
      expect(ok(sql).entity).toEqual({ namespace: { database: "shop" }, name: "t" });
    }
  });

  it("refuses anything that merges or mixes rows", () => {
    for (const sql of [
      "SELECT DISTINCT id, name, owner FROM t",
      "SELECT * FROM t, u",
      "SELECT * FROM t JOIN u USING (id)",
      "SELECT * FROM t x NATURAL JOIN u",
      "SELECT id, name, owner FROM t GROUP BY id",
      "SELECT * FROM t UNION SELECT * FROM u",
      "(SELECT * FROM t) UNION (SELECT * FROM u)",
      "SELECT * FROM (SELECT * FROM t) x",
      "WITH t AS (SELECT 1) SELECT * FROM t",
      "SELECT * FROM t /*! JOIN u */",
      "SELECT 1, 2, 3",
      "UPDATE t SET id = 1",
      "",
    ]) {
      expect(typeof target(sql, all), sql).toBe("string");
    }
    expect(typeof target("SELECT * FROM generate_series(1, 3)", all, "postgres")).toBe("string");
    expect(typeof target("SELECT * FROM ONLY t", all, "postgres")).toBe("string");
  });

  it("needs to know which database a bare name is in", () => {
    expect(target("USE other; SELECT * FROM t", all)).toMatch(/on its own/);
    expect(target("CREATE TEMPORARY TABLE t (id INT); SELECT * FROM t", all)).toMatch(/on its own/);
    expect(target("SET @a = 1; SELECT * FROM t WHERE id > @a", all)).toMatch(/on its own/);
    expect(ok("SELECT * FROM other.t").entity.namespace).toEqual({ database: "other" });
    const q = parseSingleTable("SELECT * FROM t", "postgres");
    if ("reason" in q) throw new Error();
    expect(resolveTable(q, "postgres", null)).toHaveProperty("reason");
    expect(resolveTable(q, "sqlite", null)).toEqual({ namespace: { database: "main" }, name: "t" });
  });

  it("maps aliases and keeps computed columns read-only", () => {
    const t = ok("SELECT id AS k, name AS owner, owner AS name, id + 1, COUNT(*) OVER () n, name again FROM t", ["k", "owner", "name", "id + 1", "n", "again"]);
    expect(ok("INSERT INTO u VALUES (1); SELECT * FROM t;").statement).toBe("SELECT * FROM t");
    expect(t.keys).toEqual([{ result: "k", column: "id" }]);
    expect(t.columnOf("owner")).toBe("name");
    expect(t.columnOf("name")).toBe("owner");
    expect([...t.readOnly]).toEqual(["id + 1", "n", "again"]);
    expect(t.meta.columns.map((c) => c.name)).toEqual(["k", "owner", "name"]);
    expect(t.meta.foreign_keys[0].columns).toEqual(["name"]);
  });

  it("does not take a value for a column", () => {
    const m = { ...meta, columns: [...meta.columns, col("user")] };
    expect([...ok("SELECT id, user FROM t", ["id", "user"], "postgres", m).readOnly]).toEqual(["user"]);
    expect(ok('SELECT id, "user" FROM t', ["id", "user"], "postgres", m).readOnly.size).toBe(0);
    expect([...ok("SELECT id, 'name' FROM t", ["id", "name"]).readOnly]).toEqual(["name"]);
  });

  it("needs the whole key and distinct names", () => {
    expect(target("SELECT name FROM t", ["name"])).toMatch(/select the key too \(id\)/);
    expect(target("SELECT *, id FROM t", [...all, "id"])).toMatch(/same name/);
    expect(target("SELECT * FROM t", ["id", "name"])).toMatch(/do not match/);
    expect(target("SELECT * FROM t", all, "mysql", { ...meta, columns: all.map((n) => col(n)) })).toMatch(/no primary key/);
    expect(target("SELECT * FROM t", all, "mysql", { ...meta, columns: [] })).toMatch(/not found/);
  });

  it("uses SQLite's rowid when it is selected", () => {
    const m: EntityMeta = { ...meta, columns: [col("name")], foreign_keys: [], info: { row_key: "rowid" } };
    const t = ok("SELECT rowid, * FROM t", ["rowid", "name"], "sqlite", m);
    expect(t.keys).toEqual([{ result: "rowid", column: "rowid" }]);
    expect(t.columnOf("rowid")).toBeNull();
    expect(target("SELECT * FROM t", ["name"], "sqlite", m)).toMatch(/rowid/);
  });
});

describe("toggleDeletes", () => {
  it("removes several new rows at once and toggles loaded ones", () => {
    const n = (v: number) => ({ a: { t: "Int" as const, v } });
    const e = { updates: {}, deletes: [0, 1], inserts: [n(1), n(2), n(3)] };
    expect(toggleDeletes(e, 5, [1, 2, 5, 6])).toEqual({ updates: {}, deletes: [0, 2], inserts: [n(3)] });
  });
});

describe("buildRowChanges", () => {
  it("writes table columns, identified by the key as it was read", () => {
    const t = ok("SELECT id AS k, name AS n, 1 AS one FROM t", ["k", "n", "one"]);
    const int = (v: number) => ({ t: "Int" as const, v });
    const result = { columns: ["k", "n", "one"].map((name) => ({ name, type_name: "" })), rows: [[int(7), int(1), int(1)], [int(8), int(2), int(1)], [int(9), int(3), int(1)]] };
    const changes = buildRowChanges(
      result,
      {
        updates: { 0: { k: int(70), n: int(5) }, 1: { n: int(6) }, 2: { one: int(2) } },
        deletes: [1],
        inserts: [{ n: int(4), one: int(1) }, {}],
      },
      t,
    );
    expect(changes).toEqual([
      { op: "update", pk: { id: int(7) }, values: { id: int(70), name: int(5) } },
      { op: "delete", pk: { id: int(8) }, values: {} },
      { op: "insert", pk: {}, values: { name: int(4) } },
    ]);
  });
});
