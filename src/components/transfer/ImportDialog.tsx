import { useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { ipc } from "../../lib/ipc";
import { guardJob } from "../../stores/guard";
import {
  autoMapColumns,
  bulkMethodLabel,
  CSV_DELIMITERS,
  CSV_ENCODINGS,
  delimiterLabel,
} from "../../lib/transferOptions";
import { useConnections } from "../../stores/connections";
import type { CsvPreview, EntityPath, ProgressEvent } from "../../types/db";
import { errorMessage } from "../../types/db";
import { confirmAction } from "../../stores/settings";
import { btn, btnPrimary, inputCls, labelCls, Modal } from "../ui";

interface Props {
  profileId: string;
  entity: EntityPath;
  columns: string[];
  onClose: () => void;
}

export function ImportDialog({ profileId, entity, columns, onClose }: Props) {
  const engine = useConnections((s) => s.profiles.find((p) => p.id === profileId)?.engine);
  const bulkLabel = bulkMethodLabel(engine);
  const [path, setPath] = useState<string | null>(null);
  const [hasHeader, setHasHeader] = useState(true);
  const [delimiter, setDelimiter] = useState("auto");
  const [encoding, setEncoding] = useState("auto");
  const [emptyIsNull, setEmptyIsNull] = useState(true);
  const [backslashN, setBackslashN] = useState(true);
  const [method, setMethod] = useState<"rows" | "bulk">(bulkLabel ? "bulk" : "rows");
  const [truncate, setTruncate] = useState(false);
  const [onDuplicate, setOnDuplicate] = useState<"error" | "skip" | "update">("error");
  const [preview, setPreview] = useState<CsvPreview | null>(null);
  const [mapping, setMapping] = useState<(string | null)[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  // Skipping and overwriting are written as multi-row statements on every engine.
  const byBulk = onDuplicate !== "error" || (bulkLabel !== null && method === "bulk");
  const jobRef = useRef<string | null>(null);

  const loadPreview = async (p: string, header: boolean, delim: string, enc: string) => {
    try {
      const pv = await ipc.importCsvPreview(p, header, delim, enc);
      setPreview(pv);
      setStatus(null);
      setMapping(autoMapColumns(pv.headers, columns));
    } catch (e) {
      setPreview(null);
      setStatus(`Error: ${errorMessage(e)}`);
    }
  };

  const pick = async () => {
    const p = await open({ filters: [{ name: "CSV", extensions: ["csv", "tsv", "txt"] }] });
    if (typeof p !== "string") return;
    setPath(p);
    await loadPreview(p, hasHeader, delimiter, encoding);
  };

  const reload = (next: { header?: boolean; delim?: string; enc?: string }) => {
    const h = next.header ?? hasHeader;
    const d = next.delim ?? delimiter;
    const e = next.enc ?? encoding;
    if (next.header !== undefined) setHasHeader(h);
    if (next.delim !== undefined) setDelimiter(d);
    if (next.enc !== undefined) setEncoding(e);
    if (path) void loadPreview(path, h, d, e);
  };

  const start = async () => {
    if (!path || !preview) return;
    if (truncate && !(await confirmAction(`Delete every row of "${entity.name}" before importing? This cannot be undone.`))) return;
    if (truncate && !(await guardJob(profileId, entity.namespace, `Delete every row of ${entity.name}, then import`))) return;
    // Skipped rows are read but not written, so the count is of rows read.
    const verb = onDuplicate === "error" ? "inserted" : "processed";
    setRunning(true);
    setStatus("Importing…");
    const onProgress = (e: ProgressEvent) => {
      if (e.kind === "progress") setStatus(`${e.rows.toLocaleString()} rows ${verb}…`);
      if (e.kind === "done") {
        setStatus(`Done — ${e.rows.toLocaleString()} rows ${verb}`);
        setRunning(false);
      }
      if (e.kind === "error") {
        setStatus(`Error: ${e.message}`);
        setRunning(false);
      }
    };
    try {
      jobRef.current = await ipc.importCsv(
        profileId,
        entity,
        {
          path,
          has_header: hasHeader,
          mapping,
          // What the preview resolved, so the import reads the file the same way.
          delimiter: preview.delimiter,
          encoding: preview.encoding,
          empty_is_null: emptyIsNull,
          backslash_n_null: backslashN,
          method: byBulk ? "bulk" : "rows",
          truncate,
          on_duplicate: onDuplicate,
        },
        onProgress,
      );
    } catch (e) {
      setStatus(`Error: ${errorMessage(e)}`);
      setRunning(false);
    }
  };

  const cancel = async () => {
    if (jobRef.current) await ipc.cancelJob(jobRef.current);
    setRunning(false);
    setStatus("Cancelled — rows already written stay in the table");
  };

  return (
    <Modal title={`Import CSV → ${entity.name}`} wide onClose={onClose}>
      <div className="mb-3 flex items-center gap-3">
        <button className={btn} onClick={() => void pick()} disabled={running}>
          Choose CSV…
        </button>
        <label className="flex items-center gap-1.5 text-xs text-zinc-400">
          <input
            type="checkbox"
            checked={hasHeader}
            disabled={running}
            onChange={(e) => reload({ header: e.target.checked })}
          />
          First row is header
        </label>
        {path && <span className="truncate text-[11px] text-zinc-500">{path}</span>}
      </div>

      <div className="mb-3 grid grid-cols-3 gap-3">
        <div>
          <label className={labelCls}>Separator</label>
          <select
            className={inputCls}
            value={delimiter}
            disabled={running}
            onChange={(e) => reload({ delim: e.target.value })}
          >
            {CSV_DELIMITERS.map((d) => (
              <option key={d.id} value={d.id}>
                {d.label}
                {d.id === "auto" && preview ? ` (${delimiterLabel(preview.delimiter)})` : ""}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className={labelCls}>Encoding</label>
          <select
            className={inputCls}
            value={encoding}
            disabled={running}
            onChange={(e) => reload({ enc: e.target.value })}
          >
            {CSV_ENCODINGS.map((d) => (
              <option key={d.id} value={d.id}>
                {d.label}
                {d.id === "auto" && preview ? ` (${preview.encoding})` : ""}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className={labelCls}>Method</label>
          <select
            className={inputCls}
            value={byBulk ? "bulk" : "rows"}
            disabled={running || !bulkLabel || onDuplicate !== "error"}
            onChange={(e) => setMethod(e.target.value as "rows" | "bulk")}
          >
            {(bulkLabel || byBulk) && <option value="bulk">Fast{bulkLabel ? ` (${bulkLabel})` : ""}</option>}
            <option value="rows">Row by row</option>
          </select>
        </div>
      </div>
      <div className="mb-3 flex gap-4 text-xs text-zinc-400">
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={emptyIsNull} disabled={running} onChange={(e) => setEmptyIsNull(e.target.checked)} />
          Empty field → NULL
        </label>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={backslashN} disabled={running} onChange={(e) => setBackslashN(e.target.checked)} />
          <code>\N</code> → NULL
        </label>
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-4 text-xs text-zinc-400">
        <label className="flex items-center gap-1.5">
          Row whose key already exists
          <select
            className={`${inputCls} !w-auto`}
            value={onDuplicate}
            disabled={running}
            onChange={(e) => setOnDuplicate(e.target.value as "error" | "skip" | "update")}
          >
            <option value="error">stop with an error</option>
            <option value="skip">keep the row in the table</option>
            <option value="update">overwrite it with the file</option>
          </select>
        </label>
        <label className={`flex items-center gap-1.5 ${truncate ? "text-red-300" : ""}`}>
          <input type="checkbox" checked={truncate} disabled={running} onChange={(e) => setTruncate(e.target.checked)} />
          Empty the table first
        </label>
      </div>

      {preview && (
        <div className="mb-3 max-h-72 overflow-auto rounded border border-zinc-800">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-zinc-950">
              <tr>
                {preview.headers.map((h, i) => (
                  <th key={i} className="border-b border-zinc-800 px-2 py-1 text-left">
                    <div className="text-zinc-400">{h}</div>
                    <select
                      className={`${inputCls} mt-1`}
                      value={mapping[i] ?? ""}
                      disabled={running}
                      onChange={(e) =>
                        setMapping((m) => {
                          const next = [...m];
                          next[i] = e.target.value || null;
                          return next;
                        })
                      }
                    >
                      <option value="">(skip)</option>
                      {columns.map((c) => (
                        <option key={c} value={c}>
                          → {c}
                        </option>
                      ))}
                    </select>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {preview.rows.map((r, ri) => (
                <tr key={ri} className="odd:bg-zinc-900/50">
                  {preview.headers.map((_, ci) => (
                    <td key={ci} className="max-w-48 truncate px-2 py-0.5 text-zinc-300">
                      {r[ci] ?? ""}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {byBulk && (
        <p className="mb-3 text-[11px] text-zinc-500">
          Fast mode writes {engine === "postgres" && onDuplicate === "error" ? "5,000 rows per COPY" : "5,000 rows per transaction"}; if a batch
          fails, earlier batches stay in the table.
        </p>
      )}

      {status && (
        <div className="mb-3 rounded bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-300">{status}</div>
      )}

      <div className="flex justify-end gap-2">
        {running ? (
          <button className={btn} onClick={() => void cancel()}>
            Stop
          </button>
        ) : (
          <button className={btn} onClick={onClose}>
            Close
          </button>
        )}
        <button
          className={btnPrimary}
          onClick={() => void start()}
          disabled={running || !preview || mapping.every((m) => m === null)}
        >
          Import
        </button>
      </div>
    </Modal>
  );
}
