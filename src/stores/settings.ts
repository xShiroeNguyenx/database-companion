import { create } from "zustand";
import { askYesNo } from "./confirm";
import { keysOf, type ShortcutId, type ShortcutMap } from "../lib/shortcuts";

export type ThemeMode = "dark" | "light";
export type AiProvider = "claude" | "gemini";

/** User-tunable preferences, persisted to localStorage. */
export interface Settings {
  /** Rows fetched per page (execute_query / fetch_more). */
  batchSize: number;
  /** Editor / definition / mongo CodeMirror font size in px. */
  editorFontSize: number;
  /** Ask for confirmation before destructive actions (drop/truncate/delete). */
  confirmDialogs: boolean;
  /** Colour theme. */
  theme: ThemeMode;
  /** Which AI backend to use for SQL features. */
  aiProvider: AiProvider;
  /** Claude model id for AI features. */
  aiModel: string;
  /** Gemini model id. */
  geminiModel: string;
  /** Wrap long lines in the SQL editor. */
  wordWrap: boolean;
  /** Also write the SQL log to daily files in the app's data folder. */
  logToFile: boolean;
  /** Days the log files are kept. */
  logKeepDays: number;
  /** Query tab: end a script at the first statement that fails. */
  stopOnError: boolean;
  /** Query tab: ask for the values of `:name` parameters. */
  askParams: boolean;
  /** Reopen tables with their last filter, order and hidden columns. */
  rememberViews: boolean;
  /** Look for a new version once a day and say so in the status bar. */
  autoUpdateCheck: boolean;
  /** Keyboard shortcuts that differ from the defaults. */
  shortcuts: ShortcutMap;
}

const DEFAULTS: Settings = {
  batchSize: 500,
  editorFontSize: 13,
  confirmDialogs: true,
  theme: "dark",
  aiProvider: "claude",
  aiModel: "claude-opus-4-8",
  geminiModel: "gemini-2.5-flash",
  wordWrap: false,
  logToFile: false,
  logKeepDays: 30,
  stopOnError: true,
  askParams: true,
  rememberViews: true,
  autoUpdateCheck: true,
  shortcuts: {},
};

export const SETTINGS_KEY = "dbc.settings";

const OLD_KEY_FIELDS = ["aiApiKey", "geminiApiKey"];

/** Old keys that are not in the credential store yet must survive a change of settings. */
function oldKeys(): Record<string, unknown> {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Record<string, unknown>;
    return Object.fromEntries(OLD_KEY_FIELDS.filter((f) => raw[f]).map((f) => [f, raw[f]]));
  } catch {
    return {};
  }
}

function load(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const s = { ...DEFAULTS, ...(JSON.parse(raw) as Partial<Settings>) };
      // Keys of older versions: `aiKeys.ts` moves them, nothing else needs them.
      for (const field of OLD_KEY_FIELDS) delete (s as unknown as Record<string, unknown>)[field];
      return s;
    }
  } catch {
    // Corrupt storage → fall back to defaults.
  }
  return DEFAULTS;
}

function persist(s: Settings) {
  try {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        ...oldKeys(),
        batchSize: s.batchSize,
        editorFontSize: s.editorFontSize,
        confirmDialogs: s.confirmDialogs,
        theme: s.theme,
        aiProvider: s.aiProvider,
        aiModel: s.aiModel,
        geminiModel: s.geminiModel,
        wordWrap: s.wordWrap,
        logToFile: s.logToFile,
        logKeepDays: s.logKeepDays,
        stopOnError: s.stopOnError,
        askParams: s.askParams,
        rememberViews: s.rememberViews,
        autoUpdateCheck: s.autoUpdateCheck,
        shortcuts: s.shortcuts,
      }),
    );
  } catch {
    // Ignore quota / disabled storage.
  }
}

interface SettingsStore extends Settings {
  /** Settings dialog visibility (UI state — not persisted). */
  dialogOpen: boolean;
  /** Section the dialog opens on. */
  dialogSection: "general" | "updates";
  setDialogOpen: (open: boolean, section?: "general" | "updates") => void;
  update: (patch: Partial<Settings>) => void;
  reset: () => void;
}

export const useSettings = create<SettingsStore>((set) => ({
  ...load(),
  dialogOpen: false,
  dialogSection: "general",

  setDialogOpen: (open, section = "general") => set({ dialogOpen: open, dialogSection: section }),

  update: (patch) =>
    set((s) => {
      const next = { ...s, ...patch };
      persist(next);
      return next;
    }),

  reset: () =>
    set(() => {
      persist(DEFAULTS);
      return { ...DEFAULTS };
    }),
}));

/** The keys of a shortcut now, for labels and tooltips: ` (Ctrl+T)`, or nothing when it is off. */
export function useKeyHint(id: ShortcutId): string {
  const keys = useSettings((s) => keysOf(s.shortcuts, id));
  return keys ? ` (${keys})` : "";
}

/**
 * Confirm a destructive action, honouring the "confirm dialogs" setting.
 * When confirmations are disabled the action proceeds silently.
 */
export async function confirmAction(message: string): Promise<boolean> {
  return !useSettings.getState().confirmDialogs || askYesNo(message);
}
