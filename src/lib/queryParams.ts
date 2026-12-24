// `:name` parameters in the SQL editor: found in the text, asked for before
// the run and replaced by literals.

import type { Engine } from "../types/db";
import { stringLiteral } from "./sqlLiteral";
import { tokenize } from "./sqlTokens";

export type ParamMode = "auto" | "text" | "number" | "null" | "raw";

export interface ParamInput {
  mode: ParamMode;
  text: string;
}

export const PARAM_MODES: Record<ParamMode, string> = {
  auto: "Auto",
  text: "Text",
  number: "Number",
  null: "NULL",
  raw: "SQL as typed",
};

/** Parameter names in order of appearance, each once. */
export function findParams(sql: string, engine: Engine): string[] {
  if (!sql.includes(":")) return [];
  return [...new Set(tokenize(sql, engine).filter((t) => t.kind === "param").map((t) => t.value))];
}

const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
/** Numbers that read the same as text: not `007` or `+1`, which are usually codes. */
const PLAIN_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?$/;

/** A minus sign after `-` would start a comment (`x-:n` with -5). */
const numberSql = (s: string) => (s.startsWith("-") ? `(${s})` : s);

export function paramLiteral(engine: Engine, p: ParamInput): { sql: string } | { error: string } {
  const s = p.text.trim();
  switch (p.mode) {
    case "null":
      return { sql: "NULL" };
    case "text":
      return { sql: stringLiteral(engine, p.text) };
    case "number":
      return NUMBER.test(s) ? { sql: numberSql(s) } : { error: "Not a number" };
    case "raw":
      return s ? { sql: s } : { error: "Enter some SQL" };
    case "auto":
      return { sql: PLAIN_NUMBER.test(s) ? numberSql(s) : stringLiteral(engine, p.text) };
  }
}

/** The text with every parameter in `values` replaced by its SQL; others stay as they are. */
export function fillParams(sql: string, engine: Engine, values: Record<string, string>): string {
  let out = "";
  let pos = 0;
  for (const t of tokenize(sql, engine)) {
    if (t.kind !== "param" || !Object.prototype.hasOwnProperty.call(values, t.value)) continue;
    out += sql.slice(pos, t.start) + values[t.value];
    pos = t.end;
  }
  return out + sql.slice(pos);
}
