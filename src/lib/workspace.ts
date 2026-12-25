/**
 * Workspace sync: everything the app keeps in localStorage, bundled into one
 * JSON file so a workspace can move between machines or be shared with a
 * teammate. API keys are deliberately left out — they are personal.
 */

export const WORKSPACE_KIND = "database-companion/workspace";

/** localStorage keys that make up a workspace, in restore order. */
const KEYS = [
  "dbc.workspace",
  "dbc.favorites",
  "dbc.snippets",
  "dbc.schedules",
  "dbc.dashboards",
  "dbc.settings",
  "dbc.plugins.disabled",
] as const;

/** Fields where older versions kept API keys, until `aiKeys.ts` has moved them. */
const PRIVATE_SETTINGS = ["aiApiKey", "geminiApiKey"] as const;

export interface WorkspaceBundle {
  kind: string;
  version: number;
  exported_at: string;
  data: Record<string, unknown>;
}

function readKey(key: string): unknown {
  const raw = localStorage.getItem(key);
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** Snapshot the workspace, minus AI keys. */
export function exportWorkspace(): WorkspaceBundle {
  const data: Record<string, unknown> = {};
  for (const key of KEYS) {
    const value = readKey(key);
    if (value === undefined) continue;
    if (key === "dbc.settings" && value && typeof value === "object") {
      const copy = { ...(value as Record<string, unknown>) };
      for (const field of PRIVATE_SETTINGS) delete copy[field];
      data[key] = copy;
    } else {
      data[key] = value;
    }
  }
  return {
    kind: WORKSPACE_KIND,
    version: 1,
    exported_at: new Date().toISOString(),
    data,
  };
}

export interface ImportSummary {
  restored: string[];
  skipped: string[];
}

/**
 * Restore a bundle into localStorage. Nothing in the running stores is patched
 * in place — the caller reloads the window, which is both simpler and safer
 * than trying to re-hydrate a dozen zustand stores mid-session.
 *
 * `keepSettings` leaves local preferences (theme, batch size) alone
 * and restores only the tabs/favorites/snippets side of the workspace.
 */
export function importWorkspace(text: string, keepSettings: boolean): ImportSummary {
  let bundle: WorkspaceBundle;
  try {
    bundle = JSON.parse(text) as WorkspaceBundle;
  } catch (e) {
    throw new Error(`Not a workspace file: ${String(e)}`);
  }
  if (bundle?.kind !== WORKSPACE_KIND) {
    throw new Error(`Not a workspace file (kind = '${bundle?.kind ?? "?"}').`);
  }
  if (bundle.version > 1) {
    throw new Error(`Workspace version ${bundle.version} is newer than this app understands.`);
  }

  const restored: string[] = [];
  const skipped: string[] = [];
  for (const key of KEYS) {
    const value = bundle.data?.[key];
    if (value === undefined) {
      skipped.push(key);
      continue;
    }
    if (key === "dbc.settings" && keepSettings) {
      skipped.push(key);
      continue;
    }
    if (key === "dbc.settings") {
      // Never let an imported file wipe the local AI keys.
      const local = (readKey(key) as Record<string, unknown> | undefined) ?? {};
      const merged = { ...(value as Record<string, unknown>) };
      for (const field of PRIVATE_SETTINGS) {
        delete merged[field];
        if (local[field]) merged[field] = local[field];
      }
      localStorage.setItem(key, JSON.stringify(merged));
    } else {
      localStorage.setItem(key, JSON.stringify(value));
    }
    restored.push(key);
  }
  return { restored, skipped };
}
