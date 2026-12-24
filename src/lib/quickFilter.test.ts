import { describe, expect, it } from "vitest";
import type { DbValue, FkInfo } from "../types/db";
import {
  appendCondition,
  escapeLike,
  fkFollowWhere,
  fkTargetNamespace,
  parseValueList,
  quickFilterClause,
} from "./quickFilter";
import { qualifiedName, sqlLiteral, stringLiteral, textToValue } from "./sqlLiteral";

const text = (v: string): DbValue => ({ t: "Text", v });

describe("sqlLiteral", () => {
  it("doubles quotes everywhere and backslashes only on MySQL", () => {
    expect(stringLiteral("postgres", "it's a\\b")).toBe("'it''s a\\b'");
    expect(stringLiteral("mysql", "it's a\\b")).toBe("'it''s a\\\\b'");
  });

  it("renders each value type", () => {
    expect(sqlLiteral("mysql", { t: "Int", v: 42 })).toBe("42");
    expect(sqlLiteral("sqlite", { t: "Bool", v: true })).toBe("1");
    expect(sqlLiteral("postgres", { t: "Bool", v: false })).toBe("FALSE");
    expect(sqlLiteral("mysql", { t: "Decimal", v: "10.50" })).toBe("10.50");
    expect(sqlLiteral("mysql", { t: "DateTime", v: "2024-01-02 03:04:05" })).toBe("'2024-01-02 03:04:05'");
    expect(sqlLiteral("mysql", { t: "Float", v: Number.NaN })).toBeNull();
  });

  it("renders complete bytes as hex and refuses clipped ones", () => {
    const full: DbValue = { t: "Bytes", v: { base64: "3q0=", len: 2 } };
    expect(sqlLiteral("mysql", full)).toBe("X'dead'");
    expect(sqlLiteral("postgres", full)).toBe("'\\xdead'::bytea");
    expect(sqlLiteral("mysql", { t: "Bytes", v: { base64: "3q0=", len: 9 } })).toBeNull();
  });

  it("refuses previews and JSON", () => {
    expect(sqlLiteral("mysql", { t: "TextPreview", v: ["abc", 9000] })).toBeNull();
    expect(sqlLiteral("mysql", { t: "Json", v: { a: 1 } })).toBeNull();
  });

  it("qualifies table names per engine", () => {
    expect(qualifiedName("mysql", { database: "shop" }, "users")).toBe("`shop`.`users`");
    expect(qualifiedName("postgres", { database: "x", schema: "public" }, "users")).toBe(
      '"public"."users"',
    );
    expect(qualifiedName("sqlite", {}, "users")).toBe('"users"');
  });

  it("types prompted text by column", () => {
    expect(textToValue(" 12 ", "int(11)")).toEqual({ t: "Decimal", v: "12" });
    expect(textToValue("12", "varchar(10)")).toEqual({ t: "Text", v: "12" });
    expect(textToValue("abc", "int")).toEqual({ t: "Text", v: "abc" });
  });
});

describe("quickFilterClause", () => {
  it("builds comparisons with quoted identifiers", () => {
    expect(quickFilterClause("mysql", "name", "varchar(20)", "eq", text("Ann"))).toBe("`name` = 'Ann'");
    expect(quickFilterClause("postgres", "age", "integer", "gt", { t: "Int", v: 3 })).toBe('"age" > 3');
    expect(quickFilterClause("sqlite", "a", "TEXT", "ne", text("x"))).toBe(`"a" <> 'x'`);
  });

  it("maps = / ≠ NULL onto IS [NOT] NULL", () => {
    expect(quickFilterClause("mysql", "x", "int", "eq", { t: "Null" })).toBe("`x` IS NULL");
    expect(quickFilterClause("mysql", "x", "int", "ne", { t: "Null" })).toBe("`x` IS NOT NULL");
    expect(quickFilterClause("mysql", "x", "int", "gt", { t: "Null" })).toBeNull();
    expect(quickFilterClause("mysql", "x", "int", "null", { t: "Null" })).toBe("`x` IS NULL");
  });

  it("escapes LIKE wildcards in the value", () => {
    expect(escapeLike("50%_a\\b")).toBe("50\\%\\_a\\\\b");
    // MySQL: the backslash escapes are themselves doubled inside the literal.
    expect(quickFilterClause("mysql", "c", "text", "contains", text("50%"))).toBe(
      "`c` LIKE '%50\\\\%%'",
    );
    expect(quickFilterClause("postgres", "c", "text", "starts", text("a_b"))).toBe(
      `"c" LIKE 'a\\_b%'`,
    );
    // SQLite has no default LIKE escape character.
    expect(quickFilterClause("sqlite", "c", "TEXT", "ends", text("x"))).toBe(
      `"c" LIKE '%x' ESCAPE '\\'`,
    );
  });

  it("casts non-text columns for LIKE on PostgreSQL only", () => {
    expect(quickFilterClause("postgres", "n", "integer", "contains", { t: "Int", v: 5 })).toBe(
      `CAST("n" AS TEXT) LIKE '%5%'`,
    );
    expect(quickFilterClause("mysql", "n", "int", "contains", { t: "Int", v: 5 })).toBe("`n` LIKE '%5%'");
  });

  it("builds IN lists and rejects inexpressible values", () => {
    expect(
      quickFilterClause("mysql", "id", "int", "in", [
        { t: "Decimal", v: "1" },
        { t: "Decimal", v: "2" },
      ]),
    ).toBe("`id` IN (1, 2)");
    expect(quickFilterClause("mysql", "id", "int", "in", [])).toBeNull();
    expect(quickFilterClause("mysql", "j", "json", "eq", { t: "Json", v: {} })).toBeNull();
    expect(quickFilterClause("mysql", "t", "text", "eq", { t: "TextPreview", v: ["a", 5000] })).toBeNull();
  });

  it("parses pasted lists", () => {
    expect(parseValueList("a\r\nb\tc, a\n\n")).toEqual(["a", "b", "c"]);
  });

  it("ANDs onto an existing WHERE", () => {
    expect(appendCondition("", "`a` = 1")).toBe("`a` = 1");
    expect(appendCondition(" x = 1 OR y = 2 ", "`a` = 1")).toBe("(x = 1 OR y = 2) AND `a` = 1");
  });
});

describe("foreign-key navigation", () => {
  const fk: FkInfo = {
    name: "fk_order_customer",
    columns: ["customer_id", "region"],
    ref_table: "customers",
    ref_columns: ["id", "region"],
  };

  it("selects the referenced row from the referencing values", () => {
    expect(
      fkFollowWhere("mysql", fk, { customer_id: { t: "Int", v: 7 }, region: text("EU") }),
    ).toBe("`id` = 7 AND `region` = 'EU'");
  });

  it("has no parent when a key part is NULL", () => {
    expect(fkFollowWhere("mysql", fk, { customer_id: { t: "Null" }, region: text("EU") })).toBeNull();
    expect(fkFollowWhere("mysql", fk, { customer_id: { t: "Int", v: 1 } })).toBeNull();
  });

  it("resolves the referenced namespace", () => {
    expect(fkTargetNamespace("mysql", { ...fk, ref_schema: "crm" }, { database: "shop" })).toEqual({
      database: "crm",
    });
    expect(fkTargetNamespace("postgres", fk, { database: "d", schema: "s" })).toEqual({
      database: "d",
      schema: "s",
    });
  });
});
