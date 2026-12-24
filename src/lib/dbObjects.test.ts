import { describe, expect, it } from "vitest";
import {
  argLiteral,
  createDatabaseSql,
  objectTemplate,
  parseRoutineParams,
  routineCallSql,
  routineParamsSql,
  templateKinds,
} from "./dbObjects";
import { segments } from "./sqlStatements";

describe("routine parameters", () => {
  it("queries information_schema with escaped names", () => {
    const sql = routineParamsSql("mysql", { database: "sh'op" }, "p");
    expect(sql).toContain("r.routine_schema = 'sh''op' AND r.routine_name = 'p'");
    expect(routineParamsSql("postgres", {}, "f")).toContain("r.routine_schema = 'public'");
  });

  it("groups rows into signatures, including routines without parameters", () => {
    const sigs = parseRoutineParams([
      ["f_1", "IN", "a", "integer"],
      ["f_1", "OUT", "b", "text"],
      ["f_2", null, null, null],
    ]);
    expect(sigs).toEqual([
      {
        specificName: "f_1",
        params: [
          { mode: "IN", name: "a", type: "integer" },
          { mode: "OUT", name: "b", type: "text" },
        ],
      },
      { specificName: "f_2", params: [] },
    ]);
  });
});

describe("routine calls", () => {
  const params = [
    { mode: "IN" as const, name: "id", type: "int" },
    { mode: "INOUT" as const, name: "note", type: "varchar" },
    { mode: "OUT" as const, name: "total", type: "decimal" },
  ];

  it("types arguments", () => {
    expect(argLiteral("mysql", " 42 ", "int")).toBe("42");
    expect(argLiteral("mysql", "42", "varchar")).toBe("'42'");
    expect(argLiteral("postgres", "null", "text")).toBe("NULL");
    expect(argLiteral("postgres", "true", "boolean")).toBe("TRUE");
    expect(argLiteral("mysql", "it's", "text")).toBe("'it''s'");
  });

  it("calls MySQL procedures through session variables for OUT parameters", () => {
    expect(routineCallSql("mysql", { database: "shop" }, "p", "procedure", params, { id: "7", note: "hi" })).toBe(
      "SET @note = 'hi';\nCALL `shop`.`p`(7, @note, @total);\nSELECT @note, @total;",
    );
    expect(routineCallSql("mysql", { database: "shop" }, "f", "function", [params[0]], { id: "1" })).toBe(
      "SELECT `shop`.`f`(1) AS `f`;",
    );
  });

  it("calls PostgreSQL functions and procedures", () => {
    expect(routineCallSql("postgres", { schema: "app" }, "f", "function", params, { id: "1", note: "x" })).toBe(
      `SELECT * FROM "app"."f"(1, 'x');`,
    );
    expect(routineCallSql("postgres", { schema: "app" }, "p", "procedure", params, { id: "1", note: "x" })).toBe(
      `CALL "app"."p"(1, 'x', NULL);`,
    );
  });
});

describe("templates", () => {
  it("offers what each engine supports", () => {
    expect(templateKinds("mysql")).toContain("event");
    expect(templateKinds("postgres")).not.toContain("event");
    expect(templateKinds("sqlite")).toEqual(["view", "trigger"]);
    expect(templateKinds("redis")).toEqual([]);
  });

  it("wraps MySQL bodies in DELIMITER so they run as one statement", () => {
    const sql = objectTemplate("mysql", "procedure", { database: "shop" });
    expect(sql).toContain("CREATE PROCEDURE `shop`.`new_procedure`");
    const stmts = segments(sql, "mysql")
      .map((s) => sql.slice(s.start, s.end).trim())
      .filter(Boolean);
    expect(stmts).toHaveLength(1);
  });

  it("keeps PostgreSQL bodies inside dollar quotes", () => {
    const sql = objectTemplate("postgres", "trigger", { schema: "app" });
    const stmts = segments(sql, "postgres")
      .map((s) => sql.slice(s.start, s.end).trim())
      .filter(Boolean);
    expect(stmts).toHaveLength(2);
    expect(stmts[1]).toContain(`EXECUTE FUNCTION "app"."set_updated_at"()`);
  });
});

describe("createDatabaseSql", () => {
  it("builds per-engine statements", () => {
    expect(createDatabaseSql("mysql", "shop", { charset: "utf8mb4", collation: "utf8mb4_unicode_ci" })).toEqual({
      sql: "CREATE DATABASE `shop` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci",
    });
    expect(createDatabaseSql("postgres", "My DB", { charset: "UTF8", template: "template0" })).toEqual({
      sql: `CREATE DATABASE "My DB" TEMPLATE "template0" ENCODING 'UTF8'`,
    });
  });

  it("rejects bad input instead of splicing it in", () => {
    expect(createDatabaseSql("mysql", "  ", {})).toEqual({ error: "Enter a database name." });
    expect("error" in createDatabaseSql("mysql", "x", { charset: "utf8; DROP" })).toBe(true);
    expect("error" in createDatabaseSql("sqlite", "x", {})).toBe(true);
  });
});
