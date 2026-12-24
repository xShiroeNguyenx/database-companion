import { formatIndexColumns, parseColumnList, parseIndexColumns } from "../../lib/tableDef";
import type { CheckDef, Engine, FkDef, IndexDef } from "../../types/db";
import { btn } from "../ui";
import { cellInput, CommitInput, RowButton } from "./parts";

const th = "px-1 py-1.5 text-left font-medium";
const PG_METHODS = ["btree", "hash", "gin", "gist", "spgist", "brin"];

const freeName = (base: string, taken: string[]) => {
  for (let n = 1; ; n++) {
    const name = `${base}_${n}`;
    if (!taken.includes(name)) return name;
  }
};

/** One select covers type and uniqueness: they exclude each other in MySQL. */
function indexTypeOptions(engine: Engine): { id: string; label: string; patch: Partial<IndexDef> }[] {
  const plain = { id: "index", label: "Index", patch: { unique: false, kind: null, constraint: false } };
  const unique = { id: "unique", label: "Unique index", patch: { unique: true, kind: null, constraint: false } };
  if (engine === "mysql" || engine === "mariadb") {
    return [
      plain,
      unique,
      ...["FULLTEXT", "SPATIAL"].map((k) => ({
        id: k,
        label: k === "FULLTEXT" ? "Full text" : "Spatial",
        patch: { unique: false, kind: k, constraint: false, prefix: {} },
      })),
    ];
  }
  const constraint = { id: "constraint", label: "Unique constraint", patch: { unique: true, kind: null, constraint: true } };
  if (engine !== "postgres") return [plain, unique, constraint];
  return [
    plain,
    unique,
    constraint,
    ...PG_METHODS.slice(1).map((k) => ({ id: k, label: `Index (${k})`, patch: { unique: false, kind: k, constraint: false } })),
  ];
}

const indexTypeId = (ix: IndexDef) =>
  ix.constraint ? "constraint" : ix.kind && ix.kind !== "btree" ? ix.kind : ix.unique ? "unique" : "index";

export function IndexEditor({
  engine,
  indexes,
  columns,
  onChange,
}: {
  engine: Engine;
  indexes: IndexDef[];
  columns: string[];
  onChange: (i: IndexDef[]) => void;
}) {
  const mysql = engine === "mysql" || engine === "mariadb";
  const types = indexTypeOptions(engine);
  const set = (i: number, patch: Partial<IndexDef>) =>
    onChange(indexes.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <div className="p-2">
      {indexes.length > 0 && (
        <table className="mb-2 w-full text-xs">
          <thead className="text-zinc-400">
            <tr>
              <th className={th}>Name</th>
              <th className={th}>Type</th>
              <th className={th}>Columns{mysql ? " — name(10) indexes a prefix" : ""}</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {indexes.map((ix, i) => {
              const id = indexTypeId(ix);
              const options = types.some((t) => t.id === id) ? types : [...types, { id, label: id, patch: {} }];
              return (
                <tr key={i} className="border-t border-zinc-800/60">
                  <td className="w-56 px-1 py-1">
                    <input
                      className={cellInput}
                      value={ix.name}
                      disabled={!!ix.definition}
                      aria-label="Index name"
                      onChange={(e) => set(i, { name: e.target.value })}
                    />
                  </td>
                  <td className="w-44 px-1 py-1">
                    <select
                      className={cellInput}
                      value={id}
                      disabled={!!ix.definition}
                      aria-label="Index type"
                      onChange={(e) => set(i, options.find((t) => t.id === e.target.value)?.patch ?? {})}
                    >
                      {options.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.label}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="px-1 py-1">
                    {ix.definition ? (
                      <span
                        className="font-mono text-zinc-400"
                        title="An index on expressions, a condition or a sort order can be dropped here, but only created with SQL"
                      >
                        {ix.definition}
                      </span>
                    ) : (
                      <CommitInput
                        value={formatIndexColumns(ix)}
                        placeholder={columns.slice(0, 2).join(", ")}
                        aria-label="Index columns"
                        onCommit={(v) => set(i, parseIndexColumns(v))}
                      />
                    )}
                  </td>
                  <td className="w-8 text-right">
                    <RowButton label="✕" title="Drop index" danger onClick={() => onChange(indexes.filter((_, j) => j !== i))} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <button
        className={btn}
        onClick={() =>
          onChange([
            ...indexes,
            { name: freeName("idx", indexes.map((x) => x.name)), columns: columns.slice(0, 1), unique: false },
          ])
        }
      >
        + Index
      </button>
    </div>
  );
}

const ACTIONS = ["CASCADE", "SET NULL", "SET DEFAULT", "RESTRICT", "NO ACTION"];

export function FkEditor({
  engine,
  fks,
  columns,
  tables,
  listId,
  onChange,
}: {
  engine: Engine;
  fks: FkDef[];
  columns: string[];
  tables: string[];
  listId: string;
  onChange: (f: FkDef[]) => void;
}) {
  const set = (i: number, patch: Partial<FkDef>) => onChange(fks.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const action = (fk: FkDef, i: number, key: "on_delete" | "on_update") => (
    <select
      className={cellInput}
      value={(fk[key] ?? "").toUpperCase()}
      aria-label={key === "on_delete" ? "On delete" : "On update"}
      onChange={(e) => set(i, { [key]: e.target.value || null })}
    >
      <option value="">default</option>
      {ACTIONS.map((a) => (
        <option key={a}>{a}</option>
      ))}
    </select>
  );
  const crossSchema = engine !== "sqlite";
  return (
    <div className="p-2">
      {fks.length > 0 && (
        <table className="mb-2 w-full text-xs">
          <thead className="text-zinc-400">
            <tr>
              <th className={th}>Name</th>
              <th className={th}>Columns</th>
              {crossSchema && <th className={th}>{engine === "postgres" ? "Schema" : "Database"}</th>}
              <th className={th}>References table</th>
              <th className={th}>Referenced columns</th>
              <th className={th}>On delete</th>
              <th className={th}>On update</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {fks.map((fk, i) => (
              <tr key={i} className="border-t border-zinc-800/60">
                <td className="px-1 py-1">
                  <input
                    className={cellInput}
                    value={fk.name}
                    aria-label="Foreign key name"
                    onChange={(e) => set(i, { name: e.target.value })}
                  />
                </td>
                <td className="px-1 py-1">
                  <CommitInput
                    value={fk.columns.join(", ")}
                    placeholder={columns[0]}
                    aria-label="Columns"
                    onCommit={(v) => set(i, { columns: parseColumnList(v) })}
                  />
                </td>
                {crossSchema && (
                  <td className="px-1 py-1">
                    <input
                      className={cellInput}
                      value={fk.ref_schema ?? ""}
                      placeholder="same"
                      aria-label="Referenced database or schema"
                      onChange={(e) => set(i, { ref_schema: e.target.value || null })}
                    />
                  </td>
                )}
                <td className="px-1 py-1">
                  <input
                    className={cellInput}
                    value={fk.ref_table}
                    list={`${listId}-tables`}
                    aria-label="Referenced table"
                    onChange={(e) => set(i, { ref_table: e.target.value })}
                  />
                </td>
                <td className="px-1 py-1">
                  <CommitInput
                    value={fk.ref_columns.join(", ")}
                    aria-label="Referenced columns"
                    onCommit={(v) => set(i, { ref_columns: parseColumnList(v) })}
                  />
                </td>
                <td className="px-1 py-1">{action(fk, i, "on_delete")}</td>
                <td className="px-1 py-1">{action(fk, i, "on_update")}</td>
                <td className="text-right">
                  <RowButton label="✕" title="Drop foreign key" danger onClick={() => onChange(fks.filter((_, j) => j !== i))} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <button
        className={btn}
        onClick={() =>
          onChange([
            ...fks,
            {
              name: freeName("fk", fks.map((x) => x.name)),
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
      <datalist id={`${listId}-tables`}>
        {tables.map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>
    </div>
  );
}

export function CheckEditor({
  checks,
  onChange,
}: {
  checks: CheckDef[];
  onChange: (c: CheckDef[]) => void;
}) {
  const set = (i: number, patch: Partial<CheckDef>) =>
    onChange(checks.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <div className="p-2">
      {checks.length > 0 && (
        <table className="mb-2 w-full text-xs">
          <thead className="text-zinc-400">
            <tr>
              <th className={th}>Name</th>
              <th className={th}>Every row must satisfy</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {checks.map((c, i) => (
              <tr key={i} className="border-t border-zinc-800/60">
                <td className="w-56 px-1 py-1">
                  <input
                    className={cellInput}
                    value={c.name}
                    placeholder="(automatic)"
                    aria-label="Check name"
                    onChange={(e) => set(i, { name: e.target.value })}
                  />
                </td>
                <td className="px-1 py-1">
                  <input
                    className={`${cellInput} font-mono`}
                    value={c.expr}
                    placeholder="quantity > 0"
                    aria-label="Check condition"
                    onChange={(e) => set(i, { expr: e.target.value })}
                  />
                </td>
                <td className="w-32 whitespace-nowrap text-right">
                  {c.extra && <span className="mr-1 text-[11px] text-zinc-500">{c.extra}</span>}
                  <RowButton label="✕" title="Drop check" danger onClick={() => onChange(checks.filter((_, j) => j !== i))} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <button
        className={btn}
        onClick={() => onChange([...checks, { name: freeName("chk", checks.map((x) => x.name)), expr: "" }])}
      >
        + Check
      </button>
    </div>
  );
}
