// Engine-aware SQL text building for statements the grid *reads* with
// (filters, lookups). Row edits never use these: they go through the
// backend, which binds parameters.

import type { DbValue, Engine, NamespacePath } from "../types/db";

const isMysql = (e: Engine) => e === "mysql" || e === "mariadb";

export function quoteIdent(engine: Engine, ident: string): string {
  return isMysql(engine)
    ? `\`${ident.replace(/`/g, "``")}\``
    : `"${ident.replace(/"/g, '""')}"`;
}

/**
 * `db.table` (MySQL) / `schema.table` (PostgreSQL) / `table` (SQLite main)
 * / `"alias"."table"` (a database ATTACHed to a SQLite connection).
 */
export function qualifiedName(engine: Engine, ns: NamespacePath, name: string): string {
  const table = quoteIdent(engine, name);
  if (isMysql(engine) && ns.database) return `${quoteIdent(engine, ns.database)}.${table}`;
  if (engine === "postgres" && ns.schema) return `${quoteIdent(engine, ns.schema)}.${table}`;
  if (engine === "sqlite" && ns.database && ns.database.toLowerCase() !== "main") {
    return `${quoteIdent(engine, ns.database)}.${table}`;
  }
  return table;
}

/**
 * A quoted string literal. MySQL also treats backslash as an escape inside
 * strings (unless NO_BACKSLASH_ESCAPES is set), so it is doubled there.
 */
export function stringLiteral(engine: Engine, s: string): string {
  const body = isMysql(engine) ? s.replace(/\\/g, "\\\\") : s;
  return `'${body.replace(/'/g, "''")}'`;
}

/** Decode base64 to bytes without relying on `atob` (also runs under Node). */
export function base64Bytes(b64: string): Uint8Array {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const clean = b64.replace(/[^A-Za-z0-9+/]/g, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buf = 0;
  let bits = 0;
  let o = 0;
  for (const ch of clean) {
    buf = (buf << 6) | alphabet.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (buf >> bits) & 0xff;
    }
  }
  return out.subarray(0, o);
}

/** Is a binary cell only a clipped preview of a longer value? */
export function isClippedBytes(v: DbValue): boolean {
  return v.t === "Bytes" && base64Bytes(v.v.base64).length < v.v.len;
}

/** Is this cell only a preview (text or binary) of a larger value? */
export function isPreviewValue(v: DbValue): boolean {
  return v.t === "TextPreview" || isClippedBytes(v);
}

const NUMERIC_TEXT = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

/**
 * A literal for a cell value, or `null` when the value cannot be compared
 * faithfully as text (clipped previews, JSON documents, non-finite floats).
 */
export function sqlLiteral(engine: Engine, v: DbValue): string | null {
  switch (v.t) {
    case "Null":
      return "NULL";
    case "Bool":
      if (engine === "sqlite") return v.v ? "1" : "0";
      return v.v ? "TRUE" : "FALSE";
    case "Int":
    case "UInt":
      return String(v.v);
    case "Float":
      return Number.isFinite(v.v) ? String(v.v) : null;
    case "Decimal":
      return NUMERIC_TEXT.test(v.v) ? v.v : stringLiteral(engine, v.v);
    case "Text":
    case "DateTime":
    case "ObjectId":
      return stringLiteral(engine, v.v);
    case "Bytes": {
      if (isClippedBytes(v)) return null;
      const hex = Array.from(base64Bytes(v.v.base64), (b) => b.toString(16).padStart(2, "0")).join("");
      return engine === "postgres" ? `'\\x${hex}'::bytea` : `X'${hex}'`;
    }
    case "TextPreview":
    case "Json":
      return null;
  }
}

export const isNumericType = (t: string) =>
  /int|float|double|real|decimal|numeric|serial|money/i.test(t) && !/interval|point/i.test(t);

/** Text typed by the user (prompt, clipboard) as a value of a column. */
export function textToValue(text: string, columnType: string | undefined): DbValue {
  const s = text.trim();
  if (columnType && isNumericType(columnType) && NUMERIC_TEXT.test(s)) {
    // Decimal keeps the exact digits the user typed (no float rounding).
    return { t: "Decimal", v: s };
  }
  return { t: "Text", v: text };
}
