import { describe, expect, it } from "vitest";
import type { Risk } from "../types/db";
import { nameToType, questionFor, typedRight } from "./safety";

const noWhere: Risk = { kind: "no_where", statement: "DELETE FROM t" };
const drop: Risk = { kind: "destructive", statement: "DROP TABLE t" };

describe("questionFor", () => {
  const dev = { production: false, editor: true, confirmDialogs: true };
  it("asks nothing without a risk", () => {
    expect(questionFor([], { ...dev, production: true })).toBe("none");
  });
  it("warns about a missing WHERE everywhere, about DROP only on production", () => {
    expect(questionFor([noWhere], dev)).toBe("confirm");
    expect(questionFor([drop], dev)).toBe("none");
    expect(questionFor([drop], { ...dev, production: true })).toBe("type");
  });
  it("production asks even with confirmations off and for the app's own statements", () => {
    const quiet = { production: false, editor: false, confirmDialogs: false };
    expect(questionFor([noWhere], { ...dev, confirmDialogs: false })).toBe("none");
    expect(questionFor([noWhere], { ...dev, editor: false })).toBe("none");
    expect(questionFor([noWhere], { ...quiet, production: true })).toBe("type");
  });
});

describe("nameToType", () => {
  const p = { name: "Shop", database: "", engine: "mysql" as const };
  it("prefers the database in use", () => {
    expect(nameToType({ ...p, database: "shop" }, { database: "orders" })).toBe("orders");
    expect(nameToType({ ...p, database: "shop" }, null)).toBe("shop");
    expect(nameToType(p)).toBe("Shop");
    expect(nameToType({ ...p, engine: "redis" }, { database: "0" })).toBe("Shop");
  });
  it("is exact about case", () => {
    expect(typedRight(" orders ", "orders")).toBe(true);
    expect(typedRight("Orders", "orders")).toBe(false);
    expect(typedRight("", "orders")).toBe(false);
  });
});
