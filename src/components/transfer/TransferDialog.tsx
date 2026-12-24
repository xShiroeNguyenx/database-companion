import { useEffect, useRef, useState } from "react";
import { ipc } from "../../lib/ipc";
import { useConnections } from "../../stores/connections";
import type { Namespace, NamespacePath, ProgressEvent } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, btnPrimary, Field, inputCls, Modal } from "../ui";

interface Props {
  onClose: () => void;
  /** Pre-fill the source side. */
  initial?: { profileId: string; namespace: NamespacePath };
}

function nsPathOf(n: Namespace): NamespacePath {
  return n.kind === "schema" ? { schema: n.name } : { database: n.name };
}

const nsName = (ns: NamespacePath) => ns.schema ?? ns.database ?? "";

export function TransferDialog({ onClose, initial }: Props) {
  const { profiles, states } = useConnections();
  const connected = profiles.filter((p) => states[p.id]?.connected && p.engine !== "redis");

  const [srcProfile, setSrcProfile] = useState(initial?.profileId ?? connected[0]?.id ?? "");
  const [destProfile, setDestProfile] = useState(connected[0]?.id ?? "");
  const [srcNamespaces, setSrcNamespaces] = useState<Namespace[]>([]);
  const [destNamespaces, setDestNamespaces] = useState<Namespace[]>([]);
  const [srcNs, setSrcNs] = useState(initial ? nsName(initial.namespace) : "");
  const [destNs, setDestNs] = useState("");
  const [tables, setTables] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [createTables, setCreateTables] = useState(true);
  const [status, setStatus] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState(false);
  const jobRef = useRef<string | null>(null);

  const loadNs = async (profileId: string, set: (n: Namespace[]) => void) => {
    if (!profileId) return;
    try {
      set(await ipc.listNamespaces(profileId));
    } catch (e) {
      setStatus(errorMessage(e));
    }
  };

  useEffect(() => {
    void loadNs(srcProfile, setSrcNamespaces);
  }, [srcProfile]);
  useEffect(() => {
    void loadNs(destProfile, setDestNamespaces);
  }, [destProfile]);

  // Load source tables when source profile + namespace are set.
  useEffect(() => {
    const ns = srcNamespaces.find((n) => n.name === srcNs);
    if (!srcProfile || !ns) {
      setTables([]);
      setSelected(new Set());
      return;
    }
    void (async () => {
      try {
        const ents = await ipc.listEntities(srcProfile, nsPathOf(ns));
        const names = ents.filter((e) => e.kind === "table").map((e) => e.name);
        setTables(names);
        setSelected(new Set(names));
      } catch (e) {
        setStatus(errorMessage(e));
      }
    })();
  }, [srcProfile, srcNs, srcNamespaces]);

  const toggle = (name: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(name)) n.delete(name);
      else n.add(name);
      return n;
    });

  const srcEngine = profiles.find((p) => p.id === srcProfile)?.engine;
  const destEngine = profiles.find((p) => p.id === destProfile)?.engine;
  const norm = (e?: string) => (e === "mariadb" ? "mysql" : e);
  const engineMismatch = srcEngine && destEngine && norm(srcEngine) !== norm(destEngine);

  const start = async () => {
    const sNs = srcNamespaces.find((n) => n.name === srcNs);
    const dNs = destNamespaces.find((n) => n.name === destNs);
    if (!sNs || !dNs || selected.size === 0) return;
    setRunning(true);
    setDone(false);
    setStatus("Starting…");
    const onProgress = (e: ProgressEvent) => {
      if (e.kind === "progress") setStatus(`${e.rows.toLocaleString()} rows copied…`);
      if (e.kind === "done") {
        setStatus(`Done — ${e.rows.toLocaleString()} rows copied`);
        setRunning(false);
        setDone(true);
      }
      if (e.kind === "error") {
        setStatus(`Error: ${e.message}`);
        setRunning(false);
      }
    };
    try {
      jobRef.current = await ipc.dataTransfer(
        {
          src_profile: srcProfile,
          src_namespace: nsPathOf(sNs),
          tables: [...selected],
          dest_profile: destProfile,
          dest_namespace: nsPathOf(dNs),
          create_tables: createTables,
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
    setStatus("Cancelled");
  };

  const profileSelect = (value: string, onChange: (v: string) => void) => (
    <select className={inputCls} value={value} onChange={(e) => onChange(e.target.value)} disabled={running}>
      <option value="">—</option>
      {connected.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name} ({p.engine})
        </option>
      ))}
    </select>
  );

  const nsSelect = (value: string, list: Namespace[], onChange: (v: string) => void) => (
    <select className={inputCls} value={value} onChange={(e) => onChange(e.target.value)} disabled={running}>
      <option value="">—</option>
      {list.map((n) => (
        <option key={n.name} value={n.name}>
          {n.name}
        </option>
      ))}
    </select>
  );

  return (
    <Modal title="Data transfer" wide onClose={onClose}>
      <p className="mb-2 text-[11px] text-amber-500/80">
        Same-engine only (v1). Cells over 4KB are truncated. Existing destination rows are kept.
      </p>
      <div className="grid grid-cols-2 gap-4">
        <div>
          <div className="mb-1 text-[11px] font-semibold uppercase text-zinc-500">Source</div>
          <Field label="Connection">{profileSelect(srcProfile, setSrcProfile)}</Field>
          <Field label="Namespace">{nsSelect(srcNs, srcNamespaces, setSrcNs)}</Field>
        </div>
        <div>
          <div className="mb-1 text-[11px] font-semibold uppercase text-zinc-500">Destination</div>
          <Field label="Connection">{profileSelect(destProfile, setDestProfile)}</Field>
          <Field label="Namespace">{nsSelect(destNs, destNamespaces, setDestNs)}</Field>
        </div>
      </div>

      {engineMismatch && (
        <div className="mb-2 rounded bg-amber-950/50 px-3 py-1.5 text-xs text-amber-300">
          Cross-engine transfer: column types are mapped best-effort ({srcEngine} → {destEngine}).
          Review the created tables afterwards.
        </div>
      )}

      <label className="mb-2 flex items-center gap-2 text-xs text-zinc-300">
        <input type="checkbox" checked={createTables} onChange={(e) => setCreateTables(e.target.checked)} />
        Create tables on destination
      </label>

      <Field label={`Tables (${selected.size}/${tables.length})`}>
        <div className="max-h-40 overflow-auto rounded border border-zinc-800 bg-zinc-950 p-2">
          {tables.length === 0 ? (
            <span className="text-xs text-zinc-600">Pick a source namespace.</span>
          ) : (
            tables.map((t) => (
              <label key={t} className="flex items-center gap-1.5 py-0.5 text-xs text-zinc-300">
                <input type="checkbox" checked={selected.has(t)} onChange={() => toggle(t)} />
                {t}
              </label>
            ))
          )}
        </div>
      </Field>

      {status && (
        <div className="mb-3 rounded bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-300">{status}</div>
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
              disabled={
                !srcProfile || !destProfile || !srcNs || !destNs || selected.size === 0
              }
            >
              Start transfer
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}
