/**
 * Finding statements inside an editor document: the one under the cursor
 * (Run current statement, EXPLAIN, the plan viewer) and where each ends.
 *
 * `EXPLAIN` takes a single statement, so "whatever is selected, else the whole
 * document" is the wrong rule twice over: a stray one-character selection
 * becomes `EXPLAIN Y`, and a three-statement script becomes one invalid
 * statement. Both are decided here instead.
 *
 * The scanner mirrors `split_statements` in `src-tauri/src/drivers/sql_common.rs`:
 * strings, quoted identifiers, comments, PostgreSQL dollar-quoting and the
 * MySQL client's `DELIMITER` command.
 */

import type { Engine } from "../types/db";

/** Statement keywords worth wrapping in EXPLAIN / sending to a plan viewer. */
const STATEMENT_START =
  /^\s*(with|select|insert|update|delete|replace|show|describe|desc|table|values|call)\b/i;

/** Whether a selection is a deliberate statement rather than a stray click-drag. */
export function looksLikeStatement(text: string): boolean {
  return STATEMENT_START.test(text.trim());
}

/** One statement's span in the document, without its terminator. */
export interface Segment {
  start: number;
  end: number;
  /** Terminator in force for this statement (";" unless DELIMITER changed it). */
  delimiter: string;
}

const isMysql = (e?: Engine) => e === undefined || e === "mysql" || e === "mariadb";

/** A `DELIMITER x` command at `i` (start of a line): the token and where its line ends. */
function delimiterCommand(sql: string, i: number): { token: string; next: number } | null {
  const m = /^delimiter[ \t]+(\S+)[^\n]*(\n|$)/i.exec(sql.slice(i, i + 200));
  if (!m) return null;
  return { token: m[1], next: i + m[0].length };
}

/**
 * Split a document into statement spans. `engine` selects the dialect rules:
 * `#` comments and `DELIMITER` for MySQL/MariaDB (and when unknown),
 * dollar-quoting for PostgreSQL.
 */
export function segments(sql: string, engine?: Engine): Segment[] {
  const mysql = isMysql(engine);
  const pg = engine === "postgres";
  const out: Segment[] = [];
  let delim = ";";
  let start = 0;
  let lineStart = true; // only whitespace since the last newline
  let i = 0;

  const push = (end: number) => out.push({ start, end, delimiter: delim });

  while (i < sql.length) {
    const c = sql[i];
    const next = sql[i + 1];

    if (mysql && lineStart && (c === "d" || c === "D")) {
      const cmd = delimiterCommand(sql, i);
      if (cmd) {
        push(i);
        delim = cmd.token;
        i = cmd.next;
        start = i;
        lineStart = true;
        continue;
      }
    }

    // Line comments run to the end of the line.
    if ((c === "-" && next === "-") || (mysql && c === "#")) {
      const nl = sql.indexOf("\n", i);
      i = nl === -1 ? sql.length : nl + 1;
      lineStart = true;
      continue;
    }
    // Block comments.
    if (c === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      lineStart = false;
      continue;
    }
    // Quoted runs: '…' "…" `…`, with '' / "" / `` as the escape form.
    if (c === "'" || c === '"' || (c === "`" && mysql)) {
      i++;
      while (i < sql.length) {
        // MySQL strings (not identifiers) also take backslash escapes.
        if (sql[i] === "\\" && c !== "`" && mysql) {
          i += 2;
          continue;
        }
        if (sql[i] === c) {
          if (sql[i + 1] === c) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      lineStart = false;
      continue;
    }
    // PostgreSQL dollar-quoting: $tag$ … $tag$
    if (pg && c === "$") {
      const m = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i, i + 64));
      if (m) {
        const close = sql.indexOf(m[0], i + m[0].length);
        i = close === -1 ? sql.length : close + m[0].length;
        lineStart = false;
        continue;
      }
    }
    if (sql.startsWith(delim, i)) {
      push(i);
      i += delim.length;
      start = i;
      lineStart = false;
      continue;
    }
    if (c === "\n") lineStart = true;
    else if (c !== " " && c !== "\t" && c !== "\r") lineStart = false;
    i++;
  }
  push(sql.length);
  return out;
}

/** The segment holding `pos`; the previous non-empty one when `pos` sits after a terminator. */
function segmentAt(sql: string, pos: number, engine?: Engine): Segment | null {
  const segs = segments(sql, engine);
  // A segment that ends exactly at `pos` loses to one that starts there.
  let idx = segs.findIndex((s) => pos >= s.start && pos < s.end);
  if (idx < 0) idx = segs.findIndex((s) => pos >= s.start && pos <= s.end);
  if (idx < 0) idx = segs.length - 1;
  if (idx < 0) return null;
  const cur = segs[idx];
  const before = sql.slice(cur.start, pos);
  // Cursor inside a statement's own text.
  if (before.trim()) return cur;
  // Trailing whitespace after `…;` on the same line → the statement just finished.
  for (let k = idx - 1; k >= 0; k--) {
    const s = segs[k];
    if (!sql.slice(s.start, s.end).trim()) continue;
    if (!sql.slice(s.end, pos).includes("\n")) return s;
    break;
  }
  // Otherwise the statement that starts on the cursor's line, or nothing if the line is blank.
  const lineEnd = sql.indexOf("\n", pos);
  const rest = sql.slice(pos, lineEnd < 0 ? sql.length : lineEnd);
  return rest.trim() && sql.slice(cur.start, cur.end).trim() ? cur : null;
}

/** The statement containing `pos`, trimmed and without its terminator. */
export function statementAt(sql: string, pos: number, engine?: Engine): string {
  const s = segmentAt(sql, pos, engine);
  return s ? sql.slice(s.start, s.end).trim() : "";
}

/**
 * Text that runs exactly the statement under the cursor. A statement written
 * under a custom `DELIMITER` (a procedure body full of `;`) is re-wrapped in
 * that DELIMITER so the backend does not split it at the inner semicolons.
 */
export function runnableStatementAt(sql: string, pos: number, engine?: Engine): string {
  const s = segmentAt(sql, pos, engine);
  if (!s) return "";
  const text = sql.slice(s.start, s.end).trim();
  if (!text) return "";
  if (s.delimiter === ";") return text;
  return `DELIMITER ${s.delimiter}\n${text}\n${s.delimiter}\nDELIMITER ;`;
}

/**
 * The statement a single-statement command should run: the selection when it
 * reads like a statement, otherwise the one under the cursor, otherwise the
 * whole text (a document with no recognised keyword — let the engine complain
 * about the real thing rather than about a fragment).
 */
export function pickStatement(doc: string, cursor: number, selection: string, engine?: Engine): string {
  const sel = selection.trim();
  if (looksLikeStatement(sel)) return sel.replace(/;\s*$/, "");
  const under = statementAt(doc, cursor, engine);
  if (under) return under.replace(/;\s*$/, "");
  return doc.trim().replace(/;\s*$/, "");
}
