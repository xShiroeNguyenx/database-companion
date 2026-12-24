import { useEffect, useState } from "react";
import { copyDataSql, copyDefinition, type CopyOptions } from "../../lib/copyTable";
import { ipc } from "../../lib/ipc";
import type { Engine, NamespacePath, TableDef } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, btnDanger, btnPrimary, ErrorBanner, Field, inputCls, Modal, Spinner } from "../ui";

/** Copy a table with a choice of parts and rows; shows the statements before running them. */
export function CopyTableDialog({
  profileId,
  engine,
  namespace,
  table,
  targets,
  onDone,
  onClose,
}: {
  profileId: string;
  engine: Engine;
  namespace: NamespacePath;
  table: string;
  /** Databases or schemas of this connection. */
  targets: string[];
  onDone: (target: NamespacePath) => void;
  onClose: () => void;
}) {
  const wrap = (name: string): NamespacePath => (namespace.schema ? { schema: name } : { database: name });
  const [def, setDef] = useState<TableDef | null>(null);
  const [o, setO] = useState<CopyOptions>({
    name: `${table}_copy`,
    target: namespace,
    indexes: true,
    foreignKeys: true,
    checks: true,
    data: true,
    where: "",
  });
  const [review, setReview] = useState<{ ddl: string[]; data: string[] } | null>(null);
  const [created, setCreated] = useState(false);
  const [queryId, setQueryId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<CopyOptions>) => setO((x) => ({ ...x, ...patch }));

  useEffect(() => {
    let gone = false;
    ipc
      .tableDef(profileId, { namespace, name: table })
      .then((d) => !gone && setDef(d))
      .catch((e) => !gone && setError(errorMessage(e)));
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileId, table]);

  const current = namespace.schema ?? namespace.database ?? "";
  const target = o.target.schema ?? o.target.database ?? "";
  const name = o.name.trim();
  const problem = !name
    ? "Enter a name for the copy."
    : target === current && name.toLowerCase() === table.toLowerCase()
      ? "The copy needs another name or place."
      : null;

  const preview = async () => {
    if (!def) return;
    setError(null);
    const opts = { ...o, name };
    try {
      setReview({
        ddl: await ipc.generateDdl(profileId, {
          kind: "Create",
          namespace: opts.target,
          table: copyDefinition(engine, namespace, def, opts),
        }),
        data: copyDataSql(engine, namespace, def, opts),
      });
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const run = async () => {
    if (!review) return;
    setBusy(true);
    setError(null);
    let made = created;
    try {
      if (!made) {
        await ipc.applyDdl(profileId, review.ddl);
        made = true;
        setCreated(true);
        onDone(o.target);
      }
      // Separate from the DDL so that copying many rows can be stopped.
      for (const text of review.data) {
        const query_id = crypto.randomUUID();
        setQueryId(query_id);
        await ipc.executeQuery(profileId, { kind: "Sql", text }, { namespace, query_id });
      }
      onDone(o.target);
      onClose();
    } catch (e) {
      setError(made ? `The table was created, but its rows were not copied: ${errorMessage(e)}` : errorMessage(e));
    } finally {
      setQueryId(null);
      setBusy(false);
    }
  };

  const check = (key: "indexes" | "foreignKeys" | "checks" | "data", label: string, count?: number) => (
    <label className={`flex items-center gap-1.5 ${count === 0 ? "opacity-40" : ""}`}>
      <input
        type="checkbox"
        disabled={count === 0}
        checked={o[key] && count !== 0}
        onChange={(e) => set({ [key]: e.target.checked })}
      />
      {label}
      {count !== undefined && <span className="text-zinc-600">({count})</span>}
    </label>
  );

  return (
    <Modal title={`Copy table · ${table}`} wide={review !== null} onClose={() => !busy && onClose()}>
      {error && <ErrorBanner message={error} />}
      {!def && !error && <Spinner />}
      {def && !review && (
        <>
          <Field label="New name">
            <input className={inputCls} autoFocus value={o.name} onChange={(e) => set({ name: e.target.value })} />
          </Field>
          {targets.length > 1 && (
            <Field label={namespace.schema ? "Schema" : "Database"}>
              <select className={inputCls} value={target} onChange={(e) => set({ target: wrap(e.target.value) })}>
                {targets.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </Field>
          )}
          <div className="mb-3 grid grid-cols-2 gap-1 text-xs text-zinc-300">
            {check("indexes", "Indexes", def.indexes.length)}
            {check("foreignKeys", "Foreign keys", def.foreign_keys.length)}
            {check("checks", "Check constraints", def.checks.length)}
            {check("data", "Rows")}
          </div>
          {o.data && (
            <Field label="Only rows where (optional)">
              <input
                className={`${inputCls} font-mono`}
                placeholder="created_at >= '2026-01-01'"
                value={o.where}
                onChange={(e) => set({ where: e.target.value })}
              />
            </Field>
          )}
          {(def.triggers.length > 0 || def.warnings.length > 0) && (
            <div className="mb-3 rounded border border-amber-900 bg-amber-950/30 px-2 py-1 text-[11px] text-amber-300">
              Not copied:
              <ul className="ml-4 list-disc">
                {def.triggers.length > 0 && <li>{def.triggers.length} trigger(s)</li>}
                {def.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          )}
          <div className="flex items-center justify-end gap-2">
            {problem && <span className="mr-auto text-[11px] text-amber-400">{problem}</span>}
            <button className={btn} onClick={onClose}>
              Cancel
            </button>
            <button className={btnPrimary} disabled={!!problem} onClick={() => void preview()}>
              Review SQL…
            </button>
          </div>
        </>
      )}
      {review && (
        <>
          <pre className="max-h-[50vh] overflow-auto whitespace-pre-wrap rounded bg-zinc-950 p-3 font-mono text-xs text-zinc-300">
            {[...(created ? [] : review.ddl), ...review.data].join(";\n")};
          </pre>
          <div className="mt-3 flex justify-end gap-2">
            {queryId && (
              <button
                className={btnDanger}
                onClick={() => void ipc.cancelQuery(profileId, queryId).catch((e) => setError(errorMessage(e)))}
              >
                ■ Stop
              </button>
            )}
            <button
              className={btn}
              disabled={busy}
              onClick={() => {
                if (created) onClose();
                else setReview(null);
              }}
            >
              {created ? "Close" : "Back"}
            </button>
            <button className={btnPrimary} disabled={busy} onClick={() => void run()}>
              {busy ? "Copying…" : created ? "Copy the rows again" : "Execute"}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
