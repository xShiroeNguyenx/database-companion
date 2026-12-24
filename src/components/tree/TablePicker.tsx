import { useState } from "react";
import { inputCls } from "../ui";

/** Filterable checkbox list of tables. */
export function TablePicker({
  tables,
  selected,
  onChange,
  disabled,
}: {
  tables: string[];
  selected: Set<string>;
  onChange: (next: Set<string>) => void;
  disabled?: boolean;
}) {
  const [filter, setFilter] = useState("");
  const f = filter.trim().toLowerCase();
  const visible = tables.filter((t) => !f || t.toLowerCase().includes(f));

  const set = (names: string[], on: boolean) => {
    const next = new Set(selected);
    for (const n of names) {
      if (on) next.add(n);
      else next.delete(n);
    }
    onChange(next);
  };

  return (
    <div className="w-56 shrink-0">
      <input
        className={`${inputCls} mb-1`}
        placeholder="filter tables"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      <div className="mb-1 flex gap-2 text-[11px] text-zinc-500">
        <button className="hover:text-zinc-300" disabled={disabled} onClick={() => set(visible, true)}>
          select all
        </button>
        <button className="hover:text-zinc-300" disabled={disabled} onClick={() => set(visible, false)}>
          none
        </button>
        <span className="ml-auto">{selected.size} selected</span>
      </div>
      <div className="h-64 overflow-auto rounded border border-zinc-800 p-1 text-xs">
        {visible.map((t) => (
          <label key={t} className="flex items-center gap-1.5 px-1 py-0.5 hover:bg-zinc-800/50">
            <input
              type="checkbox"
              disabled={disabled}
              checked={selected.has(t)}
              onChange={(e) => set([t], e.target.checked)}
            />
            <span className="truncate font-mono">{t}</span>
          </label>
        ))}
      </div>
    </div>
  );
}
