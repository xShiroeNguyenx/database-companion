import { create } from "zustand";
import { ipc } from "../lib/ipc";
import type {
  Engine,
  PluginCommand,
  PluginFormatter,
  PluginManifest,
  PluginScope,
  PluginSnippet,
} from "../types/db";

const DISABLED_KEY = "dbc.plugins.disabled";

function loadDisabled(): string[] {
  try {
    const raw = localStorage.getItem(DISABLED_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function persistDisabled(ids: string[]) {
  try {
    localStorage.setItem(DISABLED_KEY, JSON.stringify(ids));
  } catch {
    // Ignore quota / disabled storage.
  }
}

interface PluginsStore {
  items: PluginManifest[];
  /** Ids the user switched off; the manifest stays on disk. */
  disabled: string[];
  loaded: boolean;
  error: string | null;

  reload: () => Promise<void>;
  install: (path: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  setEnabled: (id: string, enabled: boolean) => void;
}

export const usePlugins = create<PluginsStore>((set, get) => ({
  items: [],
  disabled: loadDisabled(),
  loaded: false,
  error: null,

  reload: async () => {
    try {
      set({ items: await ipc.pluginsList(), loaded: true, error: null });
    } catch (e) {
      set({ loaded: true, error: String((e as { message?: string })?.message ?? e) });
    }
  },

  install: async (path) => {
    set({ items: await ipc.pluginInstall(path), error: null });
  },

  remove: async (id) => {
    set({ items: await ipc.pluginRemove(id), error: null });
  },

  setEnabled: (id, enabled) => {
    const disabled = enabled
      ? get().disabled.filter((d) => d !== id)
      : [...new Set([...get().disabled, id])];
    persistDisabled(disabled);
    set({ disabled });
  },
}));

/** Plugins that are enabled and apply to `engine` (undefined ⇒ any engine). */
export function activePlugins(engine?: Engine): PluginManifest[] {
  const { items, disabled } = usePlugins.getState();
  return items.filter(
    (p) =>
      !disabled.includes(p.id) &&
      (!engine || p.engines.length === 0 || p.engines.includes(engine)),
  );
}

/** Snippets contributed by active plugins, prefixed with the plugin name. */
export function pluginSnippets(engine?: Engine): PluginSnippet[] {
  return activePlugins(engine).flatMap((p) =>
    p.snippets.map((s) => ({ name: `${p.name} · ${s.name}`, sql: s.sql })),
  );
}

/** Context-menu commands for one scope, respecting per-command engine filters. */
export function pluginCommands(scope: PluginScope, engine: Engine): PluginCommand[] {
  return activePlugins(engine).flatMap((p) =>
    p.commands.filter(
      (c) => c.scope === scope && (c.engines.length === 0 || c.engines.includes(engine)),
    ),
  );
}

/** Every formatter rule from active plugins, in plugin order. */
export function pluginFormatters(engine?: Engine): PluginFormatter[] {
  return activePlugins(engine).flatMap((p) => p.formatters);
}

export interface CommandContext {
  engine: Engine;
  database?: string | null;
  schema?: string | null;
  table?: string;
}

const quote = (engine: Engine, s: string) =>
  engine === "mysql" || engine === "mariadb"
    ? `\`${s.replace(/`/g, "``")}\``
    : `"${s.replace(/"/g, '""')}"`;

/**
 * Substitute `{{table}}`, `{{qtable}}`, `{{db}}`, `{{schema}}` and `{{fqtn}}`
 * in a plugin command. Identifiers are quoted per dialect, so a table named
 * `order` or `my table` still produces valid SQL.
 */
export function renderCommandSql(sql: string, ctx: CommandContext): string {
  const table = ctx.table ?? "";
  const q = (s: string) => (s ? quote(ctx.engine, s) : "");
  const parts = [
    ctx.engine === "postgres" ? ctx.schema : ctx.database,
    table,
  ].filter((s): s is string => !!s);
  const fqtn = parts.map(q).join(".");
  return sql
    .replace(/\{\{\s*fqtn\s*\}\}/g, fqtn || q(table))
    .replace(/\{\{\s*qtable\s*\}\}/g, q(table))
    .replace(/\{\{\s*table\s*\}\}/g, table)
    .replace(/\{\{\s*db\s*\}\}/g, ctx.database ?? "")
    .replace(/\{\{\s*schema\s*\}\}/g, ctx.schema ?? "");
}
