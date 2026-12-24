import { describe, expect, it } from "vitest";
import type { ColumnInfo } from "../types/db";
import { generateRows, genValue, insertSql, planColumn, planProblems, seededRandom, type GenContext } from "./testData";

const col = (name: string, data_type: string, extra: Partial<ColumnInfo> = {}): ColumnInfo => ({
  name,
  data_type,
  nullable: false,
  default: null,
  is_pk: false,
  ...extra,
});

const ctx: GenContext = { nowMs: Date.UTC(2026, 0, 1), fkValues: {}, runToken: "r1" };

describe("planColumn", () => {
  it("leaves auto-numbered and generated columns to the database", () => {
    expect(planColumn("mysql", col("id", "int(11)", { is_pk: true, extra: "auto_increment" })).kind).toBe("skip");
    expect(planColumn("postgres", col("id", "integer", { default: "nextval('s'::regclass)" })).kind).toBe("skip");
    expect(planColumn("postgres", col("id", "integer"), { identity: true }).kind).toBe("skip");
    expect(planColumn("sqlite", col("id", "INTEGER", { is_pk: true }), { rowidAlias: true }).kind).toBe("skip");
    expect(planColumn("mysql", col("t", "int", { extra: "STORED GENERATED" })).kind).toBe("skip");
    // An expression default is still writable.
    expect(planColumn("mysql", col("c", "timestamp", { extra: "DEFAULT_GENERATED" })).kind).toBe("datetime");
  });

  it("maps types to generators", () => {
    const kind = (t: string, e: Partial<ColumnInfo> = {}, engine: "mysql" | "postgres" | "sqlite" = "mysql") =>
      planColumn(engine, col("c", t, e)).kind;
    expect(kind("tinyint(1)")).toBe("bool");
    expect(kind("boolean", {}, "postgres")).toBe("bool");
    expect(kind("int(10) unsigned")).toBe("int");
    expect(kind("interval", {}, "postgres")).toBe("skip");
    expect(kind("point")).toBe("skip");
    expect(kind("decimal(10,2)")).toBe("decimal");
    expect(kind("timestamp without time zone", {}, "postgres")).toBe("datetime");
    expect(kind("time without time zone", {}, "postgres")).toBe("time");
    expect(kind("date")).toBe("date");
    expect(kind("enum('a','b')", { enum_values: ["a", "b"] })).toBe("enum");
    expect(kind("set('a','b')", { enum_values: ["a", "b"] })).toBe("set");
    expect(kind("uuid", {}, "postgres")).toBe("uuid");
    expect(kind("jsonb", {}, "postgres")).toBe("json");
    expect(kind("bytea", {}, "postgres")).toBe("binary");
    expect(kind("", {}, "sqlite")).toBe("text");
    expect(planColumn("mysql", col("c", "varchar(12)")).maxLen).toBe(12);
    expect(planColumn("mysql", col("c", "tinyint(4)")).max).toBe(127);
  });
});

describe("generated values", () => {
  it("is reproducible for a seed and respects text length", () => {
    const plans = [planColumn("mysql", col("name", "varchar(8)")), planColumn("mysql", col("n", "int"))];
    const a = generateRows("mysql", plans, 5, 0, seededRandom(42), ctx);
    const b = generateRows("mysql", plans, 5, 0, seededRandom(42), ctx);
    expect(a).toEqual(b);
    for (const [name] of a) expect(name.length - 2).toBeLessThanOrEqual(8);
  });

  it("keeps decimals within their precision", () => {
    const plan = planColumn("mysql", col("p", "decimal(3,2)"));
    const rng = seededRandom(7);
    for (let i = 0; i < 200; i++) expect(Number(genValue("mysql", plan, i, rng, ctx))).toBeLessThan(10);
  });

  it("makes unique columns distinct and never NULL", () => {
    const text = { ...planColumn("mysql", col("code", "varchar(10)", { nullable: true })), unique: true };
    const num = { ...planColumn("mysql", col("no", "int", { nullable: true })), unique: true, start: 100 };
    const rows = generateRows("mysql", [text, num], 50, 1, seededRandom(1), ctx);
    expect(new Set(rows.map((r) => r[0])).size).toBe(50);
    expect(rows.map((r) => r[1]).slice(0, 3)).toEqual(["100", "101", "102"]);
    expect(rows.some((r) => r.includes("NULL"))).toBe(false);
  });

  it("uses one referenced row for all columns of a foreign key", () => {
    const plans = [
      planColumn("mysql", col("a", "int"), { fk: { key: "fk1", index: 0 } }),
      planColumn("mysql", col("b", "int"), { fk: { key: "fk1", index: 1 } }),
    ];
    const fkCtx = { ...ctx, fkValues: { fk1: [["1", "10"], ["2", "20"]] } };
    for (const [a, b] of generateRows("mysql", plans, 20, 0, seededRandom(3), fkCtx)) {
      expect(Number(b)).toBe(Number(a) * 10);
    }
    expect(planProblems(plans, {})).toHaveLength(2);
    expect(planProblems(plans, fkCtx.fkValues)).toHaveLength(0);
  });

  it("writes engine-specific literals", () => {
    const rng = seededRandom(5);
    expect(genValue("postgres", planColumn("postgres", col("b", "boolean")), 0, rng, ctx)).toMatch(/^(TRUE|FALSE)$/);
    expect(genValue("postgres", planColumn("postgres", col("b", "bytea")), 0, rng, ctx)).toMatch(/^'\\x[0-9a-f]{32}'::bytea$/);
    expect(genValue("mysql", planColumn("mysql", col("b", "blob")), 0, rng, ctx)).toMatch(/^X'[0-9a-f]{32}'$/);
    expect(genValue("postgres", planColumn("postgres", col("u", "uuid")), 0, rng, ctx)).toMatch(
      /^'[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'$/,
    );
  });
});

describe("insertSql", () => {
  it("builds a multi-row insert, or default-value inserts", () => {
    expect(insertSql("mysql", { database: "d" }, "t", ["a", "b"], [["1", "'x'"], ["2", "NULL"]])).toBe(
      "INSERT INTO `d`.`t` (`a`, `b`) VALUES\n(1, 'x'),\n(2, NULL)",
    );
    expect(insertSql("mysql", {}, "t", [], [[], []])).toBe("INSERT INTO `t` () VALUES (), ()");
    expect(insertSql("postgres", { schema: "s" }, "t", [], [[]])).toBe(`INSERT INTO "s"."t" DEFAULT VALUES;`);
  });
});
