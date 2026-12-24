import { describe, expect, it } from "vitest";
import type { ColumnInfo, DbValue, EntityMeta } from "../types/db";
import {
  applyDateTimeEdit,
  duplicateRowValues,
  editorKind,
  fkLookupSql,
  joinSet,
  nowParts,
  pickLabelColumn,
  splitDateTime,
  splitSet,
  insertText,
} from "./cellEditing";
import { orderByClause, sortIndicator, toggleSort } from "./gridSort";

const col = (name: string, data_type: string, extra: Partial<ColumnInfo> = {}): ColumnInfo => ({
  name,
  data_type,
  nullable: true,
  default: null,
  is_pk: false,
  ...extra,
});

describe("editorKind", () => {
  it("picks typed editors from column metadata", () => {
    expect(editorKind(col("s", "enum('a','b')", { enum_values: ["a", "b"] }), "mysql")).toBe("enum");
    expect(editorKind(col("s", "set('a','b')", { enum_values: ["a", "b"] }), "mysql")).toBe("set");
    expect(editorKind(col("m", "mood", { enum_values: ["sad", "ok"] }), "postgres")).toBe("enum");
    expect(editorKind(col("d", "date"), "mysql")).toBe("date");
    expect(editorKind(col("d", "timestamp without time zone"), "postgres")).toBe("datetime");
    expect(editorKind(col("d", "DATETIME"), "sqlite")).toBe("datetime");
    expect(editorKind(col("t", "time(3)"), "mysql")).toBe("time");
    expect(editorKind(col("v", "varchar(10)"), "mysql")).toBeNull();
    expect(editorKind(col("d", "date"), "mongodb")).toBeNull();
  });
});

describe("SET values", () => {
  it("round-trips in declaration order", () => {
    expect(splitSet("")).toEqual([]);
    expect(splitSet("b,a")).toEqual(["b", "a"]);
    expect(joinSet(["c", "a"], ["a", "b", "c"])).toBe("a,c");
  });
});

describe("date/time editing", () => {
  it("splits engine output", () => {
    expect(splitDateTime("2024-01-02 03:04:05")).toEqual({
      date: "2024-01-02",
      time: "03:04:05",
      fraction: "",
      sep: " ",
      suffix: "",
    });
    expect(splitDateTime("2024-01-02T03:04:05.250+00:00")).toMatchObject({
      sep: "T",
      fraction: ".250",
      suffix: "+00:00",
    });
    expect(splitDateTime("13:45")).toMatchObject({ date: "", time: "13:45:00" });
    expect(splitDateTime("not a date")).toBeNull();
  });

  it("keeps separator and zone, drops the fraction once the time changes", () => {
    const orig = "2024-01-02T03:04:05.250+07:00";
    expect(applyDateTimeEdit(orig, "datetime", { date: "2025-12-31" })).toBe(
      "2025-12-31T03:04:05.250+07:00",
    );
    expect(applyDateTimeEdit(orig, "datetime", { time: "10:00" })).toBe("2024-01-02T10:00:00+07:00");
    expect(applyDateTimeEdit(null, "datetime", { date: "2024-05-06", time: "07:08:09" })).toBe(
      "2024-05-06 07:08:09",
    );
    expect(applyDateTimeEdit("2024-01-02", "date", { date: "2024-02-03" })).toBe("2024-02-03");
    expect(applyDateTimeEdit("12:00:00", "time", { time: "13:30:15" })).toBe("13:30:15");
  });

  it("computes 'now' in the value's own zone", () => {
    const now = Date.UTC(2024, 0, 1, 23, 30, 0);
    expect(nowParts("+00:00", now, 420)).toEqual({ date: "2024-01-01", time: "23:30:00" });
    expect(nowParts("+07:00", now, 0)).toEqual({ date: "2024-01-02", time: "06:30:00" });
    // No zone: the machine's local offset decides.
    expect(nowParts("", now, -60)).toEqual({ date: "2024-01-01", time: "22:30:00" });
  });
});

describe("foreign-key lookup", () => {
  const meta: EntityMeta = {
    columns: [col("id", "int", { is_pk: true }), col("code", "varchar(5)"), col("name", "varchar(50)")],
    indexes: [],
    foreign_keys: [],
  };

  it("prefers a descriptive label column", () => {
    expect(pickLabelColumn(meta, "id")).toBe("name");
    expect(pickLabelColumn({ ...meta, columns: [col("id", "int")] }, "id")).toBeNull();
  });

  it("builds a bounded, escaped search query", () => {
    expect(fkLookupSql("mysql", "`shop`.`customers`", "id", "name", "", 200)).toBe(
      "SELECT `id`, `name` FROM `shop`.`customers` ORDER BY `id` LIMIT 200",
    );
    expect(fkLookupSql("postgres", '"customers"', "id", "name", "o'b%", 50)).toBe(
      `SELECT "id", "name" FROM "customers" WHERE CAST("id" AS TEXT) LIKE '%o''b\\%%' OR CAST("name" AS TEXT) LIKE '%o''b\\%%' ORDER BY "id" LIMIT 50`,
    );
    expect(fkLookupSql("sqlite", '"c"', "id", null, "7", 10)).toBe(
      `SELECT "id" FROM "c" WHERE CAST("id" AS TEXT) LIKE '%7%' ESCAPE '\\' ORDER BY "id" LIMIT 10`,
    );
  });
});

describe("duplicateRowValues", () => {
  const columns = [
    col("id", "int", { is_pk: true, extra: "auto_increment" }),
    col("serial", "integer", { default: "nextval('t_serial_seq'::regclass)" }),
    col("name", "varchar(10)"),
    col("total", "int", { extra: "STORED GENERATED" }),
  ];
  const row: Record<string, DbValue> = {
    rowid: { t: "Int", v: 3 },
    id: { t: "Int", v: 1 },
    serial: { t: "Int", v: 9 },
    name: { t: "Text", v: "a" },
    total: { t: "Int", v: 5 },
  };

  it("keeps keys when asked, never generated columns or rowid", () => {
    expect(Object.keys(duplicateRowValues(row, columns, true))).toEqual(["id", "serial", "name"]);
  });

  it("leaves key and auto-numbered columns to the database", () => {
    expect(Object.keys(duplicateRowValues(row, columns, false))).toEqual(["name"]);
  });

  it("copies MySQL expression-default columns (DEFAULT_GENERATED is writable)", () => {
    const cols = [col("created", "timestamp", { extra: "DEFAULT_GENERATED on update CURRENT_TIMESTAMP" })];
    const r: Record<string, DbValue> = { created: { t: "Text", v: "2026-01-01 00:00:00" } };
    expect(Object.keys(duplicateRowValues(r, cols, false))).toEqual(["created"]);
  });
});

describe("multi-column sort", () => {
  it("cycles a single key on plain clicks", () => {
    let s = toggleSort([], "a", false);
    expect(s).toEqual([{ column: "a", dir: "asc" }]);
    s = toggleSort(s, "a", false);
    expect(s).toEqual([{ column: "a", dir: "desc" }]);
    expect(toggleSort(s, "a", false)).toEqual([]);
    expect(toggleSort(s, "b", false)).toEqual([{ column: "b", dir: "asc" }]);
  });

  it("adds, flips and removes keys on additive clicks", () => {
    let s = toggleSort([{ column: "a", dir: "asc" }], "b", true);
    expect(s).toEqual([
      { column: "a", dir: "asc" },
      { column: "b", dir: "asc" },
    ]);
    s = toggleSort(s, "b", true);
    expect(s[1]).toEqual({ column: "b", dir: "desc" });
    expect(toggleSort(s, "b", true)).toEqual([{ column: "a", dir: "asc" }]);
    // A plain click on a multi-key sort resets to that column alone.
    expect(toggleSort(s, "a", false)).toEqual([{ column: "a", dir: "asc" }]);
  });

  it("renders ORDER BY and header markers", () => {
    const s = [
      { column: "a", dir: "asc" as const },
      { column: "b", dir: "desc" as const },
    ];
    expect(orderByClause("mysql", s)).toBe("`a` ASC, `b` DESC");
    expect(sortIndicator(s, "b")).toBe("  ▼2");
    expect(sortIndicator([s[0]], "a")).toBe("  ▲");
    expect(sortIndicator(s, "c")).toBe("");
  });
});

describe("insertText", () => {
  it("writes local time", () => {
    const at = Date.UTC(2026, 0, 31, 20, 5, 9);
    expect(insertText("datetime", at, 420, "")).toBe("2026-02-01 03:05:09");
    expect(insertText("date", at, 0, "")).toBe("2026-01-31");
    expect(insertText("time", at, -60, "")).toBe("19:05:09");
    expect(insertText("unix", at, 420, "")).toBe(String(at / 1000));
    expect(insertText("uuid", at, 0, "u")).toBe("u");
  });
});
