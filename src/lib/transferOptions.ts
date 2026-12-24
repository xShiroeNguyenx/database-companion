// Pure option logic for the export / dump / import dialogs: which choices an
// engine supports, and the shapes sent to the Rust commands.

import type { Engine } from "../types/db";

export type ExportFormat = "csv" | "json" | "jsonl" | "html" | "markdown" | "xml" | "sql" | "xlsx";

export const EXPORT_FORMATS: { id: ExportFormat; label: string; ext: string }[] = [
  { id: "csv", label: "CSV", ext: "csv" },
  { id: "json", label: "JSON (array)", ext: "json" },
  { id: "jsonl", label: "JSON Lines", ext: "jsonl" },
  { id: "html", label: "HTML table", ext: "html" },
  { id: "markdown", label: "Markdown table", ext: "md" },
  { id: "xml", label: "XML", ext: "xml" },
  { id: "sql", label: "SQL statements", ext: "sql" },
  { id: "xlsx", label: "Excel (.xlsx)", ext: "xlsx" },
];

export function formatExt(f: ExportFormat): string {
  return EXPORT_FORMATS.find((x) => x.id === f)?.ext ?? f;
}

/** Binary formats cannot go to the clipboard. */
export function canCopyFormat(f: ExportFormat): boolean {
  return f !== "xlsx";
}

export type SqlMode = "insert" | "insert_ignore" | "replace" | "update" | "delete_insert";

export interface SqlModeChoice {
  id: SqlMode;
  label: string;
  /** Why it cannot be used here; undefined = available. */
  disabled?: string;
}

type SqlFamily = "mysql" | "postgres" | "sqlite";

export function sqlFamily(engine: Engine | undefined): SqlFamily | null {
  if (engine === "mysql" || engine === "mariadb") return "mysql";
  if (engine === "postgres" || engine === "sqlite") return engine;
  return null;
}

/** SQL export modes for an engine, with the engine's own spelling. */
export function sqlModesFor(engine: Engine | undefined, hasKeys: boolean): SqlModeChoice[] {
  const fam = sqlFamily(engine) ?? "mysql";
  const noKeys = hasKeys ? undefined : "needs a primary key";
  return [
    { id: "insert", label: "INSERT" },
    {
      id: "insert_ignore",
      label:
        fam === "mysql"
          ? "INSERT IGNORE"
          : fam === "sqlite"
            ? "INSERT OR IGNORE"
            : "INSERT … ON CONFLICT DO NOTHING",
    },
    {
      id: "replace",
      label:
        fam === "mysql"
          ? "REPLACE"
          : fam === "sqlite"
            ? "INSERT OR REPLACE"
            : "INSERT … ON CONFLICT DO UPDATE",
      disabled: fam === "postgres" ? noKeys : undefined,
    },
    { id: "update", label: "UPDATE … WHERE key", disabled: noKeys },
    { id: "delete_insert", label: "DELETE + INSERT", disabled: noKeys },
  ];
}

export function modeUsesExtendedInsert(mode: SqlMode): boolean {
  return mode === "insert" || mode === "insert_ignore" || mode === "replace";
}

/** Matches `ExportOptions` in src-tauri/src/core/export.rs. */
export interface ExportOptions {
  sql_mode: SqlMode;
  key_columns: string[];
  rows_per_insert: number;
  max_insert_bytes: number;
  delimiter: string;
  no_header: boolean;
}

export function exportOptions(o: {
  format: ExportFormat;
  sqlMode: SqlMode;
  keyColumns: string[];
  rowsPerInsert: number;
  delimiter: string;
  header: boolean;
}): ExportOptions {
  const keyed = o.format === "sql" && o.sqlMode !== "insert" && o.sqlMode !== "insert_ignore";
  return {
    sql_mode: o.format === "sql" ? o.sqlMode : "insert",
    // Only modes that use keys send them: a key that is not in a custom
    // query's result would otherwise fail the export.
    key_columns: keyed ? o.keyColumns : [],
    rows_per_insert: clampInt(o.rowsPerInsert, 1, 10_000),
    max_insert_bytes: 0,
    delimiter: o.delimiter === "tab" ? "\t" : o.delimiter,
    no_header: !o.header,
  };
}

export function clampInt(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

// ---------- dump ----------

/** Matches `DumpOpts` in src-tauri/src/commands/transfer.rs. */
export interface DumpOptions {
  structure: boolean;
  data: boolean;
  /** null = everything; otherwise `kind:name` entries. */
  tables: string[] | null;
  drop: boolean;
  if_not_exists: boolean;
  rows_per_insert: number;
  transaction: boolean;
  disable_fk_checks: boolean;
  strip_definer: boolean;
  strip_auto_increment: boolean;
  compress: boolean;
  split_files: boolean;
}

export const DEFAULT_DUMP: Omit<DumpOptions, "tables"> = {
  structure: true,
  data: true,
  drop: true,
  if_not_exists: false,
  rows_per_insert: 500,
  transaction: false,
  disable_fk_checks: true,
  strip_definer: false,
  strip_auto_increment: false,
  compress: false,
  split_files: false,
};

export type DumpFlag =
  | "drop"
  | "if_not_exists"
  | "transaction"
  | "disable_fk_checks"
  | "strip_definer"
  | "strip_auto_increment";

/** Options that do something on this engine (others are hidden). */
export function dumpFlagsFor(engine: Engine | undefined): DumpFlag[] {
  const fam = sqlFamily(engine);
  const flags: DumpFlag[] = ["drop", "if_not_exists", "transaction"];
  if (fam !== "postgres") flags.push("disable_fk_checks");
  if (fam === "mysql") flags.push("strip_definer", "strip_auto_increment");
  return flags;
}

/** Turn off flags that do not apply, so the request matches what is shown. */
export function normalizeDump(engine: Engine | undefined, o: DumpOptions): DumpOptions {
  const ok = new Set(dumpFlagsFor(engine));
  const out = { ...o, rows_per_insert: clampInt(o.rows_per_insert, 1, 10_000) };
  for (const f of [
    "drop",
    "if_not_exists",
    "transaction",
    "disable_fk_checks",
    "strip_definer",
    "strip_auto_increment",
  ] as DumpFlag[]) {
    if (!ok.has(f)) out[f] = false;
  }
  return out;
}

/** Object kinds a dump writes, in the order it writes them. */
export const DUMP_KINDS = ["table", "view", "function", "procedure", "event", "trigger"] as const;

export function dumpFileName(label: string, compress: boolean): string {
  const base = (label || "dump").replace(/[^A-Za-z0-9_.-]+/g, "_");
  return `${base}.${compress ? "sql.gz" : "sql"}`;
}

// ---------- import ----------

export const CSV_DELIMITERS: { id: string; label: string }[] = [
  { id: "auto", label: "Detect" },
  { id: ",", label: "Comma ," },
  { id: ";", label: "Semicolon ;" },
  { id: "\t", label: "Tab" },
  { id: "|", label: "Pipe |" },
];

/** WHATWG labels understood by encoding_rs. */
export const CSV_ENCODINGS: { id: string; label: string }[] = [
  { id: "auto", label: "Detect" },
  { id: "utf-8", label: "UTF-8" },
  { id: "utf-16le", label: "UTF-16 LE" },
  { id: "utf-16be", label: "UTF-16 BE" },
  { id: "windows-1252", label: "Windows-1252 (Western)" },
  { id: "windows-1258", label: "Windows-1258 (Vietnamese)" },
  { id: "shift_jis", label: "Shift_JIS (Japanese)" },
  { id: "euc-jp", label: "EUC-JP (Japanese)" },
  { id: "gbk", label: "GBK (Chinese)" },
  { id: "euc-kr", label: "EUC-KR (Korean)" },
  { id: "iso-8859-2", label: "ISO-8859-2 (Central European)" },
  { id: "windows-1251", label: "Windows-1251 (Cyrillic)" },
];

export function delimiterLabel(d: string): string {
  if (d === "\t") return "tab";
  return d;
}

/** What the fast import path is called on this engine. */
export function bulkMethodLabel(engine: Engine | undefined): string | null {
  const fam = sqlFamily(engine);
  if (fam === "postgres") return "COPY FROM STDIN";
  if (fam === "mysql" || fam === "sqlite") return "multi-row INSERT";
  return null;
}

/**
 * Auto-map CSV headers to table columns: exact match first, then ignoring
 * case, spaces, dashes and underscores. A table column is used once.
 */
export function autoMapColumns(headers: string[], columns: string[]): (string | null)[] {
  const norm = (s: string) => s.trim().toLowerCase().replace(/[\s_-]+/g, "");
  const used = new Set<string>();
  const out: (string | null)[] = headers.map((h) => {
    const hit = columns.find((c) => c === h.trim());
    if (hit && !used.has(hit)) {
      used.add(hit);
      return hit;
    }
    return null;
  });
  headers.forEach((h, i) => {
    if (out[i] !== null) return;
    const hit = columns.find((c) => !used.has(c) && norm(c) === norm(h));
    if (hit) {
      used.add(hit);
      out[i] = hit;
    }
  });
  return out;
}
