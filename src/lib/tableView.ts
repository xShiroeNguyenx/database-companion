// How a table was last looked at (filter, order, hidden columns), kept per
// table so the next time it opens the same way.

import type { EntityPath } from "../types/db";
import type { SortKey } from "./gridSort";

export interface TableView {
  where: string;
  orderBy: string;
  sorts: SortKey[];
  colFilters: Record<string, string>;
  hidden: string[];
}

export type StoredViews = Record<string, TableView & { at: number }>;

export const EMPTY_VIEW: TableView = { where: "", orderBy: "", sorts: [], colFilters: {}, hidden: [] };

/** Only the most recent ones are kept. */
export const MAX_VIEWS = 300;

export const viewKey = (profileId: string, e: EntityPath): string =>
  JSON.stringify([profileId, e.namespace.database ?? "", e.namespace.schema ?? "", e.name]);

const text = (v: unknown) => (typeof v === "string" ? v : "");
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Stored text → views; whatever is not in the expected shape is left out. */
export function parseViews(raw: string | null): StoredViews {
  let data: unknown;
  try {
    data = JSON.parse(raw ?? "{}");
  } catch {
    return {};
  }
  const out: StoredViews = {};
  if (!isObject(data)) return out;
  for (const [key, v] of Object.entries(data)) {
    if (!isObject(v)) continue;
    out[key] = {
      where: text(v.where),
      orderBy: text(v.orderBy),
      sorts: (Array.isArray(v.sorts) ? v.sorts : []).filter(
        (s): s is SortKey => isObject(s) && typeof s.column === "string" && (s.dir === "asc" || s.dir === "desc"),
      ),
      colFilters: Object.fromEntries(
        Object.entries(isObject(v.colFilters) ? v.colFilters : {}).filter((e): e is [string, string] => typeof e[1] === "string"),
      ),
      hidden: (Array.isArray(v.hidden) ? v.hidden : []).filter((h): h is string => typeof h === "string"),
      at: typeof v.at === "number" ? v.at : 0,
    };
  }
  return out;
}

export function hasFilter(v: TableView): boolean {
  return v.where.trim() !== "" || Object.values(v.colFilters).some((f) => f.trim() !== "");
}

export function isEmptyView(v: TableView): boolean {
  return !hasFilter(v) && !v.orderBy.trim() && v.sorts.length === 0 && v.hidden.length === 0;
}

/** Store a view; an empty one is forgotten, and so are the oldest past the limit. */
export function putView(all: StoredViews, key: string, view: TableView, now: number, max = MAX_VIEWS): StoredViews {
  const next = { ...all };
  delete next[key];
  if (!isEmptyView(view)) next[key] = { ...view, at: now };
  return Object.fromEntries(
    Object.entries(next)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, max),
  );
}

export function withoutProfile(all: StoredViews, profileId: string): StoredViews {
  const prefix = `[${JSON.stringify(profileId)},`;
  return Object.fromEntries(Object.entries(all).filter(([k]) => !k.startsWith(prefix)));
}

/** Leave out columns the table no longer has: sorting by one would fail. */
export function fitView(v: TableView, columns: string[]): TableView {
  const has = new Set(columns);
  return {
    ...v,
    sorts: v.sorts.filter((s) => has.has(s.column)),
    colFilters: Object.fromEntries(Object.entries(v.colFilters).filter(([c]) => has.has(c))),
    hidden: v.hidden.filter((c) => has.has(c)),
  };
}
