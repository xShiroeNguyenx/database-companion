import type { DbValue, QueryResult } from "../../types/db";
import { displayValue } from "../../types/db";

/** Validated categorical palette (dataviz skill reference), stepped per surface. */
export const CAT = {
  light: ["#2a78d6", "#1baf7a", "#eda100", "#008300", "#4a3aa7", "#e34948", "#e87ba4", "#eb6834"],
  dark: ["#3987e5", "#199e70", "#c98500", "#008300", "#9085e9", "#e66767", "#d55181", "#d95926"],
} as const;

export const INK = {
  light: { primary: "#0b0b0b", secondary: "#52514e", muted: "#898781", grid: "#e1e0d9", axis: "#c3c2b7" },
  dark: { primary: "#e4e4e7", secondary: "#a1a1aa", muted: "#898781", grid: "#2c2c2a", axis: "#383835" },
} as const;

export type Ink = Record<"primary" | "secondary" | "muted" | "grid" | "axis", string>;

/** Max marks plotted per series — keeps SVG small on big results. */
export const CAP = 200;

export type ChartType =
  | "bar"
  | "hbar"
  | "stacked"
  | "line"
  | "area"
  | "scatter"
  | "pie"
  | "donut";

export const CHART_TYPES: { type: ChartType; label: string; icon: string }[] = [
  { type: "bar", label: "Bar", icon: "▊" },
  { type: "hbar", label: "Horizontal bar", icon: "▬" },
  { type: "stacked", label: "Stacked bar", icon: "▤" },
  { type: "line", label: "Line", icon: "📈" },
  { type: "area", label: "Area", icon: "◺" },
  { type: "scatter", label: "Scatter", icon: "⁘" },
  { type: "pie", label: "Pie", icon: "◕" },
  { type: "donut", label: "Donut", icon: "◍" },
];

/** Chart types that plot one value per category (no multi-series). */
export const SINGLE_SERIES: ChartType[] = ["pie", "donut"];

export interface ChartConfig {
  id: string;
  type: ChartType;
  /** Column used for the category axis / slice label. */
  x: string;
  /** One or more numeric columns. Only the first is used by pie/donut. */
  y: string[];
  title?: string;
}

export function num(v: DbValue | undefined): number | null {
  if (!v) return null;
  if (v.t === "Int" || v.t === "UInt" || v.t === "Float") return v.v;
  if (v.t === "Decimal") {
    const n = parseFloat(v.v);
    return Number.isFinite(n) ? n : null;
  }
  if (v.t === "Bool") return v.v ? 1 : 0;
  return null;
}

/** Columns that hold a number in at least one row. */
export function numericColumns(result: QueryResult | null): string[] {
  if (!result) return [];
  return result.columns
    .filter((_, i) => result.rows.some((r) => num(r[i]) !== null))
    .map((c) => c.name);
}

export interface Series {
  name: string;
  values: number[];
}

export interface ChartData {
  labels: string[];
  series: Series[];
  truncated: boolean;
}

/** Project a result into labels + numeric series for the given config. */
export function buildData(result: QueryResult | null, cfg: ChartConfig): ChartData {
  if (!result) return { labels: [], series: [], truncated: false };
  const xIdx = result.columns.findIndex((c) => c.name === cfg.x);
  const yIdx = cfg.y
    .map((name) => ({ name, i: result.columns.findIndex((c) => c.name === name) }))
    .filter((e) => e.i >= 0);
  if (yIdx.length === 0) return { labels: [], series: [], truncated: false };

  const rows = result.rows.slice(0, CAP);
  const labels = rows.map((r, i) => (xIdx >= 0 ? displayValue(r[xIdx]) : String(i + 1)));
  const series = yIdx.map((e) => ({
    name: e.name,
    values: rows.map((r) => num(r[e.i]) ?? 0),
  }));
  return { labels, series, truncated: result.rows.length > CAP };
}

/** A sensible starting config for a fresh result. */
export function defaultConfig(result: QueryResult | null, id: string): ChartConfig {
  const numeric = numericColumns(result);
  const x =
    result?.columns.find((c) => !numeric.includes(c.name))?.name ?? result?.columns[0]?.name ?? "";
  return { id, type: "bar", x, y: numeric.slice(0, 1) };
}

/** Short axis labels: 12.3k, 4.5M — long numbers wreck a small chart. */
export function tickLabel(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(1)}B`;
  if (abs >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v * 100) / 100);
}
