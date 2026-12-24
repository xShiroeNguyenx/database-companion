// Keyboard shortcuts the user can change. Combos are stored as text such as
// "Ctrl+Shift+Enter"; an empty string switches a shortcut off.

export const SHORTCUTS = [
  { id: "run", label: "Run the selection or the whole script", keys: "Ctrl+Enter", scope: "editor" },
  { id: "runCurrent", label: "Run the statement under the cursor", keys: "Ctrl+Shift+Enter", scope: "editor" },
  { id: "format", label: "Format SQL", keys: "Ctrl+Shift+F", scope: "editor" },
  { id: "saveFile", label: "Save the script to a file", keys: "Ctrl+S", scope: "editor" },
  { id: "newQuery", label: "New query tab", keys: "Ctrl+T", scope: "app" },
  { id: "closeTab", label: "Close the tab", keys: "Ctrl+W", scope: "app" },
  { id: "nextTab", label: "Next tab", keys: "Ctrl+PageDown", scope: "app" },
  { id: "prevTab", label: "Previous tab", keys: "Ctrl+PageUp", scope: "app" },
  { id: "palette", label: "Command palette", keys: "Ctrl+K", scope: "app" },
  { id: "sqlLog", label: "Show or hide the SQL log", keys: "", scope: "app" },
] as const;

export type ShortcutId = (typeof SHORTCUTS)[number]["id"];
export type ShortcutMap = Partial<Record<ShortcutId, string>>;

export const keysOf = (custom: ShortcutMap, id: ShortcutId): string =>
  custom[id] ?? SHORTCUTS.find((s) => s.id === id)!.keys;

interface KeyLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

const NOT_KEYS = ["Control", "Shift", "Alt", "Meta", "AltGraph", "Dead", "Process", "Unidentified"];

/** The combo of a key press, or null while only modifiers are down. */
export function comboOf(e: KeyLike): string | null {
  if (NOT_KEYS.includes(e.key)) return null;
  let key = e.key;
  // With Alt or Shift the key can report another character than its label.
  const plain = /^(?:Key([A-Z])|Digit(\d))$/.exec(e.code ?? "");
  if (plain && (e.altKey || e.shiftKey)) key = plain[1] ?? plain[2];
  if (key === " ") key = "Space";
  if (key === "+") key = "Plus";
  if (key.length === 1) key = key.toUpperCase();
  return [
    ...(e.ctrlKey || e.metaKey ? ["Ctrl"] : []),
    ...(e.altKey ? ["Alt"] : []),
    ...(e.shiftKey ? ["Shift"] : []),
    key,
  ].join("+");
}

/** Why a combo cannot be used, else null. Plain typing must stay typing. */
export function comboProblem(combo: string): string | null {
  if (/^Ctrl\+[CVXAZY]$/.test(combo)) return "Reserved for copy, paste, select all and undo.";
  if (/^(Ctrl|Alt)\+/.test(combo) || /(^|\+)F\d{1,2}$/.test(combo)) return null;
  return "Use Ctrl, Alt or a function key.";
}

/** Other shortcuts on the same keys. */
export function conflictsOf(custom: ShortcutMap, id: ShortcutId): string[] {
  const keys = keysOf(custom, id);
  if (!keys) return [];
  return SHORTCUTS.filter((s) => s.id !== id && keysOf(custom, s.id) === keys).map((s) => s.label);
}

/** CodeMirror's spelling: `Mod-Shift-f`, null when switched off. */
export function editorKey(combo: string): string | null {
  if (!combo) return null;
  const parts = combo.split("+");
  let key = parts.pop()!;
  if (key.length === 1) key = key.toLowerCase();
  if (key === "Plus") key = "+";
  return [...parts.map((p) => (p === "Ctrl" ? "Mod" : p)), key].join("-");
}
