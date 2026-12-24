import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { ipc } from "../../lib/ipc";
import type { ColumnInfo, DbValue, EntityPath } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, btnDanger, btnPrimary, Field, inputCls, Modal } from "../ui";

export const BINARY_TYPE = /blob|binary|bytea|image|raw/i;

const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;

/** One new row per file: the content in a binary column, its name in another. */
export function InsertFilesDialog({
  profileId,
  entity,
  columns,
  onClose,
}: {
  profileId: string;
  entity: EntityPath;
  columns: ColumnInfo[];
  onClose: (inserted: boolean) => void;
}) {
  const binary = columns.filter((c) => BINARY_TYPE.test(c.data_type));
  const texts = columns.filter((c) => /char|text|clob/i.test(c.data_type));
  const [files, setFiles] = useState<string[]>([]);
  const [content, setContent] = useState(binary[0]?.name ?? "");
  const [nameCol, setNameCol] = useState(texts.find((c) => /name|file|title/i.test(c.name))?.name ?? "");
  const [status, setStatus] = useState<Record<string, string>>({});
  const [running, setRunning] = useState(false);
  const [inserted, setInserted] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const stop = useRef(false);

  useEffect(() => {
    stop.current = false;
    return () => {
      stop.current = true;
    };
  }, []);

  const pick = async () => {
    try {
      const p = await open({ multiple: true });
      if (Array.isArray(p)) setFiles((f) => [...new Set([...f, ...p])]);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const run = async () => {
    stop.current = false;
    setRunning(true);
    // One file at a time: memory holds one, and a bad file does not undo the others.
    for (const path of files) {
      if (stop.current) break;
      if (status[path] === "inserted") continue;
      const report = (text: string) => setStatus((s) => ({ ...s, [path]: text }));
      report("inserting…");
      try {
        const values: Record<string, DbValue> = { [content]: await ipc.readBinaryFile(path) };
        if (nameCol) values[nameCol] = { t: "Text", v: fileName(path) };
        await ipc.applyRowChanges(profileId, entity, [{ op: "insert", pk: {}, values }]);
        report("inserted");
        setInserted((n) => n + 1);
      } catch (e) {
        report(`failed: ${errorMessage(e)}`);
      }
    }
    setRunning(false);
  };

  const waiting = files.filter((f) => status[f] !== "inserted").length;
  const select = (label: string, value: string, options: ColumnInfo[], onChange: (v: string) => void, none?: string) => (
    <Field label={label}>
      <select className={inputCls} value={value} disabled={running} onChange={(e) => onChange(e.target.value)}>
        {none && <option value="">{none}</option>}
        {options.map((c) => (
          <option key={c.name} value={c.name}>
            {c.name} ({c.data_type})
          </option>
        ))}
      </select>
    </Field>
  );

  return (
    <Modal title={`Insert files → ${entity.name}`} wide onClose={() => !running && onClose(inserted > 0)}>
      <div className="grid grid-cols-2 gap-3">
        {select("File content goes to", content, binary, setContent)}
        {select("File name goes to", nameCol, texts, setNameCol, "(not stored)")}
      </div>
      <div className="mb-2 flex items-center gap-2">
        <button className={btn} disabled={running} onClick={() => void pick()}>
          Add files…
        </button>
        <span className="text-[11px] text-zinc-500">
          One row per file, up to 16 MB each. Other columns get their defaults.
        </span>
      </div>
      {error && <p className="mb-2 text-xs text-red-400">{error}</p>}
      <div className="h-56 overflow-auto rounded border border-zinc-800 text-xs">
        {files.map((f) => (
          <div key={f} className="flex items-center gap-2 border-b border-zinc-800/60 px-2 py-1">
            <span className="min-w-0 flex-1 truncate text-zinc-300" title={f}>
              {fileName(f)}
            </span>
            <span
              className={`max-w-96 ${status[f]?.startsWith("failed") ? "text-red-400" : "text-zinc-500"}`}
            >
              {status[f] ?? ""}
            </span>
            {!running && status[f] !== "inserted" && (
              <button
                className="text-zinc-500 hover:text-zinc-200"
                aria-label={`Remove ${fileName(f)} from the list`}
                onClick={() => setFiles((x) => x.filter((y) => y !== f))}
              >
                ✕
              </button>
            )}
          </div>
        ))}
      </div>
      <div className="mt-3 flex justify-end gap-2">
        {running ? (
          <button className={btnDanger} onClick={() => (stop.current = true)}>
            Stop after this file
          </button>
        ) : (
          <button className={btn} onClick={() => onClose(inserted > 0)}>
            Close
          </button>
        )}
        <button className={btnPrimary} disabled={running || !content || waiting === 0} onClick={() => void run()}>
          Insert {waiting} file{waiting === 1 ? "" : "s"}
        </button>
      </div>
    </Modal>
  );
}
