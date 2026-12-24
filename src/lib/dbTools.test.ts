import { describe, expect, it } from "vitest";
import type { ColumnInfo } from "../types/db";
import {
  bulkTableStatements,
  columnMatch,
  formatBytes,
  objectSizesSql,
  parseObjectSizes,
  searchCondition,
  searchableColumns,
  sizeTotals,
  maintenanceOps,
  maintenanceOutcome,
  statementTemplate,
} from "./dbTools";

const col = (name: string, data_type: string): ColumnInfo => ({
  name,
  data_type,
  nullable: true,
  default: null,
  is_pk: false,
});

const contains = { match: "contains" as const, caseSensitive: false, allTypes: false };

describe("find text", () => {
  const cols = [col("id", "int(11)"), col("name", "varchar(50)"), col("photo", "blob"), col("note", "")];

  it("searches text columns only unless asked, and never binary ones", () => {
    expect(searchableColumns(cols, { allTypes: false }).map((c) => c.name)).toEqual(["name", "note"]);
    expect(searchableColumns(cols, { allTypes: true }).map((c) => c.name)).toEqual(["id", "name", "note"]);
  });

  it("builds one OR condition with LIKE wildcards escaped", () => {
    expect(searchCondition("mysql", cols, "50%", contains)).toBe(
      "`name` LIKE '%50\\\\%%' OR `note` LIKE '%50\\\\%%'",
    );
    expect(searchCondition("mysql", [col("id", "int")], "x", contains)).toBeNull();
    expect(searchCondition("mysql", cols, "", contains)).toBeNull();
  });

  it("matches case-sensitively per engine", () => {
    const cs = { ...contains, caseSensitive: true };
    expect(columnMatch("mysql", col("n", "text"), "Ab", cs)).toBe("CAST(`n` AS BINARY) LIKE '%Ab%'");
    expect(columnMatch("postgres", col("n", "text"), "Ab", cs)).toBe(`"n" LIKE '%Ab%'`);
    expect(columnMatch("postgres", col("n", "text"), "Ab", contains)).toBe(`"n" ILIKE '%Ab%'`);
    expect(columnMatch("sqlite", col("n", "TEXT"), "Ab", cs)).toBe(`instr("n", 'Ab') > 0`);
    expect(columnMatch("sqlite", col("n", "TEXT"), "Ab", { ...cs, match: "starts" })).toBe(
      `substr("n", 1, 2) = 'Ab'`,
    );
  });

  it("casts non-text PostgreSQL columns and handles exact matches", () => {
    const exact = { ...contains, match: "exact" as const, allTypes: true };
    expect(columnMatch("postgres", col("d", "date"), "2026", exact)).toBe(
      `lower(CAST("d" AS TEXT)) = lower('2026')`,
    );
    expect(columnMatch("postgres", col("j", "jsonb"), "x", contains)).toBe(`CAST("j" AS TEXT) ILIKE '%x%'`);
    expect(columnMatch("sqlite", col("n", "TEXT"), "a", exact)).toBe(`"n" = 'a' COLLATE NOCASE`);
    expect(columnMatch("sqlite", col("n", "TEXT"), "a_", contains)).toBe(`"n" LIKE '%a\\_%' ESCAPE '\\'`);
  });
});

describe("object sizes", () => {
  it("queries the right catalog per engine", () => {
    expect(objectSizesSql("mysql", { database: "shop" })).toContain("WHERE TABLE_SCHEMA = 'shop'");
    expect(objectSizesSql("postgres", { schema: "app" })).toContain("n.nspname = 'app'");
    expect(objectSizesSql("sqlite", { database: "main" })).toContain("dbstat('main')");
    expect(objectSizesSql("sqlite", { database: "main" }, false)).not.toContain("dbstat");
  });

  it("parses rows and sums totals", () => {
    const sizes = parseObjectSizes([
      ["orders", "BASE TABLE", "InnoDB", "120", "16384", "8192", "0", "121", "utf8mb4_general_ci", null, ""],
      ["v_orders", "VIEW", null, null, null, null, null, null, null, null, null],
      ["mv", "materialized view", null, "-", "100", null, null, null, null, null, "note"],
    ]);
    expect(sizes.map((s) => s.type)).toEqual(["table", "view", "materialized view"]);
    expect(sizes[0]).toMatchObject({ rows: 120, dataBytes: 16384, indexBytes: 8192, autoIncrement: 121, comment: null });
    expect(sizes[2].rows).toBeNull();
    expect(sizeTotals(sizes)).toEqual({ rows: 120, dataBytes: 16484, indexBytes: 8192, freeBytes: 0, totalBytes: 24676 });
  });

  it("formats byte counts", () => {
    expect(formatBytes(null)).toBe("");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(300 * 1024 * 1024)).toBe("300 MiB");
  });
});

describe("bulk table edits", () => {
  const ns = { database: "shop" };

  it("moves tables to another database or schema", () => {
    expect(bulkTableStatements("mysql", ns, ["a", "b"], { kind: "move", target: "archive" })).toEqual({
      statements: ["RENAME TABLE `shop`.`a` TO `archive`.`a`", "RENAME TABLE `shop`.`b` TO `archive`.`b`"],
    });
    expect(bulkTableStatements("postgres", { schema: "public" }, ["t"], { kind: "move", target: "old" })).toEqual({
      statements: [`ALTER TABLE "public"."t" SET SCHEMA "old"`],
    });
    expect(bulkTableStatements("mysql", ns, ["a"], { kind: "move", target: "shop" })).toHaveProperty("error");
  });

  it("validates values that are spliced in unquoted", () => {
    expect(bulkTableStatements("mysql", ns, ["a"], { kind: "autoinc", value: "1000" })).toEqual({
      statements: ["ALTER TABLE `shop`.`a` AUTO_INCREMENT = 1000"],
    });
    expect(bulkTableStatements("mysql", ns, ["a"], { kind: "autoinc", value: "0" })).toHaveProperty("error");
    expect(bulkTableStatements("mysql", ns, ["a"], { kind: "engine", engine: "InnoDB; DROP" })).toHaveProperty("error");
    expect(
      bulkTableStatements("mysql", ns, ["a"], { kind: "charset", charset: "utf8mb4", collation: "utf8mb4_bin", convert: true }),
    ).toEqual({ statements: ["ALTER TABLE `shop`.`a` CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin"] });
    expect(
      bulkTableStatements("mysql", ns, ["a"], { kind: "charset", charset: "latin1", collation: "", convert: false }),
    ).toEqual({ statements: ["ALTER TABLE `shop`.`a` DEFAULT CHARACTER SET latin1"] });
  });

  it("refuses what the engine cannot do", () => {
    expect(bulkTableStatements("postgres", { schema: "s" }, ["a"], { kind: "engine", engine: "InnoDB" })).toHaveProperty("error");
    expect(bulkTableStatements("mysql", ns, [], { kind: "engine", engine: "InnoDB" })).toHaveProperty("error");
  });
});

describe("maintenance", () => {
  it("takes a reported error for one, although the statement succeeded", () => {
    expect(maintenanceOutcome([["d.t", "check", "status", "OK"]])).toEqual({ ok: true, text: "OK" });
    expect(maintenanceOutcome([["d.t", "check", "Error", "Table 'd.t' doesn't exist"]]).ok).toBe(false);
    expect(maintenanceOutcome([])).toEqual({ ok: true, text: "OK" });
  });

  it("addresses the attached database", () => {
    expect(maintenanceOps("sqlite", { database: "aux1" }, "t").map((o) => o.sql)).toEqual([
      'ANALYZE "aux1"."t"',
      'REINDEX "aux1"."t"',
      'VACUUM "aux1"',
    ]);
  });
});

describe("statementTemplate", () => {
  const col = (name: string, data_type: string, over = {}) => ({
    name, data_type, nullable: false, default: null, is_pk: false, extra: null, ...over,
  });
  const cols = [
    col("id", "int", { is_pk: true, extra: "auto_increment" }),
    col("name", "varchar(20)"),
    col("note", "text", { nullable: true }),
    col("twice", "int", { extra: "STORED GENERATED" }),
  ];
  const ns = { database: "shop" };

  it("leaves out what the database fills in", () => {
    expect(statementTemplate("mysql", ns, "t", cols, "INSERT")).toBe(
      "INSERT INTO `shop`.`t`\n  (`name`, `note`)\nVALUES\n  ('', NULL);",
    );
    expect(statementTemplate("mysql", ns, "t", cols, "UPDATE")).toBe(
      "UPDATE `shop`.`t`\nSET\n  `name` = '',\n  `note` = NULL\nWHERE `id` = 0;",
    );
  });

  it("cannot be run by accident on a table without a key", () => {
    const noKey = cols.slice(1);
    expect(statementTemplate("mysql", ns, "t", noKey, "DELETE")).toBe("DELETE FROM `shop`.`t`\nWHERE /* condition */;");
  });

  it("asks for keys the database does not number", () => {
    expect(statementTemplate("postgres", {}, "t", [col("code", "text", { is_pk: true })], "INSERT")).toContain('("code")');
    expect(statementTemplate("sqlite", {}, "t", [col("id", "INTEGER", { is_pk: true }), cols[1]], "INSERT")).not.toContain('"id"');
  });
});
