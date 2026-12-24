import { create } from "zustand";

/** A pinned table/view/collection, addressable across sessions. */
export interface FavTable {
  profileId: string;
  db: string | null;
  schema: string | null;
  name: string;
  kind: string;
}

export function favKey(f: {
  profileId: string;
  db: string | null;
  schema: string | null;
  name: string;
}): string {
  return `${f.profileId}|${f.db ?? ""}|${f.schema ?? ""}|${f.name}`;
}

const STORAGE_KEY = "dbc.favorites";

function load(): FavTable[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const arr = JSON.parse(raw) as FavTable[];
      if (Array.isArray(arr)) return arr;
    }
  } catch {
    // Corrupt storage → empty.
  }
  return [];
}

function persist(items: FavTable[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Ignore quota / disabled storage.
  }
}

interface FavoritesStore {
  items: FavTable[];
  toggle: (fav: FavTable) => void;
  isPinned: (key: string) => boolean;
}

export const useFavorites = create<FavoritesStore>((set, get) => ({
  items: load(),

  toggle: (fav) =>
    set((s) => {
      const key = favKey(fav);
      const exists = s.items.some((f) => favKey(f) === key);
      const items = exists ? s.items.filter((f) => favKey(f) !== key) : [...s.items, fav];
      persist(items);
      return { items };
    }),

  isPinned: (key) => get().items.some((f) => favKey(f) === key),
}));
