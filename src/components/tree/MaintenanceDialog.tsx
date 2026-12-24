import { useEffect, useRef, useState } from "react";
import { maintenanceOps, maintenanceOutcome } from "../../lib/dbTools";
import { fetchText } from "../../lib/fetchRows";
import { ipc } from "../../lib/ipc";
import type { Engine, NamespacePath } from "../../types/db";
import { errorMessage, isCancelled } from "../../types/db";
import { btn, btnDanger, btnPrimary, Field, inputCls, Modal } from "../ui";
import { TablePicker } from "./TablePicker";

interface Outcome {
  table: string;
  state: "running" | "ok" | "failed" | "stopped";
  text: string;
}

/** Run one maintenance statement over many tables, one after the other. */
export function MaintenanceDialog({
  profileId,
  engine,
  namespace,
  tables,
  onClose,
}: {
  profileId: string;
  engine: Engine;
  namespace: NamespacePath;
  tables: string[];
  onClose: () => void;
}) {
  const ops = maintenanceOps(engine, namespace, "").filter((o) => !o.wholeDatabase);
  const [op, setOp] = useState(ops[0]?.label ?? "");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [log, setLog] = useState<Outcome[]>([]);
  const [busy, setBusy] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const stopped = useRef(false);
  const queryId = useRef<string | null>(null);
  const picked = tables.filter((t) => selected.has(t));

  // Leaving the dialog also ends the loop; the table in progress is finished by the server.
  useEffect(() => {
    stopped.current = false;
    return () => {
      stopped.current = true;
    };
  }, []);

  const run = async () => {
    stopped.current = false;
    setStopError(null);
    setBusy(true);
    setLog([]);
    for (const table of picked) {
      if (stopped.current) break;
      const sql = maintenanceOps(engine, namespace, table).find((o) => o.label === op)!.sql;
      const report = (o: Outcome) => setLog((l) => [...l.filter((x) => x.table !== table), o]);
      report({ table, state: "running", text: "running…" });
      queryId.current = crypto.randomUUID();
      try {
        const r = maintenanceOutcome(await fetchText(profileId, sql, { namespace, query_id: queryId.current }));
        report({ table, state: r.ok ? "ok" : "failed", text: r.text });
      } catch (e) {
        report(
          isCancelled(e)
            ? { table, state: "stopped", text: "stopped" }
            : { table, state: "failed", text: errorMessage(e) },
        );
      }
    }
    queryId.current = null;
    setBusy(false);
  };

  const stop = async () => {
    stopped.current = true;
    try {
      if (queryId.current) await ipc.cancelQuery(profileId, queryId.current);
    } catch (e) {
      setStopError(`The current table could not be stopped; the rest will not run. ${errorMessage(e)}`);
    }
  };

  const failed = log.filter((o) => o.state === "failed").length;
  const finished = log.filter((o) => o.state === "ok" || o.state === "failed").length;

  return (
    <Modal
      title={`Maintain tables · ${namespace.schema ?? namespace.database ?? "main"}`}
      wide
      onClose={() => !busy && onClose()}
    >
      <div className="flex gap-4">
        <TablePicker tables={tables} selected={selected} onChange={setSelected} disabled={busy} />
        <div className="min-w-0 flex-1">
          <Field label="Operation">
            <select className={inputCls} value={op} disabled={busy} onChange={(e) => setOp(e.target.value)}>
              {ops.map((o) => (
                <option key={o.label}>{o.label}</option>
              ))}
            </select>
          </Field>
          {/OPTIMIZE|REINDEX|REPAIR/.test(op) && (
            <p className="mb-2 text-[11px] text-amber-400">
              {op} can lock a table against writing while it runs, for a long time on a large one.
            </p>
          )}
          <div className="h-52 overflow-auto rounded border border-zinc-800 text-xs">
            {log.length === 0 && <p className="p-2 text-zinc-600">Results per table appear here.</p>}
            {log.map((o) => (
              <div key={o.table} className="flex gap-2 border-b border-zinc-800/60 px-2 py-1">
                <span className="w-40 shrink-0 truncate font-mono text-zinc-300" title={o.table}>
                  {o.table}
                </span>
                <span
                  className={
                    o.state === "failed" ? "text-red-400" : o.state === "ok" ? "text-zinc-400" : "text-amber-400"
                  }
                >
                  {o.text}
                </span>
              </div>
            ))}
          </div>
          {finished > 0 && (
            <p className="mt-1 text-[11px] text-zinc-500">
              {finished} done{failed > 0 ? `, ${failed} with errors` : ""}
            </p>
          )}
          {stopError && <p className="mt-1 text-[11px] text-red-400">{stopError}</p>}
        </div>
      </div>
      <div className="mt-3 flex justify-end gap-2">
        {busy ? (
          <button className={btnDanger} onClick={() => void stop()}>
            ■ Stop
          </button>
        ) : (
          <button className={btn} onClick={onClose}>
            Close
          </button>
        )}
        <button className={btnPrimary} disabled={busy || picked.length === 0} onClick={() => void run()}>
          Run on {picked.length} table{picked.length === 1 ? "" : "s"}
        </button>
      </div>
    </Modal>
  );
}
