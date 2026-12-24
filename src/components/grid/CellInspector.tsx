import { useMemo, useState } from "react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { ipc } from "../../lib/ipc";
import { isPreviewValue } from "../../lib/sqlLiteral";
import type { DbValue } from "../../types/db";
import { displayValue } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, Modal } from "../ui";
import { base64ToBytes, detectImageMime, hexDump } from "./binary";

interface Props {
  column: string;
  value: DbValue;
  /** Present (DataTab) ⇒ truncated values can be re-fetched in full. */
  onLoadFull?: () => Promise<DbValue>;
  onClose: () => void;
}

const IMAGE_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/webp": "webp",
};

export function CellInspector({ column, value: initial, onLoadFull, onClose }: Props) {
  const [value, setValue] = useState<DbValue>(initial);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showHex, setShowHex] = useState(false);

  const truncated = isPreviewValue(value);
  const [saved, setSaved] = useState<string | null>(null);

  const bytes = useMemo(
    () => (value.t === "Bytes" ? base64ToBytes(value.v.base64) : null),
    [value],
  );
  const imageMime = bytes ? detectImageMime(bytes) : null;

  const loadFull = async () => {
    if (!onLoadFull) return;
    setLoading(true);
    setError(null);
    try {
      setValue(await onLoadFull());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  /** Write the full value to a file: bytes as-is, anything else as UTF-8 text. */
  const saveToFile = async () => {
    setError(null);
    setSaved(null);
    try {
      let v = value;
      if (isPreviewValue(v)) {
        if (!onLoadFull) {
          setError("Only a preview of this value is loaded, and this grid cannot fetch the rest — open the table to save it.");
          return;
        }
        v = await onLoadFull();
        setValue(v);
      }
      const ext =
        v.t === "Bytes"
          ? (IMAGE_EXT[detectImageMime(base64ToBytes(v.v.base64)) ?? ""] ?? "bin")
          : v.t === "Json"
            ? "json"
            : "txt";
      const path = await saveDialog({ defaultPath: `${column}.${ext}` });
      if (!path) return;
      if (v.t === "Bytes") await ipc.saveBinaryFile(path, v.v.base64);
      else await ipc.saveTextFile(path, v.t === "Json" ? JSON.stringify(v.v, null, 2) : displayValue(v));
      setSaved(path);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <Modal title={`Cell · ${column}`} wide onClose={onClose}>
      {value.t === "TextPreview" && (
        <div className="mb-2 rounded bg-amber-950/50 px-2 py-1 text-xs text-amber-300">
          Truncated preview — full value is {value.v[1].toLocaleString()} chars.
        </div>
      )}
      {value.t === "Bytes" && (
        <div className="mb-2 flex items-center gap-2 text-xs text-zinc-400">
          <span>{value.v.len.toLocaleString()} bytes</span>
          {truncated && <span className="text-amber-300">(preview)</span>}
          {imageMime && <span className="text-emerald-400">· {imageMime}</span>}
          {bytes && bytes.length > 0 && !imageMime && (
            <button className={btn} onClick={() => setShowHex((h) => !h)}>
              {showHex ? "Text" : "Hex"}
            </button>
          )}
        </div>
      )}

      {error && (
        <div className="mb-2 rounded bg-red-950/60 px-2 py-1 text-xs text-red-300">{error}</div>
      )}

      {imageMime && bytes ? (
        <img
          src={`data:${imageMime};base64,${value.t === "Bytes" ? value.v.base64 : ""}`}
          alt={column}
          className="max-h-[60vh] max-w-full rounded border border-zinc-800 object-contain"
        />
      ) : value.t === "Bytes" && (showHex || !truncated) && bytes ? (
        <pre className="max-h-[60vh] overflow-auto whitespace-pre rounded bg-zinc-950 p-3 font-mono text-xs text-zinc-300">
          {hexDump(bytes)}
        </pre>
      ) : (
        <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-all rounded bg-zinc-950 p-3 font-mono text-xs text-zinc-300">
          {value.t === "Json" ? JSON.stringify(value.v, null, 2) : displayValue(value)}
        </pre>
      )}

      <div className="mt-3 flex items-center justify-end gap-2">
        {saved && <span className="mr-auto truncate text-[11px] text-emerald-400">Saved to {saved}</span>}
        {value.t !== "Null" && (
          <button className={btn} onClick={() => void saveToFile()} disabled={loading}>
            Save to file…
          </button>
        )}
        {truncated && onLoadFull && (
          <button className={btn} onClick={() => void loadFull()} disabled={loading}>
            {loading ? "Loading…" : "Load full value"}
          </button>
        )}
      </div>
    </Modal>
  );
}
