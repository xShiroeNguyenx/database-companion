import { describe, expect, it } from "vitest";
import { droppableNamespace, dropNamespaceSql, dropObjectSql, dropTargetsSql, tablesSql } from "./dropObjects";

const my = { database: "sh`op" };
const pg = { schema: "public" };

describe("drop statements", () => {
  it("names the object with its database", () => {
    expect(dropObjectSql("mysql", my, "event", "e", null, true)).toEqual(["DROP EVENT `sh``op`.`e`"]);
    expect(dropObjectSql("sqlite", { database: "main" }, "trigger", "t", null, false)).toEqual(['DROP TRIGGER "t"']);
    expect(dropObjectSql("mysql", my, "table; x", "t", null, false)).toEqual([]);
  });
  it("drops each chosen PostgreSQL overload", () => {
    expect(dropTargetsSql("mysql", my, "function", "f")).toBeNull();
    expect(dropTargetsSql("postgres", pg, "view", "v")).toBeNull();
    expect(dropTargetsSql("postgres", pg, "function", "o'f")).toContain("p.proname = 'o''f'");
    expect(dropObjectSql("postgres", pg, "function", "f", ["public.f(a integer)", "public.f()"], true)).toEqual([
      "DROP FUNCTION public.f(a integer) CASCADE",
      "DROP FUNCTION public.f() CASCADE",
    ]);
  });
  it("handles several tables at once", () => {
    const o = { ignoreKeys: true, cascade: true };
    expect(tablesSql("mysql", { database: "d" }, ["a", "b"], { op: "drop", ...o })).toEqual(["SET foreign_key_checks = 0", "DROP TABLE `d`.`a`, `d`.`b`"]);
    expect(tablesSql("mariadb", {}, ["a", "b"], { op: "empty", ignoreKeys: false, cascade: false })).toEqual(["TRUNCATE TABLE `a`", "TRUNCATE TABLE `b`"]);
    expect(tablesSql("postgres", pg, ["a", "b"], { op: "empty", ...o })).toEqual(['TRUNCATE TABLE "public"."a", "public"."b" CASCADE']);
    expect(tablesSql("sqlite", {}, ["a"], { op: "empty", ...o })).toEqual([
      "PRAGMA foreign_keys = off", "BEGIN", 'DELETE FROM "a"', "COMMIT", "PRAGMA foreign_keys = on",
    ]);
    expect(tablesSql("mysql", {}, [], { op: "drop", ...o })).toEqual([]);
  });
  it("never offers a system database", () => {
    expect(droppableNamespace("mysql", { database: "MySQL" })).toBeNull();
    expect(droppableNamespace("postgres", { schema: "pg_catalog" })).toBeNull();
    expect(droppableNamespace("sqlite", { database: "main" })).toBeNull();
    expect(droppableNamespace("mariadb", { database: "shop" })).toBe("shop");
    expect(dropNamespaceSql("mysql", "a`b", true)).toEqual(["DROP DATABASE `a``b`"]);
    expect(dropNamespaceSql("postgres", "s", true)).toEqual(['DROP SCHEMA "s" CASCADE']);
  });
});
