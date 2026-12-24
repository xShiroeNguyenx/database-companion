// Pure helpers behind the grid's typed cell editors (ENUM/SET, date/time,
// foreign-key lookup) and "duplicate row without keys".

import type { ColumnInfo, DbValue, Engine, EntityMeta } from "../types/db";
import { quoteIdent, stringLiteral } from "./sqlLiteral";
import { escapeLike } from "./quickFilter";

export type EditorKind = "enum" | "set" | "date" | "datetime" | "time";

/** Which typed editor a column gets, or `null` for the plain text editor. */
export function editorKind(col: ColumnInfo, engine: Engine): EditorKind | null {
  if (engine === "mongodb" || engine === "redis") return null;
  const t = col.data_type.trim().toLowerCase();
  if (col.enum_values && col.enum_values.length > 0) {
    return t.startsWith("set(") ? "set" : "enum";
  }
  if (/^date$/.test(t)) return "date";
  if (/^(datetime|timestamp|smalldatetime|datetime2)\b/.test(t)) return "datetime";
  if (/^time\b/.test(t)) return "time";
  return null;
}

// ---- SET values -------------------------------------------------------------

/** MySQL stores a SET as comma-joined members. */
export function splitSet(value: string): string[] {
  return value === "" ? [] : value.split(",");
}

/** Members in declaration order, so the stored text is canonical. */
export function joinSet(selected: Iterable<string>, allowed: string[]): string {
  const chosen = new Set(selected);
  return allowed.filter((a) => chosen.has(a)).join(",");
}

// ---- Date / time --------------------------------------------------------------

export interface DateTimeParts {
  date: string; // YYYY-MM-DD, or "" when absent
  time: string; // HH:MM:SS, or "" when absent
  /** ".123" — kept only while the time itself is unchanged. */
  fraction: string;
  /** Separator between date and time as the engine printed it (" " or "T"). */
  sep: string;
  /** Zone suffix as the engine printed it ("+00:00", "Z", ""…). */
  suffix: string;
}

const DT_RE =
  /^(\d{4}-\d{2}-\d{2})?(?:([ T])?(\d{2}:\d{2}(?::\d{2})?)(\.\d+)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/;

/** Split an engine's date/time text into parts; `null` if unrecognised. */
export function splitDateTime(text: string): DateTimeParts | null {
  const m = DT_RE.exec(text.trim());
  if (!m || (!m[1] && !m[3])) return null;
  let time = m[3] ?? "";
  if (time.length === 5) time += ":00";
  return { date: m[1] ?? "", time, fraction: m[4] ?? "", sep: m[2] ?? " ", suffix: m[5] ?? "" };
}

/** Reassemble parts in the same shape the engine printed. */
export function joinDateTime(p: DateTimeParts, kind: EditorKind): string {
  if (kind === "date") return p.date;
  if (kind === "time") return `${p.time}${p.fraction}`;
  return `${p.date}${p.sep}${p.time}${p.fraction}${p.suffix}`;
}

const EMPTY_PARTS: DateTimeParts = { date: "", time: "", fraction: "", sep: " ", suffix: "" };

/**
 * Apply edited date/time inputs to the original value. The fraction is
 * dropped once the time changes (the inputs edit whole seconds only); the
 * separator and zone suffix always survive, so a timestamptz keeps its offset.
 */
export function applyDateTimeEdit(
  original: string | null,
  kind: EditorKind,
  edit: { date?: string; time?: string },
): string {
  const base = (original && splitDateTime(original)) || EMPTY_PARTS;
  let time = edit.time ?? base.time;
  if (time.length === 5) time += ":00";
  const next: DateTimeParts = {
    ...base,
    date: edit.date ?? base.date,
    time,
    fraction: time === base.time ? base.fraction : "",
  };
  return joinDateTime(next, kind);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Offset in minutes of a zone suffix, or `null` for "no zone" (local time). */
export function suffixOffsetMinutes(suffix: string): number | null {
  if (!suffix) return null;
  if (suffix === "Z") return 0;
  const m = /^([+-])(\d{2}):?(\d{2})?$/.exec(suffix);
  if (!m) return null;
  const mins = Number(m[2]) * 60 + Number(m[3] ?? 0);
  return m[1] === "-" ? -mins : mins;
}

/**
 * "Now" as date + time parts, expressed in the zone the value is written in:
 * the value's own offset when it has one, else the machine's local time.
 */
export function nowParts(suffix: string, nowMs: number, localOffsetMinutes: number) {
  const offset = suffixOffsetMinutes(suffix) ?? localOffsetMinutes;
  const d = new Date(nowMs + offset * 60_000);
  return {
    date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    time: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`,
  };
}

// ---- Foreign-key lookup --------------------------------------------------------

const TEXTUAL = /char|text|string|name|citext/i;
const LABEL_HINTS = ["name", "title", "label", "code", "email", "username", "description"];

/** A human-readable column to show beside the key in the FK dropdown. */
export function pickLabelColumn(meta: EntityMeta, refColumn: string): string | null {
  const candidates = meta.columns.filter((c) => c.name !== refColumn && TEXTUAL.test(c.data_type));
  for (const hint of LABEL_HINTS) {
    const hit = candidates.find((c) => c.name.toLowerCase() === hint);
    if (hit) return hit.name;
  }
  return candidates[0]?.name ?? null;
}

function asText(engine: Engine, expr: string): string {
  if (engine === "mysql" || engine === "mariadb") return `CAST(${expr} AS CHAR)`;
  return `CAST(${expr} AS TEXT)`;
}

/** SELECT for the FK dropdown: key + optional label, filtered by `search`. */
export function fkLookupSql(
  engine: Engine,
  qualifiedTable: string,
  refColumn: string,
  labelColumn: string | null,
  search: string,
  limit: number,
): string {
  const key = quoteIdent(engine, refColumn);
  const label = labelColumn ? quoteIdent(engine, labelColumn) : null;
  const cols = label ? `${key}, ${label}` : key;
  let sql = `SELECT ${cols} FROM ${qualifiedTable}`;
  const s = search.trim();
  if (s) {
    const pattern = stringLiteral(engine, `%${escapeLike(s)}%`);
    const escape = engine === "sqlite" ? " ESCAPE '\\'" : "";
    const conds = [`${asText(engine, key)} LIKE ${pattern}${escape}`];
    if (label) conds.push(`${asText(engine, label)} LIKE ${pattern}${escape}`);
    sql += ` WHERE ${conds.join(" OR ")}`;
  }
  return `${sql} ORDER BY ${key} LIMIT ${Math.max(1, Math.floor(limit))}`;
}

// ---- Duplicate row ----------------------------------------------------------------

/** Values the database computes itself: never copied into a new row. */
/**
 * A computed column the database refuses to write. MySQL reports
 * `VIRTUAL GENERATED` / `STORED GENERATED`; `DEFAULT_GENERATED` only marks an
 * expression default (e.g. CURRENT_TIMESTAMP) and is writable.
 */
export function isGenerated(col: ColumnInfo): boolean {
  return /\b(virtual|stored) generated\b|^generated\b/i.test(col.extra ?? "");
}

/** Key-like columns that "duplicate without keys" leaves for the DB to fill. */
export function isKeyLike(col: ColumnInfo): boolean {
  return (
    col.is_pk ||
    /auto_increment|identity/i.test(col.extra ?? "") ||
    /^nextval\(/i.test(col.default ?? "")
  );
}

/**
 * The values of a duplicated row. Generated columns are always left out;
 * without keys, primary-key and auto-numbered columns (and SQLite's `rowid`)
 * are left out as well so the database assigns fresh ones.
 */
export function duplicateRowValues(
  row: Record<string, DbValue>,
  columns: ColumnInfo[],
  withKeys: boolean,
): Record<string, DbValue> {
  const byName = new Map(columns.map((c) => [c.name, c]));
  const out: Record<string, DbValue> = {};
  for (const [name, value] of Object.entries(row)) {
    const col = byName.get(name);
    if (!col) {
      // SQLite's rowid pseudo-column (added by the data tab) is never copied:
      // reusing it would always collide with the original row.
      if (name !== "rowid") out[name] = value;
      continue;
    }
    if (isGenerated(col)) continue;
    if (!withKeys && isKeyLike(col)) continue;
    out[name] = value;
  }
  return out;
}

// ---- Insert value ------------------------------------------------------------------------

export type InsertKind = "datetime" | "date" | "time" | "uuid" | "unix";

export const INSERT_LABELS: Record<InsertKind, string> = {
  datetime: "Date and time",
  date: "Date",
  time: "Time",
  uuid: "UUID",
  unix: "Unix timestamp",
};

/** Text for the cell, in this computer's time zone. */
export function insertText(kind: InsertKind, nowMs: number, localOffsetMinutes: number, uuid: string): string {
  if (kind === "uuid") return uuid;
  if (kind === "unix") return String(Math.floor(nowMs / 1000));
  const { date, time } = nowParts("", nowMs, localOffsetMinutes);
  return kind === "date" ? date : kind === "time" ? time : `${date} ${time}`;
}
