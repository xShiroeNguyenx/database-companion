import { create } from "zustand";
import { fetchText } from "../lib/fetchRows";
import { ipc } from "../lib/ipc";
import { objectSizesSql, parseObjectSizes, totalBytes } from "../lib/dbTools";
import type { Engine, Entity, EntityMeta, Namespace, NamespacePath } from "../types/db";

/** Cache key for a namespace. */
export function nsKey(profileId: string, ns: NamespacePath): string {
  return `${profileId}|${ns.database ?? ""}|${ns.schema ?? ""}`;
}

interface TreeStore {
  namespaces: Record<string, Namespace[]>; // by profileId
  entities: Record<string, Entity[]>; // by nsKey
  /** Schema cache feeding SQL autocomplete: profileId → table → columns. */
  schemaCache: Record<string, Record<string, string[]>>;
  expanded: Set<string>;
  /** Data + index bytes per table, by nsKey (absent when unknown). */
  sizes: Record<string, Record<string, number>>;

  loadNamespaces: (profileId: string) => Promise<Namespace[]>;
  loadEntities: (profileId: string, ns: NamespacePath) => Promise<Entity[]>;
  /** Best effort: tree decoration only, the overview tab reports errors. */
  loadSizes: (profileId: string, engine: Engine, ns: NamespacePath) => Promise<void>;
  cacheMeta: (profileId: string, table: string, meta: EntityMeta) => void;
  toggle: (key: string) => void;
  clearProfile: (profileId: string) => void;
}

export const useTree = create<TreeStore>((set, get) => ({
  namespaces: {},
  entities: {},
  schemaCache: {},
  expanded: new Set(),
  sizes: {},

  loadNamespaces: async (profileId) => {
    const list = await ipc.listNamespaces(profileId);
    set((s) => ({ namespaces: { ...s.namespaces, [profileId]: list } }));
    return list;
  },

  loadEntities: async (profileId, ns) => {
    const list = await ipc.listEntities(profileId, ns);
    set((s) => ({ entities: { ...s.entities, [nsKey(profileId, ns)]: list } }));
    return list;
  },

  loadSizes: async (profileId, engine, ns) => {
    if (engine !== "mysql" && engine !== "mariadb" && engine !== "postgres" && engine !== "sqlite") return;
    let rows: (string | null)[][];
    try {
      rows = await fetchText(profileId, objectSizesSql(engine, ns), { batch_size: 10000 });
    } catch {
      return; // e.g. SQLite built without dbstat — the tree simply shows no sizes
    }
    const map: Record<string, number> = {};
    for (const s of parseObjectSizes(rows)) {
      const b = totalBytes(s);
      if (b !== null) map[s.name] = b;
    }
    set((s) => ({ sizes: { ...s.sizes, [nsKey(profileId, ns)]: map } }));
  },

  cacheMeta: (profileId, table, meta) => {
    set((s) => ({
      schemaCache: {
        ...s.schemaCache,
        [profileId]: {
          ...(s.schemaCache[profileId] ?? {}),
          [table]: meta.columns.map((c) => c.name),
        },
      },
    }));
  },

  toggle: (key) => {
    const expanded = new Set(get().expanded);
    if (expanded.has(key)) {
      expanded.delete(key);
    } else {
      expanded.add(key);
    }
    set({ expanded });
  },

  clearProfile: (profileId) => {
    set((s) => {
      const namespaces = { ...s.namespaces };
      delete namespaces[profileId];
      const entities = Object.fromEntries(
        Object.entries(s.entities).filter(([k]) => !k.startsWith(`${profileId}|`)),
      );
      const schemaCache = { ...s.schemaCache };
      delete schemaCache[profileId];
      const sizes = Object.fromEntries(
        Object.entries(s.sizes).filter(([k]) => !k.startsWith(`${profileId}|`)),
      );
      return { namespaces, entities, schemaCache, sizes };
    });
  },
}));
