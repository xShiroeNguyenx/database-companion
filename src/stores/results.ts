import { create } from "zustand";
import { ipc } from "../lib/ipc";
import { useSettings } from "./settings";
import type { DbValue, QueryResult } from "../types/db";
import { errorMessage, isCancelled } from "../types/db";

/** Pending (unsaved) grid edits for one tab. */
export interface PendingEdits {
  /** rowIndex → column → new value */
  updates: Record<number, Record<string, DbValue>>;
  /** rows queued for DELETE */
  deletes: number[];
  /** brand-new rows (column → value) */
  inserts: Record<string, DbValue>[];
}

export const emptyEdits = (): PendingEdits => ({ updates: {}, deletes: [], inserts: [] });

export function editCount(e: PendingEdits): number {
  return Object.keys(e.updates).length + e.deletes.length + e.inserts.length;
}

interface ResultState {
  result: QueryResult | null;
  loading: boolean;
  error: string | null;
  /** The last run was stopped by the user. */
  stopped?: boolean;
  /** Id to pass to `cancelQuery` while loading. */
  queryId?: string | null;
  edits: PendingEdits;
}

interface ResultsStore {
  byTab: Record<string, ResultState>;

  /** `queryId` makes the run stoppable. */
  setLoading: (tabId: string, queryId?: string) => void;
  setResult: (tabId: string, result: QueryResult) => void;
  setError: (tabId: string, error: string) => void;
  /** A rejected query: a stop by the user is shown as such, anything else as an error. */
  setFailure: (tabId: string, e: unknown) => void;
  appendRows: (tabId: string, rows: DbValue[][], hasMore: boolean) => void;
  loadMore: (tabId: string) => Promise<void>;
  setEdits: (tabId: string, edits: PendingEdits) => void;
  clear: (tabId: string) => void;
}

const empty: ResultState = { result: null, loading: false, error: null, edits: emptyEdits() };

export const useResults = create<ResultsStore>((set, get) => ({
  byTab: {},

  setLoading: (tabId, queryId) =>
    set((s) => ({
      byTab: {
        ...s.byTab,
        [tabId]: {
          ...(s.byTab[tabId] ?? empty),
          loading: true,
          error: null,
          stopped: false,
          queryId: queryId ?? null,
        },
      },
    })),

  setResult: (tabId, result) =>
    set((s) => ({
      byTab: {
        ...s.byTab,
        [tabId]: { result, loading: false, error: null, edits: emptyEdits() },
      },
    })),

  setError: (tabId, error) =>
    set((s) => ({
      byTab: { ...s.byTab, [tabId]: { ...(s.byTab[tabId] ?? empty), loading: false, error } },
    })),

  setFailure: (tabId, e) => {
    if (!isCancelled(e)) return get().setError(tabId, errorMessage(e));
    set((s) => ({
      byTab: {
        ...s.byTab,
        [tabId]: { ...(s.byTab[tabId] ?? empty), loading: false, error: null, stopped: true },
      },
    }));
  },

  appendRows: (tabId, rows, hasMore) =>
    set((s) => {
      const cur = s.byTab[tabId];
      if (!cur?.result) return s;
      return {
        byTab: {
          ...s.byTab,
          [tabId]: {
            ...cur,
            result: {
              ...cur.result,
              rows: [...cur.result.rows, ...rows],
              has_more: hasMore,
              session_id: hasMore ? cur.result.session_id : null,
            },
          },
        },
      };
    }),

  loadMore: async (tabId) => {
    const cur = get().byTab[tabId];
    const sid = cur?.result?.session_id;
    if (!sid || !cur.result?.has_more || cur.loading) return;
    try {
      const page = await ipc.fetchMore(sid, useSettings.getState().batchSize);
      get().appendRows(tabId, page.rows, page.has_more);
    } catch (e) {
      get().setError(tabId, errorMessage(e));
    }
  },

  setEdits: (tabId, edits) =>
    set((s) => ({ byTab: { ...s.byTab, [tabId]: { ...(s.byTab[tabId] ?? empty), edits } } })),

  clear: (tabId) =>
    set((s) => {
      const cur = s.byTab[tabId];
      const sid = cur?.result?.session_id;
      if (sid) void ipc.closeSession(sid);
      const byTab = { ...s.byTab };
      delete byTab[tabId];
      return { byTab };
    }),
}));
