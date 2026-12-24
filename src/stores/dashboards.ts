import { create } from "zustand";
import type { ChartConfig } from "../components/chart/chartTypes";

const STORAGE_KEY = "dbc.dashboards";

type Boards = Record<string, ChartConfig[]>;

function load(): Boards {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? (parsed as Boards) : {};
  } catch {
    return {};
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function persist(boards: Boards) {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(boards));
    } catch {
      // Ignore quota / disabled storage.
    }
  }, 300);
}

let counter = 0;
export const newChartId = () => `c${Date.now().toString(36)}${(counter++).toString(36)}`;

interface DashboardStore {
  /** Chart cards per query tab, restored with the workspace. */
  byTab: Boards;
  add: (tabId: string, cfg: ChartConfig) => void;
  update: (tabId: string, id: string, patch: Partial<ChartConfig>) => void;
  remove: (tabId: string, id: string) => void;
}

export const useDashboards = create<DashboardStore>((set) => ({
  byTab: load(),

  add: (tabId, cfg) =>
    set((s) => {
      const byTab = { ...s.byTab, [tabId]: [...(s.byTab[tabId] ?? []), cfg] };
      persist(byTab);
      return { byTab };
    }),

  update: (tabId, id, patch) =>
    set((s) => {
      const byTab = {
        ...s.byTab,
        [tabId]: (s.byTab[tabId] ?? []).map((c) => (c.id === id ? { ...c, ...patch } : c)),
      };
      persist(byTab);
      return { byTab };
    }),

  remove: (tabId, id) =>
    set((s) => {
      const byTab = { ...s.byTab, [tabId]: (s.byTab[tabId] ?? []).filter((c) => c.id !== id) };
      persist(byTab);
      return { byTab };
    }),
}));
