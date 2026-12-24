import { create } from "zustand";
import type { NamespacePath } from "../types/db";

/** A recurring in-app backup (dump) job. Runs only while the app is open. */
export interface Schedule {
  id: string;
  name: string;
  profileId: string;
  namespace: NamespacePath;
  /** Destination directory for the timestamped .sql dumps. */
  dir: string;
  intervalMinutes: number;
  /** epoch ms of the last run (null = never). */
  lastRun: number | null;
  lastStatus: string | null;
  enabled: boolean;
}

const STORAGE_KEY = "dbc.schedules";

function load(): Schedule[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const arr = JSON.parse(raw) as Schedule[];
      if (Array.isArray(arr)) return arr;
    }
  } catch {
    // Corrupt storage → empty.
  }
  return [];
}

function persist(items: Schedule[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Ignore quota / disabled storage.
  }
}

interface SchedulesStore {
  items: Schedule[];
  /** Dialog visibility (UI state — not persisted). */
  dialogOpen: boolean;
  setDialogOpen: (open: boolean) => void;
  add: (s: Omit<Schedule, "id" | "lastRun" | "lastStatus">) => void;
  remove: (id: string) => void;
  toggle: (id: string) => void;
  markRun: (id: string, status: string, at: number) => void;
}

export const useSchedules = create<SchedulesStore>((set) => ({
  items: load(),
  dialogOpen: false,

  setDialogOpen: (open) => set({ dialogOpen: open }),

  add: (s) =>
    set((state) => {
      const items = [
        ...state.items,
        { ...s, id: crypto.randomUUID(), lastRun: null, lastStatus: null },
      ];
      persist(items);
      return { items };
    }),

  remove: (id) =>
    set((state) => {
      const items = state.items.filter((s) => s.id !== id);
      persist(items);
      return { items };
    }),

  toggle: (id) =>
    set((state) => {
      const items = state.items.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s));
      persist(items);
      return { items };
    }),

  markRun: (id, status, at) =>
    set((state) => {
      const items = state.items.map((s) =>
        s.id === id ? { ...s, lastRun: at, lastStatus: status } : s,
      );
      persist(items);
      return { items };
    }),
}));
