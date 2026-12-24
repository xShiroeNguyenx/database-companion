// Multi-column sort state for result grids: click a header to sort by it,
// Shift+click to add it as the next sort key.

import type { Engine } from "../types/db";
import { quoteIdent } from "./sqlLiteral";

export interface SortKey {
  column: string;
  dir: "asc" | "desc";
}

/**
 * Next sort keys after a header click.
 *
 * - Plain click: sort by this column alone, cycling asc → desc → unsorted.
 * - Additive (Shift) click: append the column as asc, or cycle it in place
 *   (asc → desc → removed) while keeping the other keys.
 */
export function toggleSort(sorts: SortKey[], column: string, additive: boolean): SortKey[] {
  const idx = sorts.findIndex((s) => s.column === column);
  if (additive) {
    if (idx < 0) return [...sorts, { column, dir: "asc" }];
    if (sorts[idx].dir === "asc") {
      return sorts.map((s, i) => (i === idx ? { column, dir: "desc" } : s));
    }
    return sorts.filter((_, i) => i !== idx);
  }
  if (sorts.length === 1 && idx === 0) {
    return sorts[0].dir === "asc" ? [{ column, dir: "desc" }] : [];
  }
  return [{ column, dir: "asc" }];
}

export function orderByClause(engine: Engine, sorts: SortKey[]): string {
  return sorts
    .map((s) => `${quoteIdent(engine, s.column)} ${s.dir === "asc" ? "ASC" : "DESC"}`)
    .join(", ");
}

/** Header suffix: ▲/▼, numbered when more than one key is active. */
export function sortIndicator(sorts: SortKey[], column: string): string {
  const idx = sorts.findIndex((s) => s.column === column);
  if (idx < 0) return "";
  const arrow = sorts[idx].dir === "asc" ? "▲" : "▼";
  return sorts.length > 1 ? `  ${arrow}${idx + 1}` : `  ${arrow}`;
}
