import { useEffect, useMemo, useState } from "react";
import { cellText, fetchRows } from "../../lib/fetchRows";
import { ipc } from "../../lib/ipc";
import { emptyTable, forEditing, tableProblems } from "../../lib/tableDef";
import { useConnections } from "../../stores/connections";
import { confirmAction } from "../../stores/settings";
import { useTabs, type Tab } from "../../stores/tabs";
import { nsKey, useTree } from "../../stores/tree";
import type { DdlPlan, TableDef } from "../../types/db";
import { errorMessage } from "../../types/db";
import { ColumnsEditor } from "../designer/ColumnsEditor";
import { CheckEditor, FkEditor, IndexEditor } from "../designer/KeysEditors";
import { OptionsEditor } from "../designer/OptionsEditor";
import { useMysqlCharsets } from "../tree/ObjectDialogs";
import { btn, btnDanger, btnPrimary, ErrorBanner, inputCls, Modal, Spinner } from "../ui";

type Section = "columns" | "indexes" | "fks" | "checks" | "options";

/** Table designer: every part of a table, with the generated DDL shown before it runs. */
export function DesignerTab({ tab }: { tab: Tab }) {
  const profile = useConnections((s) => s.profiles.find((p) => p.id === tab.profileId));
  const close = useTabs((s) => s.close);
  const [original, setOriginal] = useState<TableDef | null>(null);
  const [def, setDef] = useState<TableDef>(emptyTable);
  const [section, setSection] = useState<Section>("columns");
  const [preview, setPreview] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [storageEngines, setStorageEngines] = useState<string[]>([]);
  const [pgCollations, setPgCollations] = useState<string[]>([]);

  const namespace = tab.payload.namespace ?? tab.payload.entity?.namespace ?? {};
  const entity = tab.payload.entity;
  const profileId = profile?.id;
  const engine = profile?.engine;
  const mysql = engine === "mysql" || engine === "mariadb";
  const { charsets, collations } = useMysqlCharsets(profileId ?? "", mysql && !!profileId);
  const entities = useTree((s) => (profileId ? s.entities[nsKey(profileId, namespace)] : undefined));
  const tables = useMemo(() => (entities ?? []).filter((e) => e.kind === "table").map((e) => e.name), [entities]);

  // Load an existing table into the designer.
  useEffect(() => {
    if (!profileId || !entity) return;
    let stale = false;
    setLoading(true);
    ipc
      .tableDef(profileId, entity)
      .then((loaded) => {
        if (stale) return;
        const editable = forEditing(loaded);
        setOriginal(editable);
        setDef(editable);
        setLoadedOnce(true);
      })
      .catch((e) => !stale && setError(errorMessage(e)))
      .finally(() => !stale && setLoading(false));
    return () => {
      stale = true;
    };
  }, [profileId, entity]);

  // Suggestions only: without them the fields still accept typed values.
  useEffect(() => {
    if (!profileId) return;
    let stale = false;
    if (mysql) {
      fetchRows(profileId, "SHOW ENGINES", { batch_size: 100 })
        .then((rows) => {
          const names = rows
            .filter((r) => /^(yes|default)$/i.test(cellText(r[1]) ?? ""))
            .map((r) => cellText(r[0]) ?? "")
            .filter(Boolean);
          if (!stale) setStorageEngines(names.sort());
        })
        .catch(() => {});
    } else if (engine === "postgres") {
      fetchRows(profileId, "SELECT DISTINCT collname::text FROM pg_collation ORDER BY 1", { batch_size: 5000 })
        .then((rows) => !stale && setPgCollations(rows.map((r) => cellText(r[0]) ?? "").filter(Boolean)))
        .catch(() => {});
    }
    return () => {
      stale = true;
    };
  }, [profileId, engine, mysql]);

  if (!profile || !engine) return null;
  if (loading) return <Spinner />;
  // Never offer an empty form for a table that could not be read.
  if (entity && !loadedOnce) return error ? <ErrorBanner message={error} /> : <Spinner />;

  const generate = async () => {
    setError(null);
    setNotice(null);
    const problems = tableProblems(def);
    if (problems.length) {
      setError(problems.join("\n"));
      return;
    }
    setBusy(true);
    try {
      const plan: DdlPlan = original
        ? { kind: "Alter", namespace, from: original, to: def }
        : { kind: "Create", namespace, table: def };
      const stmts = await ipc.generateDdl(profile.id, plan);
      if (stmts.length === 0) setNotice("Nothing has changed.");
      else setPreview(stmts);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    if (!preview) return;
    setBusy(true);
    try {
      await ipc.applyDdl(profile.id, preview);
      setPreview(null);
      void useTree.getState().loadEntities(profile.id, namespace).catch(() => {});
      close(tab.id);
    } catch (e) {
      setPreview(null);
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const sections: { id: Section; label: string; count?: number }[] = [
    { id: "columns", label: "Columns", count: def.columns.length },
    { id: "indexes", label: "Indexes", count: def.indexes.length },
    { id: "fks", label: "Foreign keys", count: def.foreign_keys.length },
    { id: "checks", label: "Checks", count: def.checks.length },
    { id: "options", label: "Options" },
  ];
  const listId = `designer-${tab.id}`;
  const columnNames = def.columns.map((c) => c.name).filter(Boolean);
  const changed = original ? def !== original : true;

  return (
    <div className="flex h-full flex-col p-3">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <label className="text-xs text-zinc-400" htmlFor={`${listId}-name`}>
          Table name
        </label>
        <input
          id={`${listId}-name`}
          className={`${inputCls} max-w-60`}
          value={def.name}
          onChange={(e) => setDef((d) => ({ ...d, name: e.target.value }))}
        />
        <div className="flex rounded border border-zinc-700 text-xs">
          {sections.map((s) => (
            <button
              key={s.id}
              className={`px-3 py-1 ${section === s.id ? "bg-sky-800 text-white" : "text-zinc-400 hover:bg-zinc-800"}`}
              onClick={() => setSection(s.id)}
            >
              {s.label}
              {s.count ? <span className="ml-1 opacity-60">{s.count}</span> : null}
            </button>
          ))}
        </div>
        <button className={btnPrimary} onClick={() => void generate()} disabled={busy || !changed}>
          {busy ? "Working…" : "Review SQL…"}
        </button>
        {original && (
          <button
            className={btn}
            disabled={!changed}
            onClick={async () => {
              if (!(await confirmAction("Discard the changes made in this designer?"))) return;
              setDef(original);
              setError(null);
              setNotice(null);
            }}
          >
            Discard changes
          </button>
        )}
        {notice && <span className="text-xs text-zinc-400">{notice}</span>}
      </div>

      {error && <ErrorBanner message={error} />}
      {def.warnings.length > 0 && (
        <div className="mb-2 rounded border border-amber-900 bg-amber-950/30 px-3 py-2 text-xs text-amber-300">
          The designer cannot show or change these parts of the table: {def.warnings.join("; ")}
          {engine === "sqlite" ? ". Changes that need SQLite to rebuild the table are refused." : "."}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto rounded border border-zinc-800">
        {section === "columns" && (
          <ColumnsEditor
            def={def}
            engine={engine}
            existing={!!original}
            collations={mysql ? collations.map((c) => c.name) : engine === "sqlite" ? ["BINARY", "NOCASE", "RTRIM"] : pgCollations}
            listId={listId}
            onError={setError}
            onChange={setDef}
          />
        )}
        {section === "indexes" && (
          <IndexEditor
            engine={engine}
            indexes={def.indexes}
            columns={columnNames}
            onChange={(indexes) => setDef((d) => ({ ...d, indexes }))}
          />
        )}
        {section === "fks" && (
          <FkEditor
            engine={engine}
            fks={def.foreign_keys}
            columns={columnNames}
            tables={tables}
            listId={listId}
            onChange={(foreign_keys) => setDef((d) => ({ ...d, foreign_keys }))}
          />
        )}
        {section === "checks" && (
          <CheckEditor checks={def.checks} onChange={(checks) => setDef((d) => ({ ...d, checks }))} />
        )}
        {section === "options" && (
          <OptionsEditor
            engine={engine}
            options={def.options}
            existing={!!original}
            storageEngines={storageEngines}
            charsets={charsets}
            collations={collations}
            onChange={(options) => setDef((d) => ({ ...d, options }))}
          />
        )}
      </div>

      {preview && (
        <Modal title="Review SQL" wide onClose={() => !busy && setPreview(null)}>
          <p className="mb-2 text-xs text-zinc-400">
            {mysql && preview.length > 1
              ? "These statements run in order. MySQL cannot undo the earlier ones if a later one fails."
              : "These statements run in order:"}
          </p>
          <pre className="max-h-[55vh] overflow-auto whitespace-pre-wrap rounded bg-zinc-950 p-3 font-mono text-xs text-zinc-300">
            {preview.join(";\n\n")}
          </pre>
          <div className="mt-3 flex justify-end gap-2">
            <button className={btn} disabled={busy} onClick={() => setPreview(null)}>
              Cancel
            </button>
            <button className={btnDanger} disabled={busy} onClick={() => void apply()}>
              {busy ? "Running…" : "Execute"}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
