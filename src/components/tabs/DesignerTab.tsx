import { useEffect, useState } from "react";
import { ipc } from "../../lib/ipc";
import { useConnections } from "../../stores/connections";
import { useTabs, type Tab } from "../../stores/tabs";
import type { ColumnDef, DdlPlan, FkDef, IndexDef, TableDef } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, btnDanger, btnPrimary, ErrorBanner, inputCls, Modal } from "../ui";

const TYPE_SUGGESTIONS: Record<string, string[]> = {
  sqlite: ["INTEGER", "TEXT", "REAL", "BLOB", "NUMERIC"],
  mysql: ["INT", "BIGINT", "VARCHAR(255)", "TEXT", "DATETIME", "DECIMAL(10,2)", "TINYINT(1)", "JSON"],
  mariadb: ["INT", "BIGINT", "VARCHAR(255)", "TEXT", "DATETIME", "DECIMAL(10,2)", "TINYINT(1)", "JSON"],
  postgres: ["integer", "bigint", "text", "varchar(255)", "timestamp", "numeric(10,2)", "boolean", "jsonb", "uuid"],
};

function emptyColumn(): ColumnDef {
  return {
    name: "",
    original_name: null,
    data_type: "",
    nullable: true,
    default: null,
    is_pk: false,
    auto_increment: false,
  };
}

/** Table designer: columns / indexes / FKs with generated-DDL preview. */
export function DesignerTab({ tab }: { tab: Tab }) {
  const profile = useConnections((s) => s.profiles.find((p) => p.id === tab.profileId));
  const close = useTabs((s) => s.close);
  const [original, setOriginal] = useState<TableDef | null>(null);
  const [def, setDef] = useState<TableDef>({ name: "", columns: [emptyColumn()], indexes: [], foreign_keys: [] });
  const [section, setSection] = useState<"columns" | "indexes" | "fks">("columns");
  const [preview, setPreview] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const namespace = tab.payload.namespace ?? tab.payload.entity?.namespace ?? {};
  const existingEntity = tab.payload.entity;

  // Load an existing table into the designer.
  useEffect(() => {
    if (!profile || !existingEntity) return;
    setLoading(true);
    ipc
      .describeEntity(profile.id, existingEntity)
      .then((meta) => {
        const loaded: TableDef = {
          name: existingEntity.name,
          columns: meta.columns.map((c) => ({
            name: c.name,
            original_name: c.name,
            data_type: c.data_type,
            nullable: c.nullable,
            default: c.default,
            is_pk: c.is_pk,
            auto_increment: (c.extra ?? "").toLowerCase().includes("auto_increment"),
          })),
          indexes: meta.indexes.map((i) => ({ name: i.name, columns: i.columns, unique: i.unique })),
          foreign_keys: meta.foreign_keys.map((f) => ({
            name: f.name,
            columns: f.columns,
            ref_table: f.ref_table,
            ref_columns: f.ref_columns,
            on_delete: null,
            on_update: null,
          })),
        };
        setOriginal(structuredClone(loaded));
        setDef(loaded);
      })
      .catch((e) => setError(errorMessage(e)))
      .finally(() => setLoading(false));
  }, [profile, existingEntity]);

  if (!profile) return null;
  const types = TYPE_SUGGESTIONS[profile.engine] ?? [];

  const generate = async () => {
    setError(null);
    try {
      const plan: DdlPlan = original
        ? { kind: "Alter", namespace, from: original, to: def }
        : { kind: "Create", namespace, table: def };
      const stmts = await ipc.generateDdl(profile.id, plan);
      if (stmts.length === 0) {
        setError("No changes.");
        return;
      }
      setPreview(stmts);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const apply = async () => {
    if (!preview) return;
    try {
      await ipc.applyDdl(profile.id, preview);
      setPreview(null);
      close(tab.id);
    } catch (e) {
      setPreview(null);
      setError(errorMessage(e));
    }
  };

  const setCol = (i: number, patch: Partial<ColumnDef>) =>
    setDef((d) => ({
      ...d,
      columns: d.columns.map((c, j) => (j === i ? { ...c, ...patch } : c)),
    }));

  return (
    <div className="flex h-full flex-col p-3">
      <div className="mb-3 flex items-center gap-3">
        <label className="text-xs text-zinc-400">Table name</label>
        <input
          className={`${inputCls} max-w-60`}
          value={def.name}
          onChange={(e) => setDef((d) => ({ ...d, name: e.target.value }))}
        />
        <div className="flex rounded border border-zinc-700 text-xs">
          {(["columns", "indexes", "fks"] as const).map((s) => (
            <button
              key={s}
              className={`px-3 py-1 ${section === s ? "bg-sky-800 text-white" : "text-zinc-400 hover:bg-zinc-800"}`}
              onClick={() => setSection(s)}
            >
              {s === "fks" ? "Foreign keys" : s}
            </button>
          ))}
        </div>
        <button className={btnPrimary} onClick={() => void generate()} disabled={loading || !def.name}>
          Generate SQL…
        </button>
      </div>

      {error && <ErrorBanner message={error} />}

      <div className="min-h-0 flex-1 overflow-auto rounded border border-zinc-800">
        {section === "columns" && (
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-zinc-950 text-zinc-400">
              <tr>
                <th className="px-2 py-1.5 text-left">Name</th>
                <th className="px-2 py-1.5 text-left">Type</th>
                <th className="px-2 py-1.5">Nullable</th>
                <th className="px-2 py-1.5">PK</th>
                <th className="px-2 py-1.5">Auto inc</th>
                <th className="px-2 py-1.5 text-left">Default</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {def.columns.map((c, i) => (
                <tr key={i} className="border-t border-zinc-800/60">
                  <td className="px-2 py-1">
                    <input
                      className={inputCls}
                      value={c.name}
                      onChange={(e) => setCol(i, { name: e.target.value })}
                    />
                  </td>
                  <td className="px-2 py-1">
                    <input
                      className={inputCls}
                      value={c.data_type}
                      list={`types-${tab.id}`}
                      onChange={(e) => setCol(i, { data_type: e.target.value })}
                    />
                  </td>
                  <td className="px-2 py-1 text-center">
                    <input
                      type="checkbox"
                      checked={c.nullable}
                      onChange={(e) => setCol(i, { nullable: e.target.checked })}
                    />
                  </td>
                  <td className="px-2 py-1 text-center">
                    <input
                      type="checkbox"
                      checked={c.is_pk}
                      onChange={(e) => setCol(i, { is_pk: e.target.checked, nullable: e.target.checked ? false : c.nullable })}
                    />
                  </td>
                  <td className="px-2 py-1 text-center">
                    <input
                      type="checkbox"
                      checked={c.auto_increment}
                      onChange={(e) => setCol(i, { auto_increment: e.target.checked })}
                    />
                  </td>
                  <td className="px-2 py-1">
                    <input
                      className={inputCls}
                      value={c.default ?? ""}
                      placeholder="(none)"
                      onChange={(e) => setCol(i, { default: e.target.value || null })}
                    />
                  </td>
                  <td className="px-1 text-center">
                    <button
                      className="px-1.5 text-red-400 hover:text-red-300"
                      onClick={() =>
                        setDef((d) => ({ ...d, columns: d.columns.filter((_, j) => j !== i) }))
                      }
                    >
                      ✕
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {section === "indexes" && (
          <IndexEditor
            indexes={def.indexes}
            columns={def.columns.map((c) => c.name)}
            onChange={(indexes) => setDef((d) => ({ ...d, indexes }))}
          />
        )}

        {section === "fks" && (
          <FkEditor
            fks={def.foreign_keys}
            columns={def.columns.map((c) => c.name)}
            onChange={(foreign_keys) => setDef((d) => ({ ...d, foreign_keys }))}
          />
        )}
      </div>

      <datalist id={`types-${tab.id}`}>
        {types.map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>

      <div className="mt-2">
        {section === "columns" && (
          <button
            className={btn}
            onClick={() => setDef((d) => ({ ...d, columns: [...d.columns, emptyColumn()] }))}
          >
            + Column
          </button>
        )}
      </div>

      {preview && (
        <Modal title="Generated DDL" wide onClose={() => setPreview(null)}>
          <pre className="max-h-[55vh] overflow-auto rounded bg-zinc-950 p-3 font-mono text-xs text-zinc-300">
            {preview.join(";\n\n")}
          </pre>
          <div className="mt-3 flex justify-end gap-2">
            <button className={btn} onClick={() => setPreview(null)}>
              Cancel
            </button>
            <button className={btnDanger} onClick={() => void apply()}>
              Execute
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function IndexEditor({
  indexes,
  columns,
  onChange,
}: {
  indexes: IndexDef[];
  columns: string[];
  onChange: (i: IndexDef[]) => void;
}) {
  return (
    <div className="p-2">
      {indexes.map((ix, i) => (
        <div key={i} className="mb-2 flex items-center gap-2 text-xs">
          <input
            className={`${inputCls} w-44`}
            value={ix.name}
            placeholder="index name"
            onChange={(e) =>
              onChange(indexes.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))
            }
          />
          <input
            className={inputCls}
            value={ix.columns.join(", ")}
            placeholder="col1, col2"
            onChange={(e) =>
              onChange(
                indexes.map((x, j) =>
                  j === i
                    ? { ...x, columns: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) }
                    : x,
                ),
              )
            }
          />
          <label className="flex items-center gap-1 text-zinc-400">
            <input
              type="checkbox"
              checked={ix.unique}
              onChange={(e) =>
                onChange(indexes.map((x, j) => (j === i ? { ...x, unique: e.target.checked } : x)))
              }
            />
            unique
          </label>
          <button
            className="text-red-400"
            onClick={() => onChange(indexes.filter((_, j) => j !== i))}
          >
            ✕
          </button>
        </div>
      ))}
      <button
        className={btn}
        onClick={() =>
          onChange([...indexes, { name: `idx_${indexes.length + 1}`, columns: columns.slice(0, 1), unique: false }])
        }
      >
        + Index
      </button>
    </div>
  );
}

function FkEditor({
  fks,
  columns,
  onChange,
}: {
  fks: FkDef[];
  columns: string[];
  onChange: (f: FkDef[]) => void;
}) {
  const set = (i: number, patch: Partial<FkDef>) =>
    onChange(fks.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <div className="p-2">
      {fks.map((fk, i) => (
        <div key={i} className="mb-2 flex flex-wrap items-center gap-2 text-xs">
          <input
            className={`${inputCls} w-36`}
            value={fk.name}
            placeholder="fk name"
            onChange={(e) => set(i, { name: e.target.value })}
          />
          <input
            className={`${inputCls} w-32`}
            value={fk.columns.join(",")}
            placeholder="columns"
            onChange={(e) =>
              set(i, { columns: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) })
            }
          />
          <span className="text-zinc-500">→</span>
          <input
            className={`${inputCls} w-32`}
            value={fk.ref_table}
            placeholder="ref table"
            onChange={(e) => set(i, { ref_table: e.target.value })}
          />
          <input
            className={`${inputCls} w-32`}
            value={fk.ref_columns.join(",")}
            placeholder="ref columns"
            onChange={(e) =>
              set(i, { ref_columns: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) })
            }
          />
          <select
            className={`${inputCls} w-36`}
            value={fk.on_delete ?? ""}
            onChange={(e) => set(i, { on_delete: e.target.value || null })}
          >
            <option value="">ON DELETE…</option>
            <option>CASCADE</option>
            <option>SET NULL</option>
            <option>RESTRICT</option>
            <option>NO ACTION</option>
          </select>
          <button className="text-red-400" onClick={() => onChange(fks.filter((_, j) => j !== i))}>
            ✕
          </button>
        </div>
      ))}
      <button
        className={btn}
        onClick={() =>
          onChange([
            ...fks,
            {
              name: `fk_${fks.length + 1}`,
              columns: columns.slice(0, 1),
              ref_table: "",
              ref_columns: ["id"],
              on_delete: null,
              on_update: null,
            },
          ])
        }
      >
        + Foreign key
      </button>
    </div>
  );
}
