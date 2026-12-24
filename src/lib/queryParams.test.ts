import { describe, expect, it } from "vitest";
import { fillParams, findParams, paramLiteral } from "./queryParams";

describe("findParams", () => {
  it("finds each name once, in order", () => {
    expect(findParams("SELECT :b FROM t WHERE a=:a AND (b > :b) LIMIT :n", "mysql")).toEqual(["b", "a", "n"]);
  });
  it("ignores casts, assignments, slices, strings and comments", () => {
    expect(findParams("SELECT a::text, '10:30:aa', \"x:y\", arr[1:n], arr[i:n] -- :no\n/* :no /* :no */ :no */", "postgres")).toEqual([]);
    expect(findParams("SELECT $$ :no $$, $f$ :no $f$, E'\\' :no'", "postgres")).toEqual([]);
    expect(findParams("SET @x := 5; SELECT 'it\\'s :no', \":no\", `a:b` # :no", "mysql")).toEqual([]);
    expect(findParams("SELECT [a :no], x FROM t WHERE y = :yes", "sqlite")).toEqual(["yes"]);
  });
});

describe("paramLiteral", () => {
  const lit = (mode: "auto" | "text" | "number" | "null" | "raw", text: string) => paramLiteral("mysql", { mode, text });
  it("guesses numbers but keeps codes as text", () => {
    expect(lit("auto", "42")).toEqual({ sql: "42" });
    expect(lit("auto", "-1.5")).toEqual({ sql: "(-1.5)" });
    expect(lit("auto", "007")).toEqual({ sql: "'007'" });
    expect(lit("auto", "")).toEqual({ sql: "''" });
    expect(lit("auto", "O'Neil\\")).toEqual({ sql: "'O''Neil\\\\'" });
  });
  it("follows the chosen kind", () => {
    expect(lit("text", "42")).toEqual({ sql: "'42'" });
    expect(lit("null", "x")).toEqual({ sql: "NULL" });
    expect(lit("raw", " NOW() ")).toEqual({ sql: "NOW()" });
    expect(lit("number", "1; DROP TABLE t")).toHaveProperty("error");
    expect(lit("raw", " ")).toHaveProperty("error");
  });
});

describe("fillParams", () => {
  it("replaces parameters only, and never inside a filled value", () => {
    expect(fillParams("SELECT ':a', :a, :ab, :a::int", "postgres", { a: "':ab'", ab: "2" })).toBe(
      "SELECT ':a', ':ab', 2, ':ab'::int",
    );
  });
  it("leaves unknown names alone", () => {
    expect(fillParams("SELECT :a, :toString", "sqlite", { a: "1" })).toBe("SELECT 1, :toString");
  });
});
