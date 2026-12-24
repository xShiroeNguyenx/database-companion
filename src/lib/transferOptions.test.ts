import { describe, expect, it } from "vitest";
import {
  autoMapColumns,
  bulkMethodLabel,
  canCopyFormat,
  DEFAULT_DUMP,
  dumpFileName,
  dumpFlagsFor,
  exportOptions,
  formatExt,
  normalizeDump,
  sqlModesFor,
} from "./transferOptions";

describe("export options", () => {
  it("names extensions and clipboard support", () => {
    expect(formatExt("markdown")).toBe("md");
    expect(formatExt("jsonl")).toBe("jsonl");
    expect(canCopyFormat("xlsx")).toBe(false);
    expect(canCopyFormat("html")).toBe(true);
  });

  it("spells SQL modes per engine and gates key-based modes", () => {
    const my = sqlModesFor("mariadb", false);
    expect(my.find((m) => m.id === "insert_ignore")?.label).toBe("INSERT IGNORE");
    expect(my.find((m) => m.id === "replace")?.disabled).toBeUndefined();
    expect(my.find((m) => m.id === "update")?.disabled).toBe("needs a primary key");
    const pg = sqlModesFor("postgres", false);
    expect(pg.find((m) => m.id === "replace")?.disabled).toBe("needs a primary key");
    expect(sqlModesFor("postgres", true).every((m) => !m.disabled)).toBe(true);
    expect(sqlModesFor("sqlite", true).find((m) => m.id === "replace")?.label).toBe("INSERT OR REPLACE");
  });

  it("builds the request, sending keys only when the mode uses them", () => {
    const base = {
      format: "sql" as const,
      keyColumns: ["id"],
      rowsPerInsert: 0,
      delimiter: "tab",
      header: false,
    };
    const ins = exportOptions({ ...base, sqlMode: "insert" });
    expect(ins.key_columns).toEqual([]);
    expect(ins.rows_per_insert).toBe(1);
    expect(ins.delimiter).toBe("\t");
    expect(ins.no_header).toBe(true);
    expect(exportOptions({ ...base, sqlMode: "update" }).key_columns).toEqual(["id"]);
    // A non-SQL format never carries a SQL mode.
    expect(exportOptions({ ...base, format: "csv", sqlMode: "update" })).toMatchObject({
      sql_mode: "insert",
      key_columns: [],
    });
  });
});

describe("dump options", () => {
  it("offers only the flags an engine honours", () => {
    expect(dumpFlagsFor("mysql")).toContain("strip_definer");
    expect(dumpFlagsFor("postgres")).not.toContain("disable_fk_checks");
    expect(dumpFlagsFor("sqlite")).toEqual(["drop", "if_not_exists", "transaction", "disable_fk_checks"]);
  });

  it("clears flags the engine ignores", () => {
    const o = normalizeDump("postgres", {
      ...DEFAULT_DUMP,
      tables: null,
      strip_definer: true,
      disable_fk_checks: true,
      rows_per_insert: 99_999,
    });
    expect(o.strip_definer).toBe(false);
    expect(o.disable_fk_checks).toBe(false);
    expect(o.drop).toBe(true);
    expect(o.rows_per_insert).toBe(10_000);
  });

  it("makes a safe default file name", () => {
    expect(dumpFileName("my db/2024", true)).toBe("my_db_2024.sql.gz");
    expect(dumpFileName("", false)).toBe("dump.sql");
  });
});

describe("import", () => {
  it("maps headers exactly, then loosely, using each column once", () => {
    expect(autoMapColumns(["ID", "first name", "id", "x"], ["id", "first_name", "ID"])).toEqual([
      "ID",
      "first_name",
      "id",
      null,
    ]);
    expect(autoMapColumns(["Email-Address"], ["email_address"])).toEqual(["email_address"]);
  });

  it("names the fast path per engine", () => {
    expect(bulkMethodLabel("postgres")).toBe("COPY FROM STDIN");
    expect(bulkMethodLabel("mysql")).toBe("multi-row INSERT");
    expect(bulkMethodLabel("mongodb")).toBeNull();
  });
});
