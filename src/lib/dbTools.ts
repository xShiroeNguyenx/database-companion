// Database-wide tools: find text in every table, object sizes, bulk table
// edits. Pure SQL builders and parsers — the UI runs and previews them.

import type { ColumnInfo, Engine, NamespacePath } from "../types/db";
import { isGenerated, isKeyLike } from "./cellEditing";
import { escapeLike } from "./quickFilter";
import { isNumericType, qualifiedName, quoteIdent, stringLiteral } from "./sqlLiteral";

const isMysql = (e: Engine) => e === "mysql" || e === "mariadb";

// ---- Find text ------------------------------------------------------------------------

export type TextMatch = "contains" | "exact" | "starts";

export interface TextSearchOpts {
  match: TextMatch;
  caseSensitive: boolean;
  /** Also search numbers, dates and other non-text columns (as text). */
  allTypes: boolean;
}

const BINARY_TYPE = /blob|binary|bytea|geometry|point|polygon|linestring|raster/i;
const TEXT_TYPE = /char|text|clob|string|enum|set\(|uuid|json|xml|citext|^name$/i;

/** Whether a column holds text (an undeclared SQLite type counts as text). */
export function isTextColumn(type: string): boolean {
  return type.trim() === "" || TEXT_TYPE.test(type);
}

/** Columns worth searching: never binary, text-only unless `allTypes`. */
export function searchableColumns(columns: ColumnInfo[], opts: Pick<TextSearchOpts, "allTypes">): ColumnInfo[] {
  return columns.filter(
    (c) => !BINARY_TYPE.test(c.data_type) && (opts.allTypes || isTextColumn(c.data_type)),
  );
}

/** One column's match condition. */
export function columnMatch(engine: Engine, col: ColumnInfo, text: string, opts: TextSearchOpts): string {
  const c = quoteIdent(engine, col.name);
  const lit = (s: string) => stringLiteral(engine, s);
  const e = escapeLike(text);
  const pattern = opts.match === "starts" ? `${e}%` : `%${e}%`;

  if (isMysql(engine)) {
    // A binary operand makes MySQL compare bytes, i.e. case-sensitively.
    const target = opts.caseSensitive ? `CAST(${c} AS BINARY)` : c;
    return opts.match === "exact" ? `${target} = ${lit(text)}` : `${target} LIKE ${lit(pattern)}`;
  }
  if (engine === "postgres") {
    const target = isTextColumn(col.data_type) && !/json|xml|uuid/i.test(col.data_type) ? c : `CAST(${c} AS TEXT)`;
    if (opts.match === "exact") {
      return opts.caseSensitive ? `${target} = ${lit(text)}` : `lower(${target}) = lower(${lit(text)})`;
    }
    return `${target} ${opts.caseSensitive ? "LIKE" : "ILIKE"} ${lit(pattern)}`;
  }
  // SQLite: LIKE ignores ASCII case; instr/substr/= compare exactly.
  if (opts.caseSensitive) {
    if (opts.match === "exact") return `${c} = ${lit(text)}`;
    if (opts.match === "contains") return `instr(${c}, ${lit(text)}) > 0`;
    return `substr(${c}, 1, ${[...text].length}) = ${lit(text)}`;
  }
  if (opts.match === "exact") return `${c} = ${lit(text)} COLLATE NOCASE`;
  return `${c} LIKE ${lit(pattern)} ESCAPE '\\'`;
}

/** WHERE condition matching `text` in any of the columns, or null if there are none. */
export function searchCondition(
  engine: Engine,
  columns: ColumnInfo[],
  text: string,
  opts: TextSearchOpts,
): string | null {
  const cols = searchableColumns(columns, opts);
  if (cols.length === 0 || text === "") return null;
  return cols.map((c) => columnMatch(engine, c, text, opts)).join(" OR ");
}

export function countWhereSql(engine: Engine, ns: NamespacePath, table: string, where: string): string {
  return `SELECT COUNT(*) FROM ${qualifiedName(engine, ns, table)} WHERE ${where}`;
}

// ---- Object sizes ---------------------------------------------------------------------

export interface ObjectSize {
  name: string;
  /** table / view / materialized view */
  type: string;
  engine: string | null;
  /** Estimated rows (statistics), null when unknown. */
  rows: number | null;
  dataBytes: number | null;
  indexBytes: number | null;
  freeBytes: number | null;
  autoIncrement: number | null;
  collation: string | null;
  updated: string | null;
  comment: string | null;
}

/**
 * Size statistics for the tables and views of a namespace. The result's
 * columns are always, in order: name, type, engine, rows, data bytes, index
 * bytes, free bytes, auto-increment, collation, updated, comment.
 * `withDbstat: false` is the SQLite fallback for builds without `dbstat`.
 */
export function objectSizesSql(engine: Engine, ns: NamespacePath, withDbstat = true): string {
  if (isMysql(engine)) {
    return (
      "SELECT TABLE_NAME, TABLE_TYPE, ENGINE, TABLE_ROWS, DATA_LENGTH, INDEX_LENGTH, DATA_FREE, " +
      "AUTO_INCREMENT, TABLE_COLLATION, UPDATE_TIME, TABLE_COMMENT " +
      `FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${stringLiteral(engine, ns.database ?? "")} ` +
      "ORDER BY TABLE_NAME"
    );
  }
  if (engine === "postgres") {
    const sized = "c.relkind IN ('r', 'p', 'm')";
    return (
      "SELECT c.relname, " +
      "CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' ELSE 'table' END, " +
      "NULL::text, " +
      "CASE WHEN c.reltuples < 0 OR c.relkind = 'v' THEN NULL ELSE c.reltuples::bigint END, " +
      `CASE WHEN ${sized} THEN pg_table_size(c.oid) END, ` +
      `CASE WHEN ${sized} THEN pg_indexes_size(c.oid) END, ` +
      "NULL::bigint, NULL::bigint, NULL::text, NULL::text, obj_description(c.oid, 'pg_class') " +
      "FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace " +
      `WHERE n.nspname = ${stringLiteral(engine, ns.schema ?? "public")} AND c.relkind IN ('r', 'p', 'v', 'm') ` +
      "ORDER BY c.relname"
    );
  }
  // SQLite
  const db = ns.database || "main";
  const master = `${quoteIdent(engine, db)}.sqlite_master`;
  const tail = `FROM ${master} m WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY m.name`;
  if (!withDbstat) {
    return `SELECT m.name, m.type, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL ${tail}`;
  }
  return (
    `WITH s AS (SELECT name, SUM(pgsize) AS bytes FROM dbstat(${stringLiteral(engine, db)}) GROUP BY name) ` +
    "SELECT m.name, m.type, NULL, NULL, " +
    "(SELECT bytes FROM s WHERE s.name = m.name), " +
    `(SELECT SUM(s.bytes) FROM s JOIN ${master} i ON i.name = s.name WHERE i.type = 'index' AND i.tbl_name = m.name), ` +
    `NULL, NULL, NULL, NULL, NULL ${tail}`
  );
}

const num = (s: string | null | undefined): number | null => {
  if (s === null || s === undefined || s.trim() === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

/** Rows of `objectSizesSql` (as text cells) → sizes. */
export function parseObjectSizes(rows: (string | null)[][]): ObjectSize[] {
  return rows.map((r) => ({
    name: r[0] ?? "",
    type: /view/i.test(r[1] ?? "") ? ((r[1] ?? "").toLowerCase().includes("materialized") ? "materialized view" : "view") : "table",
    engine: r[2] || null,
    rows: num(r[3]),
    dataBytes: num(r[4]),
    indexBytes: num(r[5]),
    freeBytes: num(r[6]),
    autoIncrement: num(r[7]),
    collation: r[8] || null,
    updated: r[9] || null,
    comment: r[10] || null,
  }));
}

/** Data + index bytes, or null when neither is known. */
export function totalBytes(s: ObjectSize): number | null {
  if (s.dataBytes === null && s.indexBytes === null) return null;
  return (s.dataBytes ?? 0) + (s.indexBytes ?? 0);
}

export function sizeTotals(list: ObjectSize[]) {
  const sum = (f: (s: ObjectSize) => number | null) => list.reduce((a, s) => a + (f(s) ?? 0), 0);
  return {
    rows: sum((s) => s.rows),
    dataBytes: sum((s) => s.dataBytes),
    indexBytes: sum((s) => s.indexBytes),
    freeBytes: sum((s) => s.freeBytes),
    totalBytes: sum(totalBytes),
  };
}

/** 1536 → "1.5 KiB". */
export function formatBytes(n: number | null): string {
  if (n === null) return "";
  if (n < 1024) return `${n} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

// ---- Bulk table edits ------------------------------------------------------------------

export type BulkOp =
  | { kind: "move"; target: string }
  | { kind: "autoinc"; value: string }
  | { kind: "engine"; engine: string }
  | { kind: "charset"; charset: string; collation: string; convert: boolean };

/** Which bulk operations an engine supports. */
export function bulkOpsFor(engine: Engine): BulkOp["kind"][] {
  if (isMysql(engine)) return ["move", "autoinc", "engine", "charset"];
  if (engine === "postgres") return ["move"];
  return [];
}

const WORD = /^[A-Za-z0-9_]+$/;

/** Statements for one bulk operation over the selected tables, or an error. */
export function bulkTableStatements(
  engine: Engine,
  ns: NamespacePath,
  tables: string[],
  op: BulkOp,
): { statements: string[] } | { error: string } {
  if (tables.length === 0) return { error: "Select at least one table." };
  if (!bulkOpsFor(engine).includes(op.kind)) return { error: "Not supported on this engine." };
  const name = (t: string) => qualifiedName(engine, ns, t);

  switch (op.kind) {
    case "move": {
      const target = op.target.trim();
      if (!target) return { error: "Choose the target database." };
      const current = isMysql(engine) ? ns.database : ns.schema;
      if (target === current) return { error: "The tables are already there." };
      if (isMysql(engine)) {
        const to: NamespacePath = { database: target };
        return { statements: tables.map((t) => `RENAME TABLE ${name(t)} TO ${qualifiedName(engine, to, t)}`) };
      }
      return { statements: tables.map((t) => `ALTER TABLE ${name(t)} SET SCHEMA ${quoteIdent(engine, target)}`) };
    }
    case "autoinc": {
      const v = op.value.trim();
      if (!/^\d+$/.test(v) || /^0+$/.test(v)) return { error: "AUTO_INCREMENT must be a whole number ≥ 1." };
      return { statements: tables.map((t) => `ALTER TABLE ${name(t)} AUTO_INCREMENT = ${v}`) };
    }
    case "engine": {
      if (!WORD.test(op.engine)) return { error: "Choose a storage engine." };
      return { statements: tables.map((t) => `ALTER TABLE ${name(t)} ENGINE = ${op.engine}`) };
    }
    case "charset": {
      if (!WORD.test(op.charset)) return { error: "Choose a character set." };
      if (op.collation && !WORD.test(op.collation)) return { error: `Invalid collation: ${op.collation}` };
      const coll = op.collation ? ` COLLATE ${op.collation}` : "";
      const clause = op.convert ? "CONVERT TO CHARACTER SET" : "DEFAULT CHARACTER SET";
      return { statements: tables.map((t) => `ALTER TABLE ${name(t)} ${clause} ${op.charset}${coll}`) };
    }
  }
}

// ---- Maintenance ------------------------------------------------------------------------

export interface MaintenanceOp {
  label: string;
  sql: string;
  /** Works on the whole database, whichever table it was started from. */
  wholeDatabase?: boolean;
}

export function maintenanceOps(engine: Engine, ns: NamespacePath, table: string): MaintenanceOp[] {
  const t = qualifiedName(engine, ns, table);
  if (isMysql(engine)) {
    return ["ANALYZE", "OPTIMIZE", "CHECK", "REPAIR"].map((op) => ({ label: op, sql: `${op} TABLE ${t}` }));
  }
  if (engine === "postgres") {
    return [
      { label: "VACUUM", sql: `VACUUM ${t}` },
      { label: "VACUUM ANALYZE", sql: `VACUUM ANALYZE ${t}` },
      { label: "ANALYZE", sql: `ANALYZE ${t}` },
      { label: "REINDEX", sql: `REINDEX TABLE ${t}` },
    ];
  }
  if (engine === "sqlite") {
    return [
      { label: "ANALYZE", sql: `ANALYZE ${t}` },
      { label: "REINDEX", sql: `REINDEX ${t}` },
      {
        label: "VACUUM (database)",
        sql: `VACUUM${ns.database ? ` ${quoteIdent(engine, ns.database)}` : ""}`,
        wholeDatabase: true,
      },
    ];
  }
  return [];
}

/**
 * What a maintenance statement reported. MySQL answers with rows of
 * (table, op, message type, message) and calls it a success even when a row
 * says "Error", so the rows decide.
 */
export function maintenanceOutcome(rows: (string | null)[][]): { ok: boolean; text: string } {
  const lines = rows.filter((r) => r.length >= 4).map((r) => ({ type: (r[2] ?? "").toLowerCase(), text: r[3] ?? "" }));
  if (lines.length === 0) return { ok: true, text: "OK" };
  return {
    ok: !lines.some((l) => l.type === "error"),
    text: lines.map((l) => (l.type === "status" ? l.text : `${l.type}: ${l.text}`)).join(" · "),
  };
}

// ---- Statement templates -------------------------------------------------------------------

export type StatementKind = "SELECT" | "INSERT" | "UPDATE" | "DELETE";

/**
 * A statement for the table to fill in. Without a primary key the WHERE of
 * UPDATE and DELETE is left unfinished, so running it as it is fails instead
 * of changing every row.
 */
export function statementTemplate(
  engine: Engine,
  ns: NamespacePath,
  table: string,
  columns: ColumnInfo[],
  kind: StatementKind,
): string {
  const t = qualifiedName(engine, ns, table);
  const q = (c: ColumnInfo) => quoteIdent(engine, c.name);
  const sample = (c: ColumnInfo) => (isNumericType(c.data_type) ? "0" : c.nullable && !c.is_pk ? "NULL" : "''");
  const writable = columns.filter((c) => !isGenerated(c));
  const pk = columns.filter((c) => c.is_pk);
  const where = pk.length
    ? `WHERE ${pk.map((c) => `${q(c)} = ${sample(c)}`).join(" AND ")}`
    : "WHERE /* condition */";
  switch (kind) {
    case "SELECT":
      return `SELECT ${columns.map(q).join(", ")}\nFROM ${t}\nLIMIT 100;`;
    case "INSERT": {
      const cols = writable.filter((c) => !isKeyLike(c) || (c.is_pk && !isAutoKey(engine, c, pk)));
      const use = cols.length ? cols : writable;
      return `INSERT INTO ${t}\n  (${use.map(q).join(", ")})\nVALUES\n  (${use.map(sample).join(", ")});`;
    }
    case "UPDATE": {
      const cols = writable.filter((c) => !c.is_pk);
      const set = (cols.length ? cols : writable).map((c) => `${q(c)} = ${sample(c)}`).join(",\n  ");
      return `UPDATE ${t}\nSET\n  ${set}\n${where};`;
    }
    case "DELETE":
      return `DELETE FROM ${t}\n${where};`;
  }
}

/** Does the database number this key itself? */
function isAutoKey(engine: Engine, c: ColumnInfo, pk: ColumnInfo[]): boolean {
  if (/auto_increment|identity/i.test(c.extra ?? "") || /^nextval\(/i.test(c.default ?? "")) return true;
  return engine === "sqlite" && pk.length === 1 && /^integer$/i.test(c.data_type);
}
