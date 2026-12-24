import { activePlugins } from "../stores/plugins";
import type { ColumnMeta, DbValue, Engine, FormatterKind } from "../types/db";
import { displayValue } from "../types/db";

/** Human byte size, base-2, matching what DB tools normally print. */
function bytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let v = Math.abs(n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  const s = i === 0 ? String(Math.round(v)) : v.toFixed(v < 10 ? 2 : 1);
  return `${n < 0 ? "-" : ""}${s} ${units[i]}`;
}

function duration(ms: number): string {
  if (!Number.isFinite(ms)) return String(ms);
  if (Math.abs(ms) < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (Math.abs(s) < 60) return `${s.toFixed(2)} s`;
  const m = Math.floor(Math.abs(s) / 60);
  const rest = Math.abs(s) % 60;
  if (m < 60) return `${ms < 0 ? "-" : ""}${m}m ${rest.toFixed(0).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${ms < 0 ? "-" : ""}${h}h ${String(m % 60).padStart(2, "0")}m`;
}

function asNumber(v: DbValue): number | null {
  if (v.t === "Int" || v.t === "UInt" || v.t === "Float") return v.v;
  if (v.t === "Decimal" || v.t === "Text") {
    const n = Number(v.v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Local timestamp without the timezone noise: `2026-08-30 14:05:09`. */
function stamp(msSinceEpoch: number): string {
  const d = new Date(msSinceEpoch);
  if (Number.isNaN(d.getTime())) return String(msSinceEpoch);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  );
}

/** Apply one formatter rule. Returns null when it does not apply to the value. */
export function applyFormatter(kind: FormatterKind, v: DbValue): string | null {
  if (v.t === "Null") return null;
  switch (kind) {
    case "epoch_ms": {
      const n = asNumber(v);
      return n === null ? null : stamp(n);
    }
    case "epoch_s": {
      const n = asNumber(v);
      return n === null ? null : stamp(n * 1000);
    }
    case "bytes": {
      const n = asNumber(v);
      return n === null ? null : bytes(n);
    }
    case "duration_ms": {
      const n = asNumber(v);
      return n === null ? null : duration(n);
    }
    case "bool": {
      const n = asNumber(v);
      if (n !== null) return n !== 0 ? "true" : "false";
      return v.t === "Bool" ? String(v.v) : null;
    }
    case "json": {
      const text = displayValue(v);
      try {
        return JSON.stringify(JSON.parse(text));
      } catch {
        return null;
      }
    }
    case "upper":
      return displayValue(v).toUpperCase();
    case "lower":
      return displayValue(v).toLowerCase();
    default:
      return null;
  }
}

/** No-op formatter used when no plugin rule matches any column. */
export const noFormatting = () => null;

export type CellFormatter = (col: number, v: DbValue) => string | null;

/**
 * Build a per-column formatter from the active plugins' rules. Rules are
 * compiled once per result; a bad regex in a manifest is skipped rather than
 * breaking the grid.
 */
export function makeFormatter(columns: ColumnMeta[], engine?: Engine): CellFormatter {
  const rules = activePlugins(engine).flatMap((p) => p.formatters);
  if (rules.length === 0) return noFormatting;

  const perColumn: (FormatterKind | undefined)[] = columns.map((c) => {
    for (const r of rules) {
      try {
        if (new RegExp(r.column, "i").test(c.name)) return r.kind;
      } catch {
        // Invalid regex in a manifest — ignore that rule.
      }
    }
    return undefined;
  });

  if (perColumn.every((k) => k === undefined)) return noFormatting;
  return (col, v) => {
    const kind = perColumn[col];
    return kind ? applyFormatter(kind, v) : null;
  };
}
