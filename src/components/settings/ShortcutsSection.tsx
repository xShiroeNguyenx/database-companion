import { useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { ipc } from "../../lib/ipc";
import { comboOf, comboProblem, conflictsOf, keysOf, SHORTCUTS, type ShortcutId } from "../../lib/shortcuts";
import { useSettings } from "../../stores/settings";
import { errorMessage } from "../../types/db";
import { btn, inputCls } from "../ui";

/** Click a field and press the new keys. */
export function ShortcutsSection() {
  const shortcuts = useSettings((s) => s.shortcuts);
  const update = useSettings((s) => s.update);
  const [problem, setProblem] = useState<{ id: ShortcutId; text: string } | null>(null);

  const set = (id: ShortcutId, keys: string | undefined) => {
    const next = { ...shortcuts };
    const standard = SHORTCUTS.find((s) => s.id === id)!.keys;
    if (keys === undefined || keys === standard) delete next[id];
    else next[id] = keys;
    update({ shortcuts: next });
    setProblem(null);
  };

  return (
    <div>
      <p className="mb-2 text-[11px] text-zinc-500">
        Click a field and press the keys. Backspace switches the shortcut off.
      </p>
      <table className="w-full text-xs">
        <tbody>
          {SHORTCUTS.map((s) => {
            const keys = keysOf(shortcuts, s.id);
            const clash = conflictsOf(shortcuts, s.id);
            const note =
              problem?.id === s.id ? problem.text : clash.length ? `Also used for: ${clash.join(", ")}` : null;
            return (
              <tr key={s.id} className="border-b border-zinc-800/60 align-top">
                <td className="py-1.5 pr-3 text-zinc-300">
                  {s.label}
                  {s.scope === "editor" && <span className="text-zinc-600"> · in the editor</span>}
                  {note && <div className="text-[11px] text-amber-400">{note}</div>}
                </td>
                <td className="w-44 py-1">
                  <input
                    data-records-keys
                    className={inputCls}
                    readOnly
                    aria-label={`Keys for: ${s.label}`}
                    value={keys}
                    placeholder="off"
                    onKeyDown={(e) => {
                      // Tab and Escape keep moving around the dialog.
                      if (e.key === "Tab" || e.key === "Escape") return;
                      e.preventDefault();
                      if (e.key === "Backspace" || e.key === "Delete") {
                        set(s.id, "");
                        return;
                      }
                      const combo = comboOf(e.nativeEvent);
                      if (!combo) return;
                      const bad = comboProblem(combo);
                      if (bad) setProblem({ id: s.id, text: `${combo}: ${bad}` });
                      else set(s.id, combo);
                    }}
                  />
                </td>
                <td className="w-14 py-1 pl-2">
                  {shortcuts[s.id] !== undefined && (
                    <button
                      className="py-1.5 text-[11px] text-zinc-500 hover:text-zinc-200"
                      onClick={() => set(s.id, undefined)}
                    >
                      Reset
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Writing the SQL log to disk is off until the user asks for it. */
export function LogFileSettings() {
  const { logToFile, logKeepDays, update } = useSettings();
  const [error, setError] = useState<string | null>(null);

  const reveal = async () => {
    try {
      await revealItemInDir(await ipc.sqlLogDir());
      setError(null);
    } catch (e) {
      setError(`Could not open the folder (it is created with the first entry): ${errorMessage(e)}`);
    }
  };

  return (
    <div className="mt-2">
      <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
        <input type="checkbox" checked={logToFile} onChange={(e) => update({ logToFile: e.target.checked })} />
        Write the SQL log to a file (one per day)
      </label>
      {logToFile && (
        <div className="ml-5 mt-1 space-y-1 text-[11px] text-zinc-500">
          <p className="text-amber-400">
            The files contain the values in your statements. Only passwords in account statements are masked.
          </p>
          <div className="flex items-center gap-2">
            Keep for
            <input
              className={`${inputCls} !w-20`}
              type="number"
              min={1}
              max={3650}
              value={logKeepDays}
              onChange={(e) => {
                const n = Math.round(Number(e.target.value));
                if (n >= 1 && n <= 3650) update({ logKeepDays: n });
              }}
            />
            days
            <button className={btn} onClick={() => void reveal()}>
              Open folder
            </button>
          </div>
        </div>
      )}
      {error && <p className="mt-1 text-[11px] text-red-300">{error}</p>}
    </div>
  );
}
