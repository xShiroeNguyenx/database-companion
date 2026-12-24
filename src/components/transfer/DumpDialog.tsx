import { useEffect, useMemo, useRef, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { ipc } from "../../lib/ipc";
import {
  DEFAULT_DUMP,
  DUMP_KINDS,
  dumpFileName,
  dumpFlagsFor,
  normalizeDump,
  type DumpFlag,
} from "../../lib/transferOptions";
import { useConnections } from "../../stores/connections";
import type { Entity, NamespacePath, ProgressEvent } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, btnPrimary, Field, inputCls, Modal } from "../ui";

interface Props {
  profileId: string;
  namespace: NamespacePath;
  label: string;
  onClose: () => void;
}

const FLAG_LABELS: Record<DumpFlag, { label: string; hint: string }> = {
  drop: { label: "DROP … IF EXISTS before CREATE", hint: "Replace existing objects on restore" },
  if_not_exists: { label: "CREATE TABLE IF NOT EXISTS", hint: "Keep tables that already exist" },
  transaction: {
    label: "Wrap in a transaction",
    hint: "All or nothing on restore (MySQL commits DDL implicitly)",
  },
  disable_fk_checks: {
    label: "Disable foreign key checks",
    hint: "Lets tables load in any order",
  },
  strip_definer: { label: "Remove DEFINER", hint: "Views, triggers and routines restore under any account" },
  strip_auto_increment: { label: "Remove AUTO_INCREMENT=n", hint: "New tables start counting from 1" },
};

/** Dump a namespace's structure + data to a .sql file (or one file per object). */
export function DumpDialog({ profileId, namespace, label, onClose }: Props) {
  const engine = useConnections((s) => s.profiles.find((p) => p.id === profileId)?.engine);
  const [objects, setObjects] = useState<Entity[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [opts, setOpts] = useState(DEFAULT_DUMP);
  const [status, setStatus] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(false);
  const jobRef = useRef<string | null>(null);

  const key = (e: Entity) => `${e.kind}:${e.name}`;

  useEffect(() => {
    void (async () => {
      try {
        const ents = await ipc.listEntities(profileId, namespace);
        const dumpable = ents.filter((e) => (DUMP_KINDS as readonly string[]).includes(e.kind));
        setObjects(dumpable);
        setSelected(new Set(dumpable.map(key)));
      } catch (e) {
        setStatus(errorMessage(e));
      }
    })();
  }, [profileId, namespace]);

  const groups = useMemo(
    () =>
      DUMP_KINDS.map((k) => ({ kind: k, items: objects.filter((o) => o.kind === k) })).filter(
        (g) => g.items.length > 0,
      ),
    [objects],
  );

  const toggle = (k: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });

  const toggleGroup = (items: Entity[], on: boolean) =>
    setSelected((s) => {
      const n = new Set(s);
      for (const it of items) {
        if (on) n.add(key(it));
        else n.delete(key(it));
      }
      return n;
    });

  const set = <K extends keyof typeof opts>(k: K, v: (typeof opts)[K]) => setOpts((o) => ({ ...o, [k]: v }));

  const start = async () => {
    let path: string | null;
    if (opts.split_files) {
      const dir = await open({ directory: true, title: "Folder for the dump files" });
      path = typeof dir === "string" ? dir : null;
    } else {
      path = await save({
        defaultPath: dumpFileName(label, opts.compress),
        filters: [
          opts.compress
            ? { name: "Compressed SQL", extensions: ["gz"] }
            : { name: "SQL", extensions: ["sql"] },
        ],
      });
    }
    if (!path) return;
    setRunning(true);
    setDone(false);
    setStatus("Starting…");
    const onProgress = (e: ProgressEvent) => {
      if (e.kind === "progress") setStatus(`${e.rows.toLocaleString()} rows…`);
      if (e.kind === "done") {
        setStatus(`Done — ${e.rows.toLocaleString()} rows → ${path}${e.note ? `\n${e.note}` : ""}`);
        setRunning(false);
        setDone(true);
      }
      if (e.kind === "error") {
        setStatus(`Error: ${e.message}`);
        setRunning(false);
      }
    };
    try {
      const all = selected.size === objects.length;
      // `kind:name`: a MySQL trigger may share its name with a table.
      const names = all ? null : objects.filter((o) => selected.has(key(o))).map(key);
      jobRef.current = await ipc.dumpDatabase(
        profileId,
        namespace,
        path,
        normalizeDump(engine, { ...opts, tables: names }),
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
    setStatus("Cancelled");
  };

  const flags = dumpFlagsFor(engine);

  return (
    <Modal title={`Dump · ${label}`} wide onClose={onClose}>
      <p className="mb-2 text-[11px] text-zinc-500">
        A practical backup, not a full replacement for mysqldump / pg_dump: users and grants are not
        included{engine === "postgres" ? ", and sequences are not dumped" : ""}.
      </p>
      <div className="grid grid-cols-2 gap-4">
        <div>
          <div className="mb-3 flex gap-4 text-xs text-zinc-300">
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={opts.structure} onChange={(e) => set("structure", e.target.checked)} />
              Structure
            </label>
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={opts.data} onChange={(e) => set("data", e.target.checked)} />
              Data
            </label>
          </div>
          <Field label={`Objects (${selected.size}/${objects.length})`}>
            <div className="max-h-64 overflow-auto rounded border border-zinc-800 bg-zinc-950 p-2">
              {objects.length === 0 ? (
                <span className="text-xs text-zinc-600">No objects.</span>
              ) : (
                groups.map((g) => {
                  const on = g.items.every((it) => selected.has(key(it)));
                  return (
                    <div key={g.kind} className="mb-1">
                      <label className="flex items-center gap-1.5 py-0.5 text-[11px] font-medium uppercase text-zinc-500">
                        <input type="checkbox" checked={on} onChange={() => toggleGroup(g.items, !on)} />
                        {g.kind}s ({g.items.length})
                      </label>
                      {g.items.map((t) => (
                        <label key={key(t)} className="ml-4 flex items-center gap-1.5 py-0.5 text-xs text-zinc-300">
                          <input type="checkbox" checked={selected.has(key(t))} onChange={() => toggle(key(t))} />
                          {t.name}
                        </label>
                      ))}
                    </div>
                  );
                })
              )}
            </div>
          </Field>
        </div>
        <div className="text-xs text-zinc-300">
          <div className="mb-2 text-[11px] font-medium text-zinc-400">Options</div>
          {flags.map((f) => (
            <label key={f} className="mb-1.5 flex items-start gap-1.5" title={FLAG_LABELS[f].hint}>
              <input
                type="checkbox"
                className="mt-0.5"
                checked={opts[f]}
                onChange={(e) => set(f, e.target.checked)}
              />
              <span>
                {FLAG_LABELS[f].label}
                <span className="block text-[10px] text-zinc-500">{FLAG_LABELS[f].hint}</span>
              </span>
            </label>
          ))}
          <div className="mt-3">
            <Field label="Rows per INSERT">
              <input
                type="number"
                min={1}
                max={10000}
                className={inputCls}
                value={opts.rows_per_insert}
                onChange={(e) => set("rows_per_insert", Number(e.target.value))}
              />
            </Field>
            <p className="-mt-2 mb-3 text-[10px] text-zinc-500">
              Each INSERT is also kept under 1 MB, below MySQL&apos;s default max_allowed_packet.
            </p>
          </div>
          <label className="mb-1.5 flex items-center gap-1.5">
            <input type="checkbox" checked={opts.compress} onChange={(e) => set("compress", e.target.checked)} />
            Compress (gzip, .sql.gz)
          </label>
          <label className="mb-1.5 flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={opts.split_files}
              onChange={(e) => set("split_files", e.target.checked)}
            />
            One file per object (into a folder)
          </label>
        </div>
      </div>
      {status && (
        <div className="mb-3 whitespace-pre-wrap rounded bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-300">
          {status}
        </div>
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
            <button
              className={btnPrimary}
              onClick={() => void start()}
              disabled={selected.size === 0 || (!opts.structure && !opts.data)}
            >
              {opts.split_files ? "Choose folder & dump" : "Choose file & dump"}
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}
