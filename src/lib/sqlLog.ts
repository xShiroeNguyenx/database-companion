// The SQL log: every statement the app sends to a server, as the user would
// want to read it back (what ran, where, how long, what happened).

import type { QueryInput } from "../types/db";

export interface SqlLogEntry {
  id: number;
  /** Epoch ms when the call started. */
  at: number;
  profileId: string | null;
  /** Statement text, or a `-- comment` describing a bulk operation. */
  sql: string;
  durationMs: number;
  ok: boolean;
  /** Rows returned or affected, when the call reports it. */
  rows?: number;
  error?: string;
}

/** Most entries kept; older ones fall off the front. */
export const SQL_LOG_CAP = 1000;

/** Readable text of any query input (SQL, MongoDB, Redis). */
export function describeInput(input: QueryInput): string {
  switch (input.kind) {
    case "Sql":
      return input.text;
    case "MongoFind": {
      const parts = [`db.${input.collection}.find(${input.filter || "{}"}`];
      if (input.projection) parts.push(`, ${input.projection}`);
      let s = `${parts.join("")})`;
      if (input.sort) s += `.sort(${input.sort})`;
      if (input.skip) s += `.skip(${input.skip})`;
      if (input.limit) s += `.limit(${input.limit})`;
      return s;
    }
    case "MongoAggregate":
      return `db.${input.collection}.aggregate(${input.pipeline})`;
    case "RedisCmd":
      return input.parts.map((p) => (/[\s"]/.test(p) || p === "" ? JSON.stringify(p) : p)).join(" ");
  }
}

const QUOTED = String.raw`(?:'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*")`;
const SECRETS = [
  new RegExp(String.raw`(\bIDENTIFIED\s+(?:(?:WITH|VIA)\s+\S+\s+)?(?:BY|AS|USING)\s+(?:PASSWORD\s*)?\(?\s*)${QUOTED}`, "gi"),
  new RegExp(String.raw`(\w*PASSWORD\w*[\x60"]?\s*(?:=|\(|TO\b|FOR\b[^=;]*=)?\s*(?:PASSWORD\s*\()?\s*)${QUOTED}`, "gi"),
];

/** Passwords replaced before a statement goes to disk. Covers account statements, not data. */
export function maskSecrets(sql: string): string {
  let out = sql;
  for (const re of SECRETS) out = out.replace(re, "$1'********'");
  // Redis has no quotes to go by.
  return out
    .replace(/^(\s*AUTH\s+)[\s\S]+$/i, "$1********")
    .replace(/^(\s*(?:CONFIG\s+SET\s+(?:requirepass|masterauth)|HELLO\s+\d\s+AUTH|ACL\s+SETUSER)\s+)[\s\S]+$/i, "$1********");
}

/** Statements can carry whole files as literals; the log keeps the start of those. */
export function clipSql(sql: string, max = 100_000): string {
  return sql.length > max ? `${sql.slice(0, max)}\n-- … cut here, ${sql.length.toLocaleString("en-US")} characters in all` : sql;
}

/** Append, dropping the oldest entries beyond `cap`. */
export function appendCapped<T>(list: T[], item: T, cap = SQL_LOG_CAP): T[] {
  const next = list.length >= cap ? list.slice(list.length - cap + 1) : list.slice();
  next.push(item);
  return next;
}

/** Entries matching a free-text filter (statement or error) and the errors-only switch. */
export function filterLog(entries: SqlLogEntry[], text: string, errorsOnly: boolean): SqlLogEntry[] {
  const q = text.trim().toLowerCase();
  return entries.filter(
    (e) =>
      (!errorsOnly || !e.ok) &&
      (!q || e.sql.toLowerCase().includes(q) || (e.error ?? "").toLowerCase().includes(q)),
  );
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** `HH:MM:SS.mmm` in local time. */
export function clockTime(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** The log as a `.sql` file: each statement terminated, with its outcome as a comment. */
export function logToScript(entries: SqlLogEntry[], profileName: (id: string | null) => string): string {
  return entries
    .map((e) => {
      const head = `-- ${new Date(e.at).toISOString()} · ${profileName(e.profileId)} · ${e.durationMs} ms`;
      const outcome = e.ok
        ? e.rows !== undefined
          ? `-- ok, ${e.rows} row(s)`
          : "-- ok"
        : `-- ERROR: ${(e.error ?? "").replace(/\n/g, " ")}`;
      const body = e.sql.trim();
      const stmt = body.startsWith("--") || /;\s*$/.test(body) ? body : `${body};`;
      return `${head}\n${stmt}\n${outcome}`;
    })
    .join("\n\n");
}
