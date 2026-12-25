import { useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { ipc } from "../../lib/ipc";
import { guardJob } from "../../stores/guard";
import type { ProgressEvent } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, btnPrimary, Field, inputCls, Modal } from "../ui";

interface Props {
  profileId: string;
  label: string;
  onClose: () => void;
}

/**
 * Run a .sql (or gzip-compressed .sql.gz) script statement-by-statement with
 * progress, on one dedicated connection so SET/PRAGMA/BEGIN in the script hold.
 */
export function RestoreDialog({ profileId, label, onClose }: Props) {
  const [path, setPath] = useState("");
  const [stopOnError, setStopOnError] = useState(true);
  const [status, setStatus] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(false);
  const jobRef = useRef<string | null>(null);

  const pick = async () => {
    const p = await open({ filters: [{ name: "SQL", extensions: ["sql", "gz", "txt"] }] });
    if (typeof p === "string") setPath(p);
  };

  const start = async () => {
    if (!path || !(await guardJob(profileId, null, `Run SQL file ${path}`))) return;
    setRunning(true);
    setDone(false);
    setStatus("Starting…");
    const onProgress = (e: ProgressEvent) => {
      if (e.kind === "progress") setStatus(`${e.rows.toLocaleString()} statement(s) run…`);
      if (e.kind === "done") {
        setStatus(`Done — ${e.rows.toLocaleString()} statement(s) run${e.note ? `\n${e.note}` : ""}`);
        setRunning(false);
        setDone(true);
      }
      if (e.kind === "error") {
        setStatus(`Error: ${e.message}`);
        setRunning(false);
      }
    };
    try {
      jobRef.current = await ipc.runSqlFileProgress(profileId, path, stopOnError, onProgress);
    } catch (e) {
      setStatus(`Error: ${errorMessage(e)}`);
      setRunning(false);
    }
  };

  const cancel = async () => {
    if (jobRef.current) await ipc.cancelJob(jobRef.current);
    setRunning(false);
    setStatus("Cancelled");
  };

  return (
    <Modal title={`Run SQL file · ${label}`} onClose={onClose}>
      <Field label="SQL file">
        <div className="flex gap-2">
          <input className={inputCls} value={path} readOnly placeholder="Choose a .sql or .sql.gz file…" />
          <button className={btn} onClick={() => void pick()} disabled={running}>
            Browse…
          </button>
        </div>
      </Field>
      <label className="mb-3 flex items-center gap-2 text-xs text-zinc-300">
        <input type="checkbox" checked={stopOnError} onChange={(e) => setStopOnError(e.target.checked)} />
        Stop on first error
      </label>
      <p className="-mt-2 mb-3 text-[11px] text-zinc-500">
        {stopOnError
          ? "On an error, a transaction opened by the script is rolled back."
          : "Failed statements are skipped; the count and the first error are shown at the end."}
      </p>
      {status && (
        <div className="mb-3 whitespace-pre-wrap rounded bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-300">{status}</div>
      )}
      <div className="flex justify-end gap-2">
        {running ? (
          <button className={btn} onClick={() => void cancel()}>
            Cancel
          </button>
        ) : (
          <>
            <button className={btn} onClick={onClose}>
              {done ? "Close" : "Cancel"}
            </button>
            <button className={btnPrimary} onClick={() => void start()} disabled={!path}>
              Run
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}
