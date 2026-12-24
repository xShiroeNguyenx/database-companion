import { useState, type ReactNode } from "react";
import { ipc } from "../../lib/ipc";
import { buildRowChanges, type RowMapping } from "../../lib/rowChanges";
import { editCount, emptyEdits, useResults } from "../../stores/results";
import type { AppliedChanges, EntityPath, RowChange } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, btnDanger, btnPrimary, ErrorBanner, Modal } from "../ui";

/** The table the edits of a tab go to. */
export interface EditTargetTable {
  profileId: string;
  entity: EntityPath;
  map: RowMapping;
}

/**
 * Pending edits of a grid: how many there are, a review of the statements and
 * running them. `reload` reads the rows again afterwards.
 */
export function useRowEditing(
  tabId: string,
  target: EditTargetTable | null,
  reload: () => Promise<void>,
): { addRow: () => void; bar: ReactNode; messages: ReactNode; dialog: ReactNode } {
  const result = useResults((s) => s.byTab[tabId]?.result);
  const edits = useResults((s) => s.byTab[tabId]?.edits) ?? emptyEdits();
  const setEdits = useResults((s) => s.setEdits);
  const [review, setReview] = useState<{ target: EditTargetTable; changes: RowChange[]; preview: AppliedChanges } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const count = editCount(edits);

  const openReview = async () => {
    setError(null);
    setNotice(null);
    if (!target || !result) return;
    try {
      const changes = buildRowChanges(result, edits, target.map);
      if (changes.length === 0) return;
      setReview({ target, changes, preview: await ipc.previewRowChanges(target.profileId, target.entity, changes) });
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const apply = async () => {
    if (!review || busy) return;
    const { target: t, changes } = review;
    setBusy(true);
    try {
      const { affected } = await ipc.applyRowChanges(t.profileId, t.entity, changes);
      // Saved: gone from the list even if reading the rows again fails.
      setEdits(tabId, emptyEdits());
      setReview(null);
      if (affected < changes.length) {
        setNotice(
          `${changes.length} change(s) were sent but only ${affected} row(s) were found. Someone else may have changed or deleted the others.`,
        );
      }
    } catch (e) {
      setError(errorMessage(e));
      setReview(null);
      return;
    } finally {
      setBusy(false);
    }
    await reload();
  };

  return {
    addRow: () => setEdits(tabId, { ...edits, inserts: [...edits.inserts, {}] }),
    bar: count > 0 && (
      <div className="ml-2 flex items-center gap-2 rounded bg-zinc-800/80 px-2 py-0.5">
        <span className="text-[11px] text-emerald-400">{count} pending change(s)</span>
        <button className={btnPrimary} onClick={() => void openReview()}>
          Apply…
        </button>
        <button className={btn} onClick={() => setEdits(tabId, emptyEdits())}>
          Discard
        </button>
      </div>
    ),
    messages: (
      <>
        {error && <ErrorBanner message={error} />}
        {notice && (
          <div className="flex items-start gap-2 border-b border-zinc-800 px-3 py-1 text-[11px] text-amber-400">
            <span className="flex-1">{notice}</span>
            <button aria-label="Dismiss" onClick={() => setNotice(null)}>
              ✕
            </button>
          </div>
        )}
      </>
    ),
    dialog: review && (
      <Modal title={`Review changes · ${review.target.entity.name}`} wide onClose={() => !busy && setReview(null)}>
        <p className="mb-2 text-xs text-zinc-400">The following statements will run in a transaction:</p>
        <pre className="max-h-[50vh] overflow-auto rounded bg-zinc-950 p-3 font-mono text-xs text-zinc-300">
          {review.preview.statements.join(";\n")}
        </pre>
        <div className="mt-3 flex justify-end gap-2">
          <button className={btn} disabled={busy} onClick={() => setReview(null)}>
            Cancel
          </button>
          <button className={btnDanger} disabled={busy} onClick={() => void apply()}>
            {busy ? "Running…" : `Execute ${review.changes.length} statement(s)`}
          </button>
        </div>
      </Modal>
    ),
  };
}
