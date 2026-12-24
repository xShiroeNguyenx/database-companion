import { create } from "zustand";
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
  /** Anthropic API key for AI SQL features (stored locally). */
  aiApiKey: string;
  /** Claude model id for AI features. */
  aiModel: string;
  /** Google Gemini API key (stored locally). */
  geminiApiKey: string;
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
  aiApiKey: "",
  aiModel: "claude-opus-4-8",
  geminiApiKey: "",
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

const STORAGE_KEY = "dbc.settings";

function load(): Settings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return { ...DEFAULTS, ...(JSON.parse(raw) as Partial<Settings>) };
  } catch {
    // Corrupt storage → fall back to defaults.
  }
  return DEFAULTS;
}

function persist(s: Settings) {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        batchSize: s.batchSize,
        editorFontSize: s.editorFontSize,
        confirmDialogs: s.confirmDialogs,
        theme: s.theme,
        aiProvider: s.aiProvider,
        aiApiKey: s.aiApiKey,
        aiModel: s.aiModel,
        geminiApiKey: s.geminiApiKey,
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
export function confirmAction(message: string): boolean {
  if (!useSettings.getState().confirmDialogs) return true;
  return confirm(message);
}
