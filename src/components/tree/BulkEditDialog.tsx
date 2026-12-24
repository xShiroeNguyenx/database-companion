// Apply one change to many tables at once: move to another database/schema,
// reset AUTO_INCREMENT, change storage engine or character set (MySQL).

import { useEffect, useMemo, useState } from "react";
import { bulkOpsFor, bulkTableStatements, type BulkOp } from "../../lib/dbTools";
import { cellText, fetchRows } from "../../lib/fetchRows";
import { ipc } from "../../lib/ipc";
import type { Engine, NamespacePath } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, btnDanger, Field, inputCls, Modal } from "../ui";
import { useMysqlCharsets } from "./ObjectDialogs";

const OP_LABELS: Record<BulkOp["kind"], string> = {
  move: "Move to another database",
  autoinc: "Reset AUTO_INCREMENT",
  engine: "Change storage engine",
  charset: "Change character set / collation",
};

export function BulkEditDialog({
  profileId,
  engine,
  namespace,
  tables,
  targets,
  onDone,
  onClose,
}: {
  profileId: string;
  engine: Engine;
  namespace: NamespacePath;
  /** Every table of the namespace. */
  tables: string[];
  /** Databases (MySQL) or schemas (PostgreSQL) tables can be moved to. */
  targets: string[];
  onDone: (movedTo: string | null) => void;
  onClose: () => void;
}) {
  const mysql = engine === "mysql" || engine === "mariadb";
  const ops = bulkOpsFor(engine);
  const [kind, setKind] = useState<BulkOp["kind"]>(ops[0] ?? "move");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [target, setTarget] = useState("");
  const [autoinc, setAutoinc] = useState("1");
  const [storage, setStorage] = useState("InnoDB");
  const [engines, setEngines] = useState<string[]>([]);
  const [charset, setCharset] = useState("utf8mb4");
  const [collation, setCollation] = useState("");
  const [convert, setConvert] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { charsets, collations, error: listError } = useMysqlCharsets(profileId, mysql && kind === "charset");

  useEffect(() => {
    if (!mysql || kind !== "engine" || engines.length) return;
    fetchRows(profileId, "SHOW ENGINES", { batch_size: 100 })
      .then((rows) =>
        setEngines(
          rows
            .filter((r) => /^(yes|default)$/i.test(cellText(r[1]) ?? ""))
            .map((r) => cellText(r[0]) ?? "")
            .filter(Boolean),
        ),
      )
      .catch((e) => setError(`Could not list storage engines: ${errorMessage(e)}`));
  }, [mysql, kind, engines.length, profileId]);

  const current = mysql ? namespace.database : namespace.schema;
  const f = filter.trim().toLowerCase();
  const visible = tables.filter((t) => !f || t.toLowerCase().includes(f));

  const op: BulkOp =
    kind === "move"
      ? { kind, target }
      : kind === "autoinc"
        ? { kind, value: autoinc }
        : kind === "engine"
          ? { kind, engine: storage }
          : { kind, charset, collation, convert };
  const built = useMemo(
    () => bulkTableStatements(engine, namespace, tables.filter((t) => selected.has(t)), op),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [engine, namespace, tables, selected, kind, target, autoinc, storage, charset, collation, convert],
  );

  const run = async () => {
    if (!("statements" in built)) return;
    setBusy(true);
    setError(null);
    try {
      await ipc.applyDdl(profileId, built.statements);
      onDone(kind === "move" ? target : null);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const toggleAll = (on: boolean) =>
    setSelected((s) => {
      const next = new Set(s);
      for (const t of visible) {
        if (on) next.add(t);
        else next.delete(t);
      }
      return next;
    });

  return (
    <Modal title={`Bulk table edit · ${current ?? ""}`} wide onClose={() => !busy && onClose()}>
      <div className="flex gap-4">
        <div className="w-56 shrink-0">
          <input
            className={`${inputCls} mb-1`}
            placeholder="filter tables"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <div className="mb-1 flex gap-2 text-[11px] text-zinc-500">
            <button className="hover:text-zinc-300" onClick={() => toggleAll(true)}>
              select all
            </button>
            <button className="hover:text-zinc-300" onClick={() => toggleAll(false)}>
              none
            </button>
            <span className="ml-auto">{selected.size} selected</span>
          </div>
          <div className="h-64 overflow-auto rounded border border-zinc-800 p-1 text-xs">
            {visible.map((t) => (
              <label key={t} className="flex items-center gap-1.5 px-1 py-0.5 hover:bg-zinc-800/50">
                <input
                  type="checkbox"
                  checked={selected.has(t)}
                  onChange={(e) =>
                    setSelected((s) => {
                      const next = new Set(s);
                      if (e.target.checked) next.add(t);
                      else next.delete(t);
                      return next;
                    })
                  }
                />
                <span className="truncate font-mono">{t}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="min-w-0 flex-1">
          <Field label="Change">
            <select className={inputCls} value={kind} onChange={(e) => setKind(e.target.value as BulkOp["kind"])}>
              {ops.map((o) => (
                <option key={o} value={o}>
                  {o === "move" && !mysql ? "Move to another schema" : OP_LABELS[o]}
                </option>
              ))}
            </select>
          </Field>
          {kind === "move" && (
            <Field label={mysql ? "Target database" : "Target schema"}>
              <select className={inputCls} value={target} onChange={(e) => setTarget(e.target.value)}>
                <option value="">—</option>
                {targets
                  .filter((t) => t !== current)
                  .map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
              </select>
            </Field>
          )}
          {kind === "autoinc" && (
            <Field label="Next AUTO_INCREMENT value">
              <input className={inputCls} value={autoinc} onChange={(e) => setAutoinc(e.target.value)} />
            </Field>
          )}
          {kind === "engine" && (
            <Field label="Storage engine">
              <select className={inputCls} value={storage} onChange={(e) => setStorage(e.target.value)}>
                {(engines.length ? engines : [storage]).map((x) => (
                  <option key={x} value={x}>
                    {x}
                  </option>
                ))}
              </select>
            </Field>
          )}
          {kind === "charset" && (
            <>
              <Field label="Character set">
                <select
                  className={inputCls}
                  value={charset}
                  onChange={(e) => {
                    setCharset(e.target.value);
                    setCollation("");
                  }}
                >
                  {(charsets.length ? charsets : [charset]).map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Collation">
                <select className={inputCls} value={collation} onChange={(e) => setCollation(e.target.value)}>
                  <option value="">(default for the character set)</option>
                  {collations
                    .filter((c) => c.charset === charset)
                    .map((c) => (
                      <option key={c.name} value={c.name}>
                        {c.name}
                      </option>
                    ))}
                </select>
              </Field>
              <label className="mb-2 flex items-start gap-1.5 text-xs text-zinc-400">
                <input type="checkbox" checked={convert} onChange={(e) => setConvert(e.target.checked)} />
                <span>
                  Convert existing columns and data (CONVERT TO). Unchecked only changes the table default for new
                  columns.
                </span>
              </label>
            </>
          )}
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-zinc-950 p-2 font-mono text-[11px] text-zinc-300">
            {"statements" in built ? built.statements.join(";\n") + ";" : built.error}
          </pre>
          {kind === "move" && mysql && (
            <p className="mt-1 text-[11px] text-zinc-500">
              MySQL refuses to move a table that has triggers to another database (drop and recreate them).
              Views and routines that name a moved table are not rewritten.
            </p>
          )}
        </div>
      </div>
      {(error ?? listError) && (
        <div className="mt-2 rounded bg-red-950/60 px-2 py-1 text-xs text-red-300">{error ?? listError}</div>
      )}
      <div className="mt-3 flex justify-end gap-2">
        <button className={btn} onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button className={btnDanger} disabled={!("statements" in built) || busy} onClick={() => void run()}>
          {busy ? "Running…" : "Execute"}
        </button>
      </div>
    </Modal>
  );
}
