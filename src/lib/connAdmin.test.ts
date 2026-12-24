import { describe, expect, it } from "vitest";
import type { ConnectionProfile } from "../types/db";
import {
  allFolderPaths,
  attachAliasError,
  connectionInfoQueries,
  flushStatements,
  folderCount,
  folderSegments,
  folderTree,
  formatDuration,
  globToRegExp,
  hiddenMatcher,
  logStats,
  pingDue,
  pingIntervalMs,
  setVariableSql,
  variableFollowUp,
  variableValueLiteral,
} from "./connAdmin";
import { objectTemplate } from "./dbObjects";
import { qualifiedName } from "./sqlLiteral";
import type { SqlLogEntry } from "./sqlLog";

const prof = (name: string, folder: string) => ({ id: name, name, folder }) as ConnectionProfile;

describe("folders", () => {
  it("splits and trims folder paths", () => {
    expect(folderSegments(" Prod / EU/ ")).toEqual(["Prod", "EU"]);
    expect(folderSegments("")).toEqual([]);
    expect(folderSegments(undefined)).toEqual([]);
  });

  it("nests profiles, merges folder names case-insensitively, sorts folders", () => {
    const root = folderTree([
      prof("a", ""),
      prof("b", "prod/EU"),
      prof("c", "Prod"),
      prof("d", "Dev"),
      prof("e", "Prod/EU"),
    ]);
    expect(root.profiles.map((p) => p.name)).toEqual(["a"]);
    expect(root.folders.map((f) => f.name)).toEqual(["Dev", "prod"]);
    const prod = root.folders[1];
    expect(prod.profiles.map((p) => p.name)).toEqual(["c"]);
    expect(prod.folders[0].path).toBe("prod/EU");
    expect(prod.folders[0].profiles.map((p) => p.name)).toEqual(["b", "e"]);
    expect(folderCount(prod)).toBe(3);
    expect(folderCount(root)).toBe(5);
  });

  it("lists every folder path for suggestions", () => {
    expect(allFolderPaths([prof("a", "Prod/EU/db"), prof("b", "Dev")])).toEqual([
      "Dev",
      "Prod",
      "Prod/EU",
      "Prod/EU/db",
    ]);
  });
});

describe("hidden databases", () => {
  it("matches globs on the whole name, case-insensitively", () => {
    expect(globToRegExp("tmp_*").test("TMP_2024")).toBe(true);
    expect(globToRegExp("tmp_*").test("x_tmp_1")).toBe(false);
    expect(globToRegExp("db?").test("db1")).toBe(true);
    expect(globToRegExp("db?").test("db12")).toBe(false);
    // Regex characters are literal.
    expect(globToRegExp("a.b").test("axb")).toBe(false);
    expect(globToRegExp("a.b").test("a.b")).toBe(true);
  });

  it("accepts comma and newline separated lists", () => {
    const hidden = hiddenMatcher("information_schema, mysql\n performance_*\n\n");
    expect(hidden("mysql")).toBe(true);
    expect(hidden("performance_schema")).toBe(true);
    expect(hidden("shop")).toBe(false);
    expect(hiddenMatcher("")("anything")).toBe(false);
  });
});

describe("server variables", () => {
  it("keeps numbers and keywords bare and quotes the rest", () => {
    expect(variableValueLiteral("mysql", "1024")).toBe("1024");
    expect(variableValueLiteral("mysql", "on")).toBe("ON");
    expect(variableValueLiteral("mysql", "default")).toBe("DEFAULT");
    expect(variableValueLiteral("mysql", "it's C:\\x")).toBe("'it''s C:\\\\x'");
    expect(variableValueLiteral("postgres", "it's C:\\x")).toBe("'it''s C:\\x'");
  });

  it("builds MySQL and MariaDB statements", () => {
    expect(setVariableSql("mysql", "global", "max_connections", "500")).toBe(
      "SET GLOBAL max_connections = 500",
    );
    expect(setVariableSql("mysql", "persist", "sql_mode", "STRICT_ALL_TABLES")).toBe(
      "SET PERSIST sql_mode = 'STRICT_ALL_TABLES'",
    );
    expect(() => setVariableSql("mariadb", "persist", "x", "1")).toThrow();
  });

  it("builds PostgreSQL statements, with RESET for DEFAULT", () => {
    expect(setVariableSql("postgres", "system", "work_mem", "64MB")).toBe(
      "ALTER SYSTEM SET work_mem = '64MB'",
    );
    expect(setVariableSql("postgres", "system", "work_mem", "default")).toBe(
      "ALTER SYSTEM RESET work_mem",
    );
    expect(setVariableSql("postgres", "database", "search_path", "app", 'my"db')).toBe(
      `ALTER DATABASE "my""db" SET search_path = 'app'`,
    );
    expect(setVariableSql("postgres", "role", "statement_timeout", "5000", "deploy")).toBe(
      `ALTER ROLE "deploy" SET statement_timeout = 5000`,
    );
    expect(() => setVariableSql("postgres", "role", "x", "1", " ")).toThrow(/role/);
    expect(variableFollowUp("postgres", "system")).toBe("SELECT pg_reload_conf()");
    expect(variableFollowUp("mysql", "global")).toBeNull();
  });

  it("refuses names that are not plain identifiers", () => {
    expect(() => setVariableSql("mysql", "global", "x = 1; DROP TABLE t; --", "1")).toThrow();
    expect(() => setVariableSql("mysql", "global", "", "1")).toThrow();
    expect(() => setVariableSql("sqlite", "global", "x", "1")).toThrow();
  });
});

describe("flush", () => {
  it("emits one statement per chosen option in a fixed order", () => {
    expect(flushStatements(["TABLES", "PRIVILEGES", "nonsense"])).toEqual([
      "FLUSH PRIVILEGES",
      "FLUSH TABLES",
    ]);
    expect(flushStatements([])).toEqual([]);
  });
});

describe("connection info", () => {
  it("has queries for the SQL engines only", () => {
    expect(connectionInfoQueries("mysql").length).toBeGreaterThan(0);
    expect(connectionInfoQueries("postgres").some((q) => q.format === "seconds")).toBe(true);
    expect(connectionInfoQueries("redis")).toEqual([]);
  });

  it("formats durations", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(59)).toBe("59s");
    expect(formatDuration(3600)).toBe("1h");
    expect(formatDuration(93784)).toBe("1d 2h 3m 4s");
    expect(formatDuration(Number.NaN)).toBe("?");
  });

  it("counts one profile's statements since a time", () => {
    const e = (profileId: string, at: number, ok: boolean, durationMs: number): SqlLogEntry => ({
      id: at,
      at,
      profileId,
      sql: "x",
      ok,
      durationMs,
    });
    const log = [e("a", 1, true, 5), e("a", 10, false, 30), e("b", 11, true, 99), e("a", 12, true, 7)];
    expect(logStats(log, "a")).toEqual({ statements: 3, errors: 1, totalMs: 42, slowestMs: 30 });
    expect(logStats(log, "a", 10)).toEqual({ statements: 2, errors: 1, totalMs: 37, slowestMs: 30 });
  });
});

describe("ping", () => {
  it("defaults to 30 s, 0 turns it off", () => {
    expect(pingIntervalMs({ ping_secs: 10 })).toBe(10_000);
    expect(pingIntervalMs({ ping_secs: 0 })).toBe(0);
    expect(pingIntervalMs({} as { ping_secs: number })).toBe(30_000);
  });

  it("is due when never pinged or after the interval", () => {
    expect(pingDue(undefined, 1000, 5000)).toBe(true);
    expect(pingDue(1000, 5999, 5000)).toBe(false);
    expect(pingDue(1000, 6000, 5000)).toBe(true);
    expect(pingDue(undefined, 1000, 0)).toBe(false);
  });
});

describe("SQLite attached databases", () => {
  it("checks aliases like the backend does", () => {
    expect(attachAliasError("archive", [])).toBeNull();
    expect(attachAliasError("main", [])).toMatch(/reserved/);
    expect(attachAliasError("Temp", [])).toMatch(/reserved/);
    expect(attachAliasError("1x", [])).not.toBeNull();
    expect(attachAliasError("a-b", [])).not.toBeNull();
    expect(attachAliasError("a$", [])).not.toBeNull();
    expect(attachAliasError("Arch", ["arch"])).toMatch(/twice/);
  });

  it("qualifies names in an attached database only", () => {
    expect(qualifiedName("sqlite", { database: "main" }, "t")).toBe('"t"');
    expect(qualifiedName("sqlite", {}, "t")).toBe('"t"');
    expect(qualifiedName("sqlite", { database: "aux" }, "t")).toBe('"aux"."t"');
    expect(qualifiedName("sqlite", { database: 'a"b' }, "t")).toBe('"a""b"."t"');
  });

  it("keeps trigger bodies unqualified, as SQLite requires", () => {
    const sql = objectTemplate("sqlite", "trigger", { database: "aux" });
    expect(sql).toContain('CREATE TRIGGER "aux"."new_trigger"');
    expect(sql).toContain('AFTER UPDATE ON "some_table"');
    expect(sql).not.toContain('"aux"."some_table"');
  });
});
