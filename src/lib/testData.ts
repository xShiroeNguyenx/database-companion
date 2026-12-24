// Test-data generation: decide how to fill each column, then produce SQL
// literals row by row. Pure and seedable, so the output is testable.

import type { ColumnInfo, Engine, NamespacePath } from "../types/db";
import { isGenerated } from "./cellEditing";
import { qualifiedName, quoteIdent, stringLiteral } from "./sqlLiteral";

const isMysql = (e: Engine) => e === "mysql" || e === "mariadb";

export type GenKind =
  | "skip"
  | "int"
  | "decimal"
  | "float"
  | "bool"
  | "date"
  | "datetime"
  | "time"
  | "year"
  | "text"
  | "enum"
  | "set"
  | "uuid"
  | "json"
  | "binary"
  | "fk";

export interface ColumnPlan {
  name: string;
  type: string;
  kind: GenKind;
  /** Why a column is skipped (shown in the dialog). */
  reason?: string;
  nullable: boolean;
  unique: boolean;
  maxLen?: number;
  min?: number;
  max?: number;
  scale?: number;
  values?: string[];
  /** Foreign key this column belongs to and its position in the key. */
  fk?: { key: string; index: number };
  /** First value for a unique integer column (MAX + 1). */
  start?: number;
}

export interface PlanHints {
  /** Belongs to this foreign key, at this position. */
  fk?: { key: string; index: number };
  /** Single-column primary key or unique index. */
  unique?: boolean;
  /** PostgreSQL identity column (filled by the database). */
  identity?: boolean;
  /** SQLite `INTEGER PRIMARY KEY` (an alias of rowid). */
  rowidAlias?: boolean;
}

const lenOf = (t: string): number | undefined => {
  const m = /\(\s*(\d+)/.exec(t);
  return m ? Number(m[1]) : undefined;
};

/** How to fill a column. */
export function planColumn(engine: Engine, col: ColumnInfo, hints: PlanHints = {}): ColumnPlan {
  const t = col.data_type.toLowerCase().trim();
  const base = { name: col.name, type: col.data_type, nullable: col.nullable, unique: !!hints.unique };
  const skip = (reason: string): ColumnPlan => ({ ...base, kind: "skip", reason });

  if (isGenerated(col)) return skip("generated");
  if (
    hints.identity ||
    hints.rowidAlias ||
    /serial/.test(t) ||
    /auto_increment|identity/i.test(col.extra ?? "") ||
    /^nextval\(/i.test(col.default ?? "")
  )
    return skip("auto-numbered");
  if (hints.fk) return { ...base, kind: "fk", fk: hints.fk };
  if (/interval|point|polygon|geometry|linestring|range|vector|tsvector|inet|cidr|macaddr|array|\[\]/.test(t))
    return skip(`type ${col.data_type} not supported`);

  if (col.enum_values?.length) {
    return { ...base, kind: isMysql(engine) && t.startsWith("set(") ? "set" : "enum", values: col.enum_values };
  }
  if (/^bool/.test(t) || (isMysql(engine) && (/^tinyint\(1\)/.test(t) || /^bit\(1\)/.test(t)))) {
    return { ...base, kind: "bool" };
  }
  if (/^(datetime|timestamp)/.test(t)) return { ...base, kind: "datetime" };
  if (/^date$/.test(t)) return { ...base, kind: "date" };
  if (/^time\b/.test(t)) return { ...base, kind: "time" };
  if (/^year/.test(t)) return { ...base, kind: "year" };
  if (/int/.test(t)) {
    const unsigned = /unsigned/.test(t);
    const max = /tinyint/.test(t)
      ? unsigned ? 255 : 127
      : /smallint|int2\b/.test(t)
        ? 32767
        : /mediumint/.test(t)
          ? 8388607
          : /bigint|int8\b/.test(t)
            ? 1_000_000_000
            : 1_000_000;
    return { ...base, kind: "int", min: 0, max };
  }
  if (/^(decimal|numeric|dec\b|fixed|money)/.test(t)) {
    const m = /\(\s*(\d+)\s*(?:,\s*(\d+))?\s*\)/.exec(t);
    const precision = m ? Number(m[1]) : 10;
    const scale = m?.[2] !== undefined ? Number(m[2]) : m ? 0 : 2;
    return { ...base, kind: "decimal", max: Math.min(Math.max(precision - scale, 0), 6), scale };
  }
  if (/^(float|double|real)/.test(t)) return { ...base, kind: "float" };
  if (/^uuid/.test(t)) return { ...base, kind: "uuid" };
  if (/^json/.test(t)) return { ...base, kind: "json" };
  if (/blob|binary|bytea/.test(t)) return { ...base, kind: "binary" };
  if (/char|text|clob|string|citext/.test(t) || t === "") {
    const maxLen = lenOf(t) ?? (/tinytext/.test(t) ? 255 : 200);
    return { ...base, kind: "text", maxLen };
  }
  return skip(`type ${col.data_type} not supported`);
}

/** Small, fast seeded PRNG (mulberry32). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = (
  "alpha bravo cedar delta ember falcon garnet harbor indigo juniper kestrel lumen maple " +
  "nectar onyx pepper quartz river saffron timber umber velvet willow xenon yarrow zephyr"
).split(" ");

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
const randInt = (rng: () => number, min: number, max: number) => min + Math.floor(rng() * (max - min + 1));

export interface GenContext {
  /** Epoch ms that dates are generated back from (5 years). */
  nowMs: number;
  /** Literal tuples of referenced keys, per foreign key. */
  fkValues: Record<string, string[][]>;
  /** Makes unique text differ from earlier runs. */
  runToken: string;
}

function textValue(plan: ColumnPlan, i: number, rng: () => number, runToken: string): string {
  const max = Math.max(plan.maxLen ?? 200, 1);
  const words: string[] = [];
  const target = Math.min(max, randInt(rng, 4, 40));
  while (words.join(" ").length < target) words.push(WORDS[Math.floor(rng() * WORDS.length)]);
  const text = words.join(" ");
  if (!plan.unique) return text.slice(0, max);
  const suffix = `_${runToken}${i.toString(36)}`;
  if (suffix.length >= max) return suffix.slice(-max);
  return text.slice(0, max - suffix.length) + suffix;
}

function uuid(rng: () => number): string {
  const h = Array.from({ length: 32 }, () => Math.floor(rng() * 16).toString(16));
  h[12] = "4";
  h[16] = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  const s = h.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

/** SQL literal for one generated value (never NULL — the caller decides that). */
export function genValue(
  engine: Engine,
  plan: ColumnPlan,
  i: number,
  rng: () => number,
  ctx: GenContext,
): string {
  const lit = (s: string) => stringLiteral(engine, s);
  const when = () => new Date(ctx.nowMs - Math.floor(rng() * 5 * 365 * 86400) * 1000);
  switch (plan.kind) {
    case "int":
      return plan.unique ? String((plan.start ?? 1) + i) : String(randInt(rng, plan.min ?? 0, plan.max ?? 1_000_000));
    case "decimal": {
      // Whole units of the last digit, so rounding can never overflow the precision.
      const scale = plan.scale ?? 2;
      const units = Math.floor(rng() * 10 ** ((plan.max ?? 4) + scale));
      return (units / 10 ** scale).toFixed(scale);
    }
    case "float":
      return (rng() * 10000).toFixed(2);
    case "bool": {
      const b = rng() < 0.5;
      return engine === "postgres" ? (b ? "TRUE" : "FALSE") : b ? "1" : "0";
    }
    case "date": {
      const d = when();
      return lit(`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`);
    }
    case "datetime": {
      const d = when();
      return lit(
        `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
          `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`,
      );
    }
    case "time":
      return lit(`${pad(randInt(rng, 0, 23))}:${pad(randInt(rng, 0, 59))}:${pad(randInt(rng, 0, 59))}`);
    case "year":
      return String(randInt(rng, 1990, 2030));
    case "text":
      return lit(textValue(plan, i, rng, ctx.runToken));
    case "enum": {
      const vals = plan.values ?? [""];
      return lit(vals[Math.floor(rng() * vals.length)]);
    }
    case "set":
      return lit((plan.values ?? []).filter(() => rng() < 0.4).join(","));
    case "uuid":
      return lit(uuid(rng));
    case "json":
      return lit(JSON.stringify({ n: randInt(rng, 1, 1000), label: WORDS[Math.floor(rng() * WORDS.length)] }));
    case "binary": {
      const hex = Array.from({ length: 16 }, () => Math.floor(rng() * 256).toString(16).padStart(2, "0")).join("");
      return engine === "postgres" ? `'\\x${hex}'::bytea` : `X'${hex}'`;
    }
    case "fk":
    case "skip":
      return "NULL";
  }
}

/**
 * Rows of literals for the non-skipped columns. A nullable column (not part of
 * a key) is NULL with probability `nullRatio`; all columns of one foreign key
 * take the same referenced row.
 */
export function generateRows(
  engine: Engine,
  plans: ColumnPlan[],
  count: number,
  nullRatio: number,
  rng: () => number,
  ctx: GenContext,
  offset = 0,
): string[][] {
  const used = plans.filter((p) => p.kind !== "skip");
  const rows: string[][] = [];
  for (let r = 0; r < count; r++) {
    const i = offset + r;
    const fkPick: Record<string, string[] | null> = {};
    for (const p of used) {
      if (p.kind === "fk" && p.fk && !(p.fk.key in fkPick)) {
        const tuples = ctx.fkValues[p.fk.key] ?? [];
        fkPick[p.fk.key] = tuples.length ? tuples[Math.floor(rng() * tuples.length)] : null;
      }
    }
    rows.push(
      used.map((p) => {
        if (p.kind === "fk" && p.fk) return fkPick[p.fk.key]?.[p.fk.index] ?? "NULL";
        if (p.nullable && !p.unique && rng() < nullRatio) return "NULL";
        return genValue(engine, p, i, rng, ctx);
      }),
    );
  }
  return rows;
}

/** A multi-row INSERT (or DEFAULT VALUES inserts when every column is skipped). */
export function insertSql(
  engine: Engine,
  ns: NamespacePath,
  table: string,
  columns: string[],
  rows: string[][],
): string {
  const target = qualifiedName(engine, ns, table);
  if (columns.length === 0) {
    if (isMysql(engine)) return `INSERT INTO ${target} () VALUES ${rows.map(() => "()").join(", ")}`;
    return rows.map(() => `INSERT INTO ${target} DEFAULT VALUES;`).join("\n");
  }
  const cols = columns.map((c) => quoteIdent(engine, c)).join(", ");
  return `INSERT INTO ${target} (${cols}) VALUES\n${rows.map((r) => `(${r.join(", ")})`).join(",\n")}`;
}

/** Why the data cannot be generated (a required foreign key has nothing to point to). */
export function planProblems(plans: ColumnPlan[], fkValues: Record<string, string[][]>): string[] {
  const out: string[] = [];
  for (const p of plans) {
    if (p.kind === "fk" && p.fk && !p.nullable && !(fkValues[p.fk.key]?.length)) {
      out.push(`${p.name}: the referenced table has no rows to point to.`);
    }
  }
  return out;
}
