import { describe, expect, it } from "vitest";
import { appendCapped, describeInput, filterLog, logToScript, type SqlLogEntry } from "./sqlLog";

const entry = (over: Partial<SqlLogEntry>): SqlLogEntry => ({
  id: 1,
  at: Date.UTC(2026, 0, 2, 3, 4, 5),
  profileId: "p1",
  sql: "SELECT 1",
  durationMs: 7,
  ok: true,
  ...over,
});

describe("describeInput", () => {
  it("renders every input kind readably", () => {
    expect(describeInput({ kind: "Sql", text: "SELECT 1" })).toBe("SELECT 1");
    expect(
      describeInput({
        kind: "MongoFind",
        collection: "users",
        filter: '{"a":1}',
        projection: null,
        sort: '{"b":-1}',
        limit: 50,
        skip: 0,
      }),
    ).toBe('db.users.find({"a":1}).sort({"b":-1}).limit(50)');
    expect(describeInput({ kind: "MongoAggregate", collection: "c", pipeline: "[]" })).toBe(
      "db.c.aggregate([])",
    );
    expect(describeInput({ kind: "RedisCmd", parts: ["SET", "k", "two words", ""] })).toBe(
      'SET k "two words" ""',
    );
  });
});

describe("appendCapped", () => {
  it("keeps at most `cap` items, dropping the oldest", () => {
    expect(appendCapped([1, 2, 3], 4, 3)).toEqual([2, 3, 4]);
    expect(appendCapped([1], 2, 3)).toEqual([1, 2]);
  });
});

describe("filterLog", () => {
  const log = [
    entry({ id: 1, sql: "SELECT * FROM users" }),
    entry({ id: 2, sql: "UPDATE t SET a = 1", ok: false, error: "Deadlock found" }),
  ];

  it("matches statement or error text and the errors-only switch", () => {
    expect(filterLog(log, "users", false).map((e) => e.id)).toEqual([1]);
    expect(filterLog(log, "deadlock", false).map((e) => e.id)).toEqual([2]);
    expect(filterLog(log, "", true).map((e) => e.id)).toEqual([2]);
  });
});

describe("logToScript", () => {
  it("terminates statements and records each outcome as a comment", () => {
    const script = logToScript(
      [
        entry({ sql: "SELECT 1", rows: 1 }),
        entry({ sql: "-- dump shop to x.sql" }),
        entry({ sql: "DELETE FROM t;", ok: false, error: "line1\nline2" }),
      ],
      () => "Local",
    );
    expect(script).toContain("2026-01-02T03:04:05.000Z · Local · 7 ms\nSELECT 1;\n-- ok, 1 row(s)");
    expect(script).toContain("-- dump shop to x.sql\n-- ok");
    expect(script).toContain("DELETE FROM t;\n-- ERROR: line1 line2");
  });
});
