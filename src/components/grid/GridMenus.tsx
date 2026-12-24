// Context menus of the result grid (cell and column header) and the
// "filter by value" dialog behind the quick-filter prompt entries.

import { useRef, useState, type ReactNode } from "react";
import { QUICK_FILTER_LABELS, type QuickFilterOp } from "../../lib/quickFilter";
import { INSERT_LABELS, type InsertKind } from "../../lib/cellEditing";
import { btn, btnPrimary, Modal } from "../ui";
import type { CopyFormat } from "./clipboard";

const item =
  "flex w-full items-center gap-2 px-3 py-1 text-left text-xs text-zinc-200 hover:bg-sky-700 hover:text-white disabled:cursor-not-allowed disabled:text-zinc-600 disabled:hover:bg-transparent";
const sep = "my-1 border-t border-zinc-800";

function MenuFrame({ x, y, height, children }: { x: number; y: number; height: number; children: ReactNode }) {
  // Keep the menu inside the viewport.
  const left = Math.min(x, window.innerWidth - 230);
  const top = Math.max(4, Math.min(y, window.innerHeight - height));
  return (
    <div
      className="fixed z-50 w-56 rounded border border-zinc-700 bg-zinc-900 py-1 shadow-2xl"
      style={{ left, top }}
    >
      {children}
    </div>
  );
}

/** A menu entry that opens a nested list on hover. */
function SubMenu({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [flip, setFlip] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={ref}
      className="relative"
      onMouseEnter={() => {
        // Open to the left when the flyout would leave the window.
        setFlip((ref.current?.getBoundingClientRect().right ?? 0) + 250 > window.innerWidth);
        setOpen(true);
      }}
      onMouseLeave={() => setOpen(false)}
    >
      <button className={item}>
        <span className="flex-1">{label}</span>
        <span className="text-zinc-500">▸</span>
      </button>
      {open && (
        <div className={`absolute ${flip ? "right-full" : "left-full"} top-0 z-50 w-60 rounded border border-zinc-700 bg-zinc-900 py-1 shadow-2xl`}>
          {children}
        </div>
      )}
    </div>
  );
}

export interface QuickFilterEntry {
  op: QuickFilterOp;
  /** Condition to add, or null when the value cannot be expressed. */
  clause: string | null;
}

export interface CellMenuProps {
  x: number;
  y: number;
  editable: boolean;
  onCopy: (fmt: CopyFormat) => void;
  onCopyCell: () => void;
  onInspect: () => void;
  /** Present when the grid can filter its source (data tab). */
  quickFilters?: { valuePreview: string; entries: QuickFilterEntry[] };
  onAddFilter?: (clause: string) => void;
  onFilterPrompt?: () => void;
  /** Present when the cell belongs to a foreign key. */
  fkTarget?: { label: string; enabled: boolean };
  onFollowFk?: () => void;
  onSetNull: () => void;
  /** What "Insert value" would write into the selected cells. */
  insertPreview: Record<InsertKind, string>;
  onInsertValue: (kind: InsertKind) => void;
  onDuplicate: (withKeys: boolean) => void;
  onLoadFile: () => void;
  onDeleteRow: () => void;
}

export function GridContextMenu(p: CellMenuProps) {
  return (
    <MenuFrame x={p.x} y={p.y} height={p.editable ? 500 : 300}>
      <button className={item} onClick={p.onCopyCell}>
        Copy cell
      </button>
      <SubMenu label="Copy selection as">
        <button className={item} onClick={() => p.onCopy("csv")}>
          CSV
        </button>
        <button className={item} onClick={() => p.onCopy("tsv")}>
          TSV
        </button>
        <button className={item} onClick={() => p.onCopy("json")}>
          JSON
        </button>
        <button className={item} onClick={() => p.onCopy("sql")}>
          SQL INSERT
        </button>
      </SubMenu>
      <button className={item} onClick={p.onInspect}>
        Inspect cell…
      </button>

      {p.quickFilters && p.onAddFilter && (
        <>
          <div className={sep} />
          <SubMenu label="Quick filter">
            {p.quickFilters.entries.map((e) => (
              <button
                key={e.op}
                className={item}
                disabled={!e.clause}
                title={e.clause ?? "This value cannot be used in a filter"}
                onClick={() => e.clause && p.onAddFilter?.(e.clause)}
              >
                <span className="w-20 shrink-0 text-zinc-400">{QUICK_FILTER_LABELS[e.op]}</span>
                {e.op !== "null" && e.op !== "notnull" && (
                  <span className="truncate font-mono">{p.quickFilters!.valuePreview}</span>
                )}
              </button>
            ))}
            <div className={sep} />
            <button className={item} onClick={p.onFilterPrompt}>
              Filter by typed value / list…
            </button>
          </SubMenu>
        </>
      )}

      {p.fkTarget && (
        <button
          className={item}
          disabled={!p.fkTarget.enabled}
          title={p.fkTarget.enabled ? undefined : "The key is NULL — there is no referenced row"}
          onClick={p.onFollowFk}
        >
          Go to referenced row → {p.fkTarget.label}
        </button>
      )}

      {p.editable && (
        <>
          <div className={sep} />
          <button className={item} onClick={p.onSetNull}>
            Set NULL
          </button>
          <SubMenu label="Insert value">
            {(Object.keys(INSERT_LABELS) as InsertKind[]).map((k) => (
              <button key={k} className={item} onClick={() => p.onInsertValue(k)}>
                <span className="w-24 shrink-0 text-zinc-400">{INSERT_LABELS[k]}</span>
                <span className="truncate font-mono">{p.insertPreview[k]}</span>
              </button>
            ))}
            <div className="px-3 pt-1 text-[10px] text-zinc-500">Time of this computer, not of the server.</div>
          </SubMenu>
          <button className={item} onClick={p.onLoadFile}>
            Load file into cell…
          </button>
          <button className={item} onClick={() => p.onDuplicate(true)}>
            Duplicate row
          </button>
          <button className={item} onClick={() => p.onDuplicate(false)}>
            Duplicate row without keys
          </button>
          <button className={item} onClick={p.onDeleteRow}>
            Delete row
          </button>
        </>
      )}
    </MenuFrame>
  );
}

export interface HeaderMenuProps {
  x: number;
  y: number;
  column: string;
  sortIndex: number;
  sortCount: number;
  hiddenCount: number;
  onSort: (dir: "asc" | "desc", additive: boolean) => void;
  onRemoveSort: () => void;
  onClearSort: () => void;
  onHide: () => void;
  onShowAll: () => void;
  onCopyName: () => void;
}

export function HeaderContextMenu(p: HeaderMenuProps) {
  const sorted = p.sortIndex >= 0;
  return (
    <MenuFrame x={p.x} y={p.y} height={300}>
      <div className="truncate px-3 py-1 font-mono text-[11px] text-zinc-500">{p.column}</div>
      <button className={item} onClick={() => p.onSort("asc", false)}>
        Sort ascending
      </button>
      <button className={item} onClick={() => p.onSort("desc", false)}>
        Sort descending
      </button>
      {p.sortCount > 0 && !sorted && (
        <>
          <button className={item} onClick={() => p.onSort("asc", true)}>
            Then by ascending
          </button>
          <button className={item} onClick={() => p.onSort("desc", true)}>
            Then by descending
          </button>
        </>
      )}
      {sorted && p.sortCount > 1 && (
        <button className={item} onClick={p.onRemoveSort}>
          Remove from sort
        </button>
      )}
      {p.sortCount > 0 && (
        <button className={item} onClick={p.onClearSort}>
          Clear sort
        </button>
      )}
      <div className={sep} />
      <button className={item} onClick={p.onHide}>
        Hide column
      </button>
      <button className={item} disabled={p.hiddenCount === 0} onClick={p.onShowAll}>
        Show all columns{p.hiddenCount > 0 ? ` (${p.hiddenCount} hidden)` : ""}
      </button>
      <div className={sep} />
      <button className={item} onClick={p.onCopyName}>
        Copy column name
      </button>
      <div className="px-3 pt-1 text-[10px] text-zinc-600">Shift+click a header to add it to the sort.</div>
    </MenuFrame>
  );
}

const PROMPT_OPS: QuickFilterOp[] = ["eq", "ne", "gt", "lt", "contains", "starts", "ends", "in"];

/**
 * Filter by a value the user types (or a pasted list for IN). Builds the
 * condition through `build`, which returns null for inexpressible input.
 */
export function FilterPromptDialog({
  column,
  initial,
  build,
  onApply,
  onClose,
}: {
  column: string;
  initial: string;
  build: (op: QuickFilterOp, text: string) => string | null;
  onApply: (clause: string) => void;
  onClose: () => void;
}) {
  const [op, setOp] = useState<QuickFilterOp>("eq");
  const [text, setText] = useState(initial);
  const [clipboardNote, setClipboardNote] = useState<string | null>(null);
  const clause = text.trim() ? build(op, text) : null;

  const pasteClipboard = async () => {
    try {
      const t = await navigator.clipboard.readText();
      setText(t);
      setClipboardNote(t.trim() ? null : "The clipboard is empty.");
    } catch {
      setClipboardNote("The clipboard could not be read here — paste with Ctrl+V instead.");
    }
  };

  return (
    <Modal title={`Filter · ${column}`} onClose={onClose}>
      <div className="mb-2 flex flex-wrap gap-1">
        {PROMPT_OPS.map((o) => (
          <button key={o} className={o === op ? btnPrimary : btn} onClick={() => setOp(o)}>
            {QUICK_FILTER_LABELS[o]}
          </button>
        ))}
      </div>
      {op === "in" ? (
        <>
          <textarea
            autoFocus
            rows={6}
            className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 font-mono text-xs text-zinc-200 outline-none focus:border-sky-600"
            placeholder="One value per line (commas and tabs also separate)"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <button className={`${btn} mt-1`} onClick={() => void pasteClipboard()}>
            Paste from clipboard
          </button>
          {clipboardNote && <div className="mt-1 text-[11px] text-amber-400">{clipboardNote}</div>}
        </>
      ) : (
        <input
          autoFocus
          className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 font-mono text-xs text-zinc-200 outline-none focus:border-sky-600"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && clause && onApply(clause)}
        />
      )}
      <pre className="mt-2 min-h-6 whitespace-pre-wrap break-all rounded bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-400">
        {clause ?? (text.trim() ? "This input cannot be used in a filter." : "WHERE …")}
      </pre>
      <div className="mt-3 flex justify-end gap-2">
        <button className={btn} onClick={onClose}>
          Cancel
        </button>
        <button className={btnPrimary} disabled={!clause} onClick={() => clause && onApply(clause)}>
          Add filter
        </button>
      </div>
    </Modal>
  );
}
