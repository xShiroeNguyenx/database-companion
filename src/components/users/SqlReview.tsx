import { useState } from "react";
import { ipc } from "../../lib/ipc";
import { errorMessage } from "../../types/db";
import { btn, btnDanger, ErrorBanner, Modal } from "../ui";

/** Shows statements, runs them once confirmed, and reports what went wrong. */
export function SqlReview({
  title,
  profileId,
  statements,
  warning,
  onDone,
  onClose,
}: {
  title: string;
  profileId: string;
  statements: string[];
  warning?: string;
  onDone: () => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await ipc.applyDdl(profileId, statements);
      onDone();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={title} wide onClose={() => !busy && onClose()}>
      {warning && <p className="mb-2 text-xs text-amber-400">{warning}</p>}
      {statements.length === 0 ? (
        <p className="text-xs text-zinc-400">Nothing has changed.</p>
      ) : (
        <pre className="max-h-[50vh] overflow-auto whitespace-pre-wrap rounded bg-zinc-950 p-3 font-mono text-xs text-zinc-300">
          {statements.join(";\n")};
        </pre>
      )}
      {error && <ErrorBanner message={error} />}
      <div className="mt-3 flex justify-end gap-2">
        <button className={btn} disabled={busy} onClick={onClose}>
          {statements.length ? "Cancel" : "Close"}
        </button>
        {statements.length > 0 && (
          <button className={btnDanger} disabled={busy} onClick={() => void run()}>
            {busy ? "Running…" : `Execute ${statements.length} statement(s)`}
          </button>
        )}
      </div>
    </Modal>
  );
}
