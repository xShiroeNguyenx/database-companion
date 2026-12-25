import { create } from "zustand";
import type { EntityPath, NamespacePath, TableDef } from "../types/db";
import { activeAfterClose } from "../lib/tabs";
import { useConnections } from "./connections";
import { confirmLoss, releaseTx, unsavedInTabs } from "./transactions";

export type TabKind =
  | "welcome"
  | "query"
  | "table"
  | "mongo"
  | "redis"
  | "designer"
  | "erd"
  | "history"
  | "definition"
  | "monitor"
  | "sync"
  | "users"
  | "compare"
  | "plan"
  | "dashboard"
  /** find text in every table of a namespace */
  | "search"
  /** object sizes and table statistics of a namespace */
  | "overview";

export interface TabPayload {
  /** query tab */
  sql?: string;
  namespace?: NamespacePath;
  /** table / mongo / definition tab */
  entity?: EntityPath;
  /** designer tab */
  tableDef?: TableDef | null;
  /** redis tab */
  redisDb?: number;
  /** definition tab: object kind (table/view/procedure/function/trigger/event) */
  objectKind?: string;
  /** table tab: WHERE filter to open with (foreign-key navigation) */
  initialWhere?: string;
  /** query tab: runs stay in a transaction until Commit or Rollback */
  manualCommit?: boolean;
}

export interface Tab {
  id: string;
  kind: TabKind;
  title: string;
  profileId: string | null;
  payload: TabPayload;
}

interface TabsStore {
  tabs: Tab[];
  activeId: string | null;
  open: (tab: Omit<Tab, "id"> & { id?: string }) => string;
  close: (id: string) => void;
  closeMany: (ids: string[]) => void;
  /** Activate the tab `delta` places along, wrapping around. */
  step: (delta: number) => void;
  setActive: (id: string) => void;
  update: (id: string, patch: Partial<TabPayload>) => void;
  rename: (id: string, title: string) => void;
}

const STORAGE_KEY = "dbc.workspace";

const welcomeTab: Tab = {
  id: "welcome",
  kind: "welcome",
  title: "Welcome",
  profileId: null,
  payload: {},
};

interface Persisted {
  tabs: Tab[];
  activeId: string | null;
}

/** Restore the last workspace (tabs + active id), minus any live results. */
function loadWorkspace(): Persisted {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Persisted;
      if (Array.isArray(p.tabs) && p.tabs.length > 0) return p;
    }
  } catch {
    // Corrupt storage → fresh workspace.
  }
  return { tabs: [welcomeTab], activeId: "welcome" };
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleSave(tabs: Tab[], activeId: string | null) {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ tabs, activeId }));
    } catch {
      // Ignore quota / disabled storage.
    }
  }, 400);
}

const initial = loadWorkspace();

// Continue id numbering past the highest restored `tab-N` to avoid collisions.
let counter = initial.tabs.reduce((max, t) => {
  const m = /^tab-(\d+)$/.exec(t.id);
  return m ? Math.max(max, Number(m[1])) : max;
}, 0);

export const useTabs = create<TabsStore>((set, get) => ({
  tabs: initial.tabs,
  activeId: initial.activeId,

  open: (tab) => {
    const id = tab.id ?? `tab-${++counter}`;
    const existing = get().tabs.find((t) => t.id === id);
    if (!existing) {
      set((s) => ({ tabs: [...s.tabs, { ...tab, id }], activeId: id }));
    } else {
      set({ activeId: id });
    }
    return id;
  },

  close: (id) => get().closeMany([id]),

  closeMany: (ids) => {
    const closed = new Set(ids);
    const pending = unsavedInTabs(closed);
    const close = () => {
      ids.forEach(releaseTx);
      set((s) => ({
        tabs: s.tabs.filter((t) => !closed.has(t.id)),
        activeId: activeAfterClose(s.tabs.map((t) => t.id), s.activeId, closed),
      }));
    };
    if (pending === 0) close();
    else void confirmLoss(pending).then((ok) => ok && close());
  },

  step: (delta) =>
    set((s) => {
      const n = s.tabs.length;
      if (n === 0) return s;
      const at = s.tabs.findIndex((t) => t.id === s.activeId);
      return { activeId: s.tabs[(at + delta + n) % n].id };
    }),

  setActive: (id) => set({ activeId: id }),

  update: (id, patch) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === id ? { ...t, payload: { ...t.payload, ...patch } } : t)),
    })),

  rename: (id, title) =>
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, title } : t)) })),
}));

/**
 * Open a SQL editor tab. Without `profileId` it uses the connection of the
 * active tab, else the first live one. The namespace of the active tab is
 * inherited so "New query" from a table lands in that table's database.
 */
export function openQueryTab(profileId?: string | null): string | null {
  const ts = useTabs.getState();
  const cs = useConnections.getState();
  const active = ts.tabs.find((t) => t.id === ts.activeId);
  const id =
    profileId ??
    active?.profileId ??
    cs.profiles.find((p) => cs.states[p.id]?.connected)?.id ??
    null;
  if (!id) return null;
  const profile = cs.profiles.find((p) => p.id === id);
  const namespace =
    active?.profileId === id
      ? (active?.payload.namespace ?? active?.payload.entity?.namespace)
      : undefined;
  return ts.open({
    kind: "query",
    title: `Query · ${profile?.name ?? ""}`,
    profileId: id,
    payload: { sql: "", namespace },
  });
}

// Persist the workspace (debounced) whenever tabs or the active id change.
useTabs.subscribe((state) => scheduleSave(state.tabs, state.activeId));
