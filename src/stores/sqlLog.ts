import { create } from "zustand";
import { appendCapped, type SqlLogEntry } from "../lib/sqlLog";

interface SqlLogStore {
  entries: SqlLogEntry[];
  open: boolean;
  add: (e: Omit<SqlLogEntry, "id">) => void;
  clear: () => void;
  setOpen: (open: boolean) => void;
}

let nextId = 1;

/** In-memory only: the log can hold data values, so it is never written to disk. */
export const useSqlLog = create<SqlLogStore>((set) => ({
  entries: [],
  open: false,
  add: (e) => set((s) => ({ entries: appendCapped(s.entries, { ...e, id: nextId++ }) })),
  clear: () => set({ entries: [] }),
  setOpen: (open) => set({ open }),
}));

/**
 * Run `call`, recording `sql` with its duration and outcome. `rowsOf` reads
 * the row count from the result; `sqlOf` may replace the text with what the
 * backend reports it actually ran (row edits return their statements).
 */
export async function logged<T>(
  profileId: string | null,
  sql: string,
  call: () => Promise<T>,
  opts: { rowsOf?: (r: T) => number | undefined; sqlOf?: (r: T) => string } = {},
): Promise<T> {
  const at = Date.now();
  try {
    const r = await call();
    useSqlLog.getState().add({
      at,
      profileId,
      sql: opts.sqlOf ? opts.sqlOf(r) : sql,
      durationMs: Date.now() - at,
      ok: true,
      rows: opts.rowsOf?.(r),
    });
    return r;
  } catch (e) {
    const message =
      e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);
    useSqlLog.getState().add({ at, profileId, sql, durationMs: Date.now() - at, ok: false, error: message });
    throw e;
  }
}
