import { useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { ipc } from "../../lib/ipc";
import {
  canCopyFormat,
  EXPORT_FORMATS,
  exportOptions,
  formatExt,
  modeUsesExtendedInsert,
  sqlModesFor,
  type ExportFormat,
  type SqlMode,
} from "../../lib/transferOptions";
import { useConnections } from "../../stores/connections";
import type { NamespacePath, ProgressEvent, QueryInput } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, btnPrimary, Field, inputCls, Modal } from "../ui";

interface Props {
  profileId: string;
  input: QueryInput;
  namespace: NamespacePath | null;
  /** Source table, when exporting a table's rows (also the SQL target). */
  tableName?: string;
  /** Primary-key columns of that table, for UPDATE / DELETE+INSERT / upsert. */
  keyColumns?: string[];
  onClose: () => void;
}

export function ExportDialog({ profileId, input, namespace, tableName, keyColumns, onClose }: Props) {
  const engine = useConnections((s) => s.profiles.find((p) => p.id === profileId)?.engine);
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [delimiter, setDelimiter] = useState(",");
  const [header, setHeader] = useState(true);
  const [sqlMode, setSqlMode] = useState<SqlMode>("insert");
  const [rowsPerInsert, setRowsPerInsert] = useState(100);
  const [target, setTarget] = useState(tableName ?? "");
  const [status, setStatus] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(false);
  const jobRef = useRef<string | null>(null);

  const keys = keyColumns ?? [];
  const modes = sqlModesFor(engine, keys.length > 0);
  const opts = () =>
    exportOptions({ format, sqlMode, keyColumns: keys, rowsPerInsert, delimiter, header });
  const execOpts = { namespace, batch_size: 1000 };
  const title = target.trim() || tableName || undefined;

  const toFile = async () => {
    const ext = formatExt(format);
    const path = await save({
      defaultPath: `${tableName ?? "export"}.${ext}`,
      filters: [{ name: format.toUpperCase(), extensions: [ext] }],
    });
    if (!path) return;
    setRunning(true);
    setDone(false);
    setStatus("Starting…");
    const onProgress = (e: ProgressEvent) => {
      if (e.kind === "progress") setStatus(`${e.rows.toLocaleString()} rows…`);
      if (e.kind === "done") {
        setStatus(`Done — ${e.rows.toLocaleString()} rows → ${path}`);
        setRunning(false);
        setDone(true);
      }
      if (e.kind === "error") {
        setStatus(`Error: ${e.message}`);
        setRunning(false);
      }
    };
    try {
      jobRef.current = await ipc.exportQuery(
        profileId,
        input,
        format,
        path,
        onProgress,
        title,
        execOpts,
        opts(),
      );
    } catch (e) {
      setStatus(`Error: ${errorMessage(e)}`);
      setRunning(false);
    }
  };

  const toClipboard = async () => {
    // Not a cancellable job: drop any id left from an earlier file export.
    jobRef.current = null;
    setRunning(true);
    setDone(false);
    setStatus("Reading rows…");
    try {
      const { text, rows } = await ipc.exportQueryText(profileId, input, format, title, execOpts, opts());
      await navigator.clipboard.writeText(text);
      setStatus(`Copied ${rows.toLocaleString()} rows (${(text.length / 1024).toFixed(1)} KB) to the clipboard`);
      setDone(true);
    } catch (e) {
      setStatus(`Error: ${errorMessage(e)}`);
    } finally {
      setRunning(false);
    }
  };

  const cancel = async () => {
    if (jobRef.current) await ipc.cancelJob(jobRef.current);
    setRunning(false);
    setStatus("Cancelled");
  };

  const modeBlocked = format === "sql" && modes.find((m) => m.id === sqlMode)?.disabled;

  return (
    <Modal title="Export" onClose={onClose}>
      <Field label="Format">
        <select
          className={inputCls}
          value={format}
          onChange={(e) => setFormat(e.target.value as ExportFormat)}
          disabled={running}
        >
          {EXPORT_FORMATS.map((f) => (
            <option key={f.id} value={f.id}>
              {f.label}
            </option>
          ))}
        </select>
      </Field>

      {format === "csv" && (
        <div className="mb-3 flex items-end gap-3">
          <Field label="Separator">
            <select
              className={inputCls}
              value={delimiter}
              onChange={(e) => setDelimiter(e.target.value)}
              disabled={running}
            >
              <option value=",">Comma ,</option>
              <option value=";">Semicolon ;</option>
              <option value="tab">Tab</option>
              <option value="|">Pipe |</option>
            </select>
          </Field>
          <label className="mb-3 flex items-center gap-1.5 text-xs text-zinc-300">
            <input type="checkbox" checked={header} onChange={(e) => setHeader(e.target.checked)} />
            Header row
          </label>
        </div>
      )}

      {format === "sql" && (
        <>
          <Field label="Statement">
            <select
              className={inputCls}
              value={sqlMode}
              onChange={(e) => setSqlMode(e.target.value as SqlMode)}
              disabled={running}
            >
              {modes.map((m) => (
                <option key={m.id} value={m.id} disabled={!!m.disabled}>
                  {m.label}
                  {m.disabled ? ` (${m.disabled})` : ""}
                </option>
              ))}
            </select>
          </Field>
          <div className="flex gap-3">
            <Field label="Target table">
              <input
                className={inputCls}
                value={target}
                placeholder="my_table"
                onChange={(e) => setTarget(e.target.value)}
                disabled={running}
              />
            </Field>
            {modeUsesExtendedInsert(sqlMode) && (
              <Field label="Rows per INSERT">
                <input
                  type="number"
                  min={1}
                  max={10000}
                  className={inputCls}
                  value={rowsPerInsert}
                  onChange={(e) => setRowsPerInsert(Number(e.target.value))}
                  disabled={running}
                />
              </Field>
            )}
          </div>
          {keys.length > 0 && sqlMode !== "insert" && sqlMode !== "insert_ignore" && (
            <p className="mb-3 text-[11px] text-zinc-500">Key: {keys.join(", ")}</p>
          )}
        </>
      )}

      {status && (
        <div className="mb-3 rounded bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-300">
          {status}
        </div>
      )}
      <div className="flex justify-end gap-2">
        {running && jobRef.current ? (
          <button className={btn} onClick={() => void cancel()}>
            Cancel
          </button>
        ) : (
          <>
            <button className={btn} onClick={onClose} disabled={running}>
              {done ? "Close" : "Cancel"}
            </button>
            {canCopyFormat(format) && (
              <button
                className={btn}
                onClick={() => void toClipboard()}
                disabled={running || !!modeBlocked}
                title="Up to 20 MB"
              >
                Copy to clipboard
              </button>
            )}
            <button className={btnPrimary} onClick={() => void toFile()} disabled={running || !!modeBlocked}>
              Choose file & export
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}
