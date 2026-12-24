import { describe, expect, it } from "vitest";
import type { ColumnDef, TableDef } from "../types/db";
import {
  adaptForTarget, creationOrder, emptyColumn, emptyTable, formatIndexColumns, moveItem, parseIndexColumns,
  removeColumn, renameColumn, sameStructure, scriptStatements, syncSession, tableProblems, unquotedDefault,
} from "./tableDef";

const col = (name: string, patch: Partial<ColumnDef> = {}): ColumnDef => ({
  ...emptyColumn(), name, data_type: "int", ...patch,
});
const table = (patch: Partial<TableDef> = {}): TableDef => ({
  ...emptyTable(), name: "t", columns: [col("a"), col("b")], ...patch,
});

describe("editing", () => {
  const def = table({
    pk_columns: ["a"],
    indexes: [{ name: "i", columns: ["a", "b"], unique: false, prefix: { a: 4 } }],
    foreign_keys: [{ name: "f", columns: ["a"], ref_table: "p", ref_columns: ["id"] }],
  });

  it("carries a rename into keys and indexes", () => {
    const r = renameColumn(def, 0, "c");
    if (!("def" in r)) throw new Error("rename refused");
    expect(r.def.indexes[0]).toMatchObject({ columns: ["c", "b"], prefix: { c: 4 } });
    expect(r.def.foreign_keys[0].columns).toEqual(["c"]);
    expect(r.def.pk_columns).toEqual(["c"]);
  });

  it("refuses a name that is taken, so two columns never merge in an index", () => {
    expect(renameColumn(def, 0, "B")).toHaveProperty("error");
  });

  it("removes a column from indexes and drops foreign keys on it", () => {
    const d = removeColumn(def, 0);
    expect(d.indexes[0].columns).toEqual(["b"]);
    expect(d.foreign_keys).toEqual([]);
    expect(d.pk_columns).toEqual([]);
  });

  it("moves items", () => {
    expect(moveItem([1, 2, 3], 2, 0)).toEqual([3, 1, 2]);
    expect(moveItem([1, 2], 0, 5)).toEqual([1, 2]);
  });

  it("round-trips prefix lengths", () => {
    const p = parseIndexColumns("name(10), city ,");
    expect(p).toEqual({ columns: ["name", "city"], prefix: { name: 10 } });
    expect(formatIndexColumns({ name: "i", unique: false, ...p })).toBe("name(10), city");
  });

  it("spots a text default without quotes", () => {
    expect(unquotedDefault("varchar(9)", "it's new")).toBe("'it''s new'");
    for (const ok of ["'x'", "NULL", "now()", "CURRENT_TIMESTAMP", "0", "('a')", "'a'::text"]) {
      expect(unquotedDefault("varchar(9)", ok)).toBeNull();
    }
    expect(unquotedDefault("int", "abc")).toBeNull();
  });

  it("reports what is missing", () => {
    expect(tableProblems(def)).toEqual([]);
    expect(tableProblems(table({ name: "", indexes: [{ name: "i", columns: ["zz"], unique: false }] }))).toHaveLength(2);
  });
});

describe("structure sync", () => {
  it("sees attributes that used to be ignored", () => {
    const a = table();
    for (const patch of [{ comment: "x" }, { collation: "utf8mb4_bin" }, { generated: "1" }, { on_update: "now()" }]) {
      expect(sameStructure("mysql", a, table({ columns: [col("a", patch), col("b")] }))).toBe(false);
    }
    expect(sameStructure("mysql", a, table({ checks: [{ name: "c", expr: "a > 0" }] }))).toBe(false);
    expect(sameStructure("mysql", a, table({ options: { engine: "MyISAM" } }))).toBe(false);
  });

  it("treats column order as structure only where it can be changed", () => {
    const b = table({ columns: [col("b"), col("a")] });
    expect(sameStructure("mysql", table(), b)).toBe(false);
    expect(sameStructure("postgres", table(), b)).toBe(true);
  });

  it("knows RESTRICT and NO ACTION are the same in MySQL only", () => {
    const fk = (on_delete: string | null) =>
      table({ foreign_keys: [{ name: "f", columns: ["a"], ref_table: "p", ref_columns: ["id"], on_delete }] });
    expect(sameStructure("mysql", fk("RESTRICT"), fk(null))).toBe(true);
    expect(sameStructure("postgres", fk("RESTRICT"), fk(null))).toBe(false);
  });

  it("does not copy counters and sequences from the source", () => {
    const src = table({ columns: [col("a", { default: "nextval('s1.t_a_seq'::regclass)" })], options: { auto_increment: 90 } });
    const dst = table({ columns: [col("a", { default: "nextval('s2.t_a_seq'::regclass)" })], options: { auto_increment: 7 } });
    const adapted = adaptForTarget(src, dst);
    expect(adapted.options.auto_increment).toBe(7);
    expect(sameStructure("postgres", adapted, dst)).toBe(true);
    expect(adaptForTarget(src, null).columns[0]).toMatchObject({ default: null, auto_increment: true });
  });

  it("creates referenced tables first and survives cycles", () => {
    const t = (name: string, ...refs: string[]) =>
      table({ name, foreign_keys: refs.map((r) => ({ name: r, columns: ["a"], ref_table: r, ref_columns: ["id"] })) });
    expect(creationOrder([t("c", "b"), t("b", "a"), t("a")]).map((d) => d.name)).toEqual(["a", "b", "c"]);
    expect(creationOrder([t("x", "y"), t("y", "x")])).toHaveLength(2);
  });

  it("runs a sync script in UTC when a TIMESTAMP default is a literal", () => {
    const plan = (data_type: string, def: string) =>
      ({ kind: "Create" as const, namespace: {}, table: table({ columns: [col("a", { data_type, default: def })] }) });
    const literal = plan("timestamp(3)", "'2026-01-01 00:00:00.000'");
    expect(syncSession("mariadb", [literal])).toBe("SET time_zone = '+00:00';");
    expect(syncSession("postgres", [literal])).toBeNull();
    expect(syncSession("mysql", [plan("timestamp", "current_timestamp()"), plan("datetime", "'2026-01-01 00:00:00'")])).toBeNull();
    expect(syncSession("mysql", [{ kind: "Drop", namespace: {}, name: "t" }])).toBeNull();
  });

  it("splits a script without breaking on quoted semicolons", () => {
    const s = "-- DIFFERENT: t\nALTER TABLE t COMMENT='a;b -- c';\n\n-- MISSING: u\nCREATE TABLE u (a int);\n-- end";
    expect(scriptStatements(s, "mysql")).toEqual(["ALTER TABLE t COMMENT='a;b -- c'", "CREATE TABLE u (a int)"]);
  });
});
