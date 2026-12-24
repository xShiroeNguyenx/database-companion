import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { appendCapped, clipSql, logToScript, maskSecrets, type SqlLogEntry } from "../lib/sqlLog";
import { useConnections } from "./connections";
import { useSettings } from "./settings";

interface SqlLogStore {
  entries: SqlLogEntry[];
  open: boolean;
  /** Why the log file could not be written, while that lasts. */
  fileError: string | null;
  add: (e: Omit<SqlLogEntry, "id">) => void;
  clear: () => void;
  setOpen: (open: boolean) => void;
}

let nextId = 1;

/** Kept in memory; it can hold data values, so it goes to disk only when the user asks for that. */
export const useSqlLog = create<SqlLogStore>((set) => ({
  entries: [],
  open: false,
  fileError: null,
  add: (e) => {
    const entry = { ...e, sql: clipSql(e.sql), id: nextId++ };
    set((s) => ({ entries: appendCapped(s.entries, entry) }));
    if (useSettings.getState().logToFile) {
      pending = appendCapped(pending, entry);
      timer ??= setTimeout(() => void writeFile(), 2000);
    }
  },
  clear: () => set({ entries: [] }),
  setOpen: (open) => set({ open }),
}));

// ---- Log file: entries are collected and written every two seconds ----------------

let pending: SqlLogEntry[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

async function writeFile() {
  timer = null;
  const batch = pending;
  pending = [];
  if (batch.length === 0) return;
  const { profiles } = useConnections.getState();
  const text = logToScript(
    batch.map((e) => ({ ...e, sql: maskSecrets(e.sql) })),
    (id) => profiles.find((p) => p.id === id)?.name ?? "-",
  );
  try {
    await invoke("append_sql_log", { text: `${text}\n\n`, keepDays: useSettings.getState().logKeepDays });
    useSqlLog.setState({ fileError: null });
  } catch (e) {
    // Kept for the next write; the panel says that the file is behind.
    pending = [...batch, ...pending].slice(-1000);
    const message = (e as { message?: string })?.message ?? String(e);
    useSqlLog.setState({ fileError: message });
  }
}

if (typeof window !== "undefined") window.addEventListener("beforeunload", () => void writeFile());

/**
 * Run `call`, recording `sql` with its duration and outcome. `rowsOf` reads
 * the row count from the result; `sqlOf` may replace the text with what the
 * backend reports it actually ran (row edits return their statements), and
 * `errorOf` finds failures in a call that itself succeeded.
 */
export async function logged<T>(
  profileId: string | null,
  sql: string,
  call: () => Promise<T>,
  opts: { rowsOf?: (r: T) => number | undefined; sqlOf?: (r: T) => string; errorOf?: (r: T) => string | undefined } = {},
): Promise<T> {
  const at = Date.now();
  try {
    const r = await call();
    const error = opts.errorOf?.(r) || undefined;
    useSqlLog.getState().add({
      at,
      profileId,
      sql: opts.sqlOf ? opts.sqlOf(r) : sql,
      durationMs: Date.now() - at,
      ok: !error,
      error,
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
