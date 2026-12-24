// Quick filters (grid context menu) and foreign-key navigation: pure
// builders of WHERE conditions for the data tab.

import type { DbValue, Engine, FkInfo, NamespacePath } from "../types/db";
import { quoteIdent, sqlLiteral, stringLiteral } from "./sqlLiteral";

export type QuickFilterOp =
  | "eq"
  | "ne"
  | "gt"
  | "lt"
  | "contains"
  | "starts"
  | "ends"
  | "null"
  | "notnull"
  | "in";

export const QUICK_FILTER_LABELS: Record<QuickFilterOp, string> = {
  eq: "=",
  ne: "≠",
  gt: ">",
  lt: "<",
  contains: "contains",
  starts: "starts with",
  ends: "ends with",
  null: "IS NULL",
  notnull: "IS NOT NULL",
  in: "IN (list)",
};

const isTextType = (t: string | undefined) =>
  t === undefined || /char|text|clob|string|name|enum|set\(|uuid|citext/i.test(t);

/** Escape `\`, `%`, `_` so the value matches literally inside a LIKE pattern. */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function likeClause(engine: Engine, column: string, columnType: string | undefined, pattern: string) {
  let target = quoteIdent(engine, column);
  // PostgreSQL has no implicit cast for LIKE on numbers/dates; MySQL and
  // SQLite compare the text form already.
  if (engine === "postgres" && !isTextType(columnType)) target = `CAST(${target} AS TEXT)`;
  // MySQL and PostgreSQL use backslash as the default LIKE escape; SQLite has none.
  const escape = engine === "sqlite" ? " ESCAPE '\\'" : "";
  return `${target} LIKE ${stringLiteral(engine, pattern)}${escape}`;
}

/** Text of a value for LIKE patterns (`null` when it is not comparable). */
function likeText(v: DbValue): string | null {
  switch (v.t) {
    case "Text":
    case "DateTime":
    case "Decimal":
    case "ObjectId":
      return v.v;
    case "Int":
    case "UInt":
    case "Float":
      return String(v.v);
    case "Bool":
      return v.v ? "1" : "0";
    default:
      return null;
  }
}

/**
 * One WHERE condition for a quick filter, or `null` when the value cannot be
 * expressed (a clipped preview, a JSON document, an empty list).
 *
 * `operand` is the focused cell's value, or for `in` the list of values.
 */
export function quickFilterClause(
  engine: Engine,
  column: string,
  columnType: string | undefined,
  op: QuickFilterOp,
  operand: DbValue | DbValue[],
): string | null {
  const col = quoteIdent(engine, column);
  if (op === "null") return `${col} IS NULL`;
  if (op === "notnull") return `${col} IS NOT NULL`;

  if (op === "in") {
    const items = Array.isArray(operand) ? operand : [operand];
    const lits = items.map((v) => sqlLiteral(engine, v));
    if (lits.length === 0 || lits.some((l) => l === null || l === "NULL")) return null;
    return `${col} IN (${lits.join(", ")})`;
  }

  const v = Array.isArray(operand) ? operand[0] : operand;
  if (!v) return null;

  if (op === "contains" || op === "starts" || op === "ends") {
    const text = likeText(v);
    if (text === null) return null;
    const e = escapeLike(text);
    const pattern = op === "contains" ? `%${e}%` : op === "starts" ? `${e}%` : `%${e}`;
    return likeClause(engine, column, columnType, pattern);
  }

  // A comparison with NULL is never true: map = / ≠ onto IS [NOT] NULL.
  if (v.t === "Null") {
    if (op === "eq") return `${col} IS NULL`;
    if (op === "ne") return `${col} IS NOT NULL`;
    return null;
  }
  const lit = sqlLiteral(engine, v);
  if (lit === null) return null;
  const sym = { eq: "=", ne: "<>", gt: ">", lt: "<" }[op];
  return `${col} ${sym} ${lit}`;
}

/** Split pasted text (lines, tabs, commas) into distinct non-empty items. */
export function parseValueList(text: string): string[] {
  const seen = new Set<string>();
  for (const raw of text.split(/[\r\n\t,]+/)) {
    const s = raw.trim();
    if (s) seen.add(s);
  }
  return [...seen];
}

/** AND a new condition onto an existing WHERE text. */
export function appendCondition(where: string, clause: string): string {
  const w = where.trim();
  if (!w) return clause;
  return `(${w}) AND ${clause}`;
}

/** The foreign key whose (first) column is `column`, if any. */
export function fkForColumn(fks: FkInfo[], column: string): FkInfo | undefined {
  return fks.find((fk) => fk.columns.includes(column));
}

/** Where the referenced table lives, falling back to the table's own namespace. */
export function fkTargetNamespace(engine: Engine, fk: FkInfo, current: NamespacePath): NamespacePath {
  if (engine === "mysql" || engine === "mariadb") {
    return { ...current, database: fk.ref_schema ?? current.database };
  }
  if (engine === "postgres") return { ...current, schema: fk.ref_schema ?? current.schema };
  return current;
}

/**
 * WHERE condition selecting the row a foreign key points at, given the
 * referencing row's values. `null` when a key part is NULL (no parent) or
 * cannot be expressed as a literal.
 */
export function fkFollowWhere(
  engine: Engine,
  fk: FkInfo,
  row: Record<string, DbValue | undefined>,
): string | null {
  if (fk.columns.length === 0 || fk.columns.length !== fk.ref_columns.length) return null;
  const parts: string[] = [];
  for (let i = 0; i < fk.columns.length; i++) {
    const v = row[fk.columns[i]];
    if (!v || v.t === "Null") return null;
    const lit = sqlLiteral(engine, v);
    if (lit === null) return null;
    parts.push(`${quoteIdent(engine, fk.ref_columns[i])} = ${lit}`);
  }
  return parts.join(" AND ");
}
