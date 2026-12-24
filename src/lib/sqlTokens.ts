/**
 * A small SQL tokenizer: enough to tell names, strings, comments and
 * `:parameters` apart. It never judges whether a statement is valid.
 */

import type { Engine } from "../types/db";

export interface Token {
  /** `quoted` = quoted identifier, `param` = `:name`. */
  kind: "word" | "quoted" | "string" | "number" | "param" | "op";
  /** Unquoted text: the name of an identifier or parameter, else the source text. */
  value: string;
  start: number;
  end: number;
}

const WORD = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y;
const NUMBER = /(?:0x[0-9a-f]+|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)/iy;
const DOLLAR = /\$(?:[A-Za-z_]\w*)?\$/y;

const at = (re: RegExp, sql: string, i: number): string | null => {
  re.lastIndex = i;
  return re.exec(sql)?.[0] ?? null;
};

/** End of a quoted run that starts at `i`; the end of the text when it is not closed. */
function quotedEnd(sql: string, i: number, close: string, backslash: boolean): number {
  for (let k = i + 1; k < sql.length; k++) {
    if (backslash && sql[k] === "\\") k++;
    else if (sql[k] === close) {
      if (sql[k + 1] !== close) return k + 1;
      k++;
    }
  }
  return sql.length;
}

export function tokenize(sql: string, engine: Engine): Token[] {
  const mysql = engine === "mysql" || engine === "mariadb";
  const pg = engine === "postgres";
  const out: Token[] = [];
  let i = 0;
  const push = (kind: Token["kind"], end: number, value = sql.slice(i, end)) => {
    out.push({ kind, value, start: i, end });
    i = end;
  };

  while (i < sql.length) {
    const c = sql[i];
    const next = sql[i + 1];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    // MySQL needs whitespace after `--`: `5--1` is a subtraction there.
    if ((c === "-" && next === "-" && (!mysql || /\s|^$/.test(sql[i + 2] ?? ""))) || (mysql && c === "#")) {
      const nl = sql.indexOf("\n", i);
      i = nl < 0 ? sql.length : nl + 1;
      continue;
    }
    if (c === "/" && next === "*") {
      // MySQL runs what is inside /*! … */, so it is not a comment.
      if (mysql && (sql[i + 2] === "!" || sql.startsWith("M!", i + 2))) {
        push("op", i + 3);
        continue;
      }
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql.startsWith("*/", i)) {
          depth--;
          i += 2;
        } else if (pg && sql.startsWith("/*", i)) {
          depth++;
          i += 2;
        } else i++;
      }
      continue;
    }
    if (c === "'" || (mysql && c === '"')) {
      push("string", quotedEnd(sql, i, c, mysql));
      continue;
    }
    if (pg && (c === "e" || c === "E") && next === "'") {
      push("string", quotedEnd(sql, i + 1, "'", true));
      continue;
    }
    if (c === '"' || (c === "`" && !pg)) {
      const end = quotedEnd(sql, i, c, false);
      push("quoted", end, sql.slice(i + 1, end - 1).split(c + c).join(c));
      continue;
    }
    if (c === "[" && engine === "sqlite") {
      const close = sql.indexOf("]", i);
      const end = close < 0 ? sql.length : close + 1;
      push("quoted", end, sql.slice(i + 1, end - 1));
      continue;
    }
    if (pg && c === "$") {
      const tag = at(DOLLAR, sql, i);
      if (tag) {
        const close = sql.indexOf(tag, i + tag.length);
        push("string", close < 0 ? sql.length : close + tag.length);
        continue;
      }
    }
    // `:name`, but not the `::type` cast, the `:=` assignment or an array slice (`a[1:n]`).
    if (c === ":" && !/[\w:\])"]/.test(sql[i - 1] ?? " ")) {
      const name = at(WORD, sql, i + 1);
      if (name) {
        push("param", i + 1 + name.length, name);
        continue;
      }
    }
    const word = at(WORD, sql, i);
    if (word) {
      push("word", i + word.length);
      continue;
    }
    const number = at(NUMBER, sql, i);
    if (number) {
      push("number", i + number.length);
      continue;
    }
    push("op", i + 1);
  }
  return out;
}
