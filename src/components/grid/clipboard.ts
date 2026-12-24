import type { DbValue } from "../../types/db";
import { displayValue } from "../../types/db";

export type CopyFormat = "csv" | "tsv" | "json" | "sql";

/** A DbValue as a plain JS value for JSON serialization. */
function jsonValue(v: DbValue): unknown {
  switch (v.t) {
    case "Null":
      return null;
    case "Bool":
    case "Int":
    case "UInt":
    case "Float":
      return v.v;
    case "Json":
      return v.v;
    default:
      return displayValue(v);
  }
}

/** A DbValue as a SQL literal (mirrors the backend `to_sql_literal`). */
function sqlLiteral(v: DbValue): string {
  switch (v.t) {
    case "Null":
      return "NULL";
    case "Bool":
      return v.v ? "TRUE" : "FALSE";
    case "Int":
    case "UInt":
    case "Float":
      return String(v.v);
    case "Decimal":
      return v.v;
    case "Bytes":
      return `/* ${v.v.len} bytes */`;
    case "Json":
      return `'${JSON.stringify(v.v).replace(/'/g, "''")}'`;
    default:
      return `'${displayValue(v).replace(/'/g, "''")}'`;
  }
}

/** Escape one CSV field per RFC 4180 (quote when it contains , " or newline). */
function csvField(s: string): string {
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Render a rectangular cell block (one row per array entry) in the chosen
 * clipboard format. `columns` names the selected columns in order.
 */
export function formatCells(
  format: CopyFormat,
  columns: string[],
  rows: DbValue[][],
  tableName: string,
): string {
  switch (format) {
    case "csv":
      return rows
        .map((r) => r.map((v) => csvField(v.t === "Null" ? "" : displayValue(v))).join(","))
        .join("\n");
    case "tsv":
      return rows
        .map((r) => r.map((v) => (v.t === "Null" ? "" : displayValue(v)).replace(/\t/g, " ")).join("\t"))
        .join("\n");
    case "json":
      return JSON.stringify(
        rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, jsonValue(r[i])]))),
        null,
        2,
      );
    case "sql": {
      const cols = columns.map((c) => `"${c.replace(/"/g, '""')}"`).join(", ");
      const values = rows.map((r) => `(${r.map(sqlLiteral).join(", ")})`).join(",\n  ");
      return `INSERT INTO "${tableName.replace(/"/g, '""')}" (${cols}) VALUES\n  ${values};`;
    }
  }
}
