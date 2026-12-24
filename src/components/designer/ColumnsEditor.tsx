import { Fragment, useState } from "react";
import {
  canReorder,
  emptyColumn,
  moveItem,
  removeColumn,
  renameColumn,
  unquotedDefault,
} from "../../lib/tableDef";
import type { ColumnDef, Engine, TableDef } from "../../types/db";
import { btn, labelCls } from "../ui";
import { cellInput, CommitInput, RowButton } from "./parts";

const TYPE_SUGGESTIONS: Partial<Record<Engine, string[]>> = {
  sqlite: ["INTEGER", "TEXT", "REAL", "BLOB", "NUMERIC"],
  mysql: [
    "INT", "BIGINT", "TINYINT(1)", "DECIMAL(10,2)", "DOUBLE", "VARCHAR(255)", "CHAR(36)", "TEXT", "LONGTEXT",
    "DATE", "DATETIME", "TIMESTAMP", "JSON", "BLOB", "ENUM('a','b')", "POINT",
  ],
  postgres: [
    "integer", "bigint", "smallint", "numeric(10,2)", "double precision", "boolean", "text", "varchar(255)",
    "date", "timestamp", "timestamptz", "uuid", "jsonb", "bytea", "integer[]",
  ],
};
TYPE_SUGGESTIONS.mariadb = TYPE_SUGGESTIONS.mysql;

/** Columns grid: the common attributes in the row, the rest in a detail row. */
export function ColumnsEditor({
  def,
  engine,
  existing,
  collations,
  onChange,
  onError,
  listId,
}: {
  def: TableDef;
  engine: Engine;
  /** Editing a table that already exists. */
  existing: boolean;
  collations: string[];
  onChange: (def: TableDef) => void;
  onError: (message: string | null) => void;
  listId: string;
}) {
  const [open, setOpen] = useState<number | null>(null);
  const mysql = engine === "mysql" || engine === "mariadb";
  const comments = mysql || engine === "postgres";
  const reorder = canReorder(engine, existing);

  const set = (i: number, patch: Partial<ColumnDef>) =>
    onChange({ ...def, columns: def.columns.map((c, j) => (j === i ? { ...c, ...patch } : c)) });

  const move = (i: number, to: number) => {
    onChange({ ...def, columns: moveItem(def.columns, i, to) });
    setOpen((o) => (o === i ? to : o === to ? i : o));
  };

  return (
    <>
      <table className="w-full text-xs">
        <thead className="sticky top-0 z-10 bg-zinc-950 text-zinc-400">
          <tr>
            <th></th>
            <th className="px-1 py-1.5 text-left">Name</th>
            <th className="px-1 py-1.5 text-left">Type</th>
            <th className="px-1 py-1.5">Null</th>
            <th className="px-1 py-1.5">PK</th>
            <th className="px-1 py-1.5" title="AUTO_INCREMENT / identity">
              Auto
            </th>
            <th className="px-1 py-1.5 text-left">Default (SQL)</th>
            {comments && <th className="px-1 py-1.5 text-left">Comment</th>}
            <th></th>
          </tr>
        </thead>
        <tbody>
          {def.columns.map((c, i) => {
            const quoted = unquotedDefault(c.data_type, c.default);
            const special = !!(c.generated || c.on_update || c.collation || c.charset || c.extra);
            return (
              <Fragment key={i}>
                <tr className="border-t border-zinc-800/60">
                  <td className="whitespace-nowrap pl-1">
                    <RowButton
                      label="↑"
                      title={reorder ? "Move up" : "PostgreSQL cannot move columns of an existing table"}
                      disabled={!reorder || i === 0}
                      onClick={() => move(i, i - 1)}
                    />
                    <RowButton
                      label="↓"
                      title={reorder ? "Move down" : "PostgreSQL cannot move columns of an existing table"}
                      disabled={!reorder || i === def.columns.length - 1}
                      onClick={() => move(i, i + 1)}
                    />
                  </td>
                  <td className="px-1 py-1">
                    <CommitInput
                      value={c.name}
                      aria-label={`Name of column ${i + 1}`}
                      onCommit={(v) => {
                        const r = renameColumn(def, i, v);
                        if ("error" in r) {
                          onError(r.error);
                          return false;
                        }
                        onError(null);
                        onChange(r.def);
                      }}
                    />
                  </td>
                  <td className="px-1 py-1">
                    <input
                      className={cellInput}
                      value={c.data_type}
                      list={`${listId}-types`}
                      aria-label={`Type of ${c.name || `column ${i + 1}`}`}
                      onChange={(e) => set(i, { data_type: e.target.value })}
                    />
                  </td>
                  <td className="px-1 text-center">
                    <input
                      type="checkbox"
                      aria-label="Nullable"
                      checked={c.nullable}
                      onChange={(e) => set(i, { nullable: e.target.checked })}
                    />
                  </td>
                  <td className="px-1 text-center">
                    <input
                      type="checkbox"
                      aria-label="Primary key"
                      checked={c.is_pk}
                      onChange={(e) =>
                        set(i, { is_pk: e.target.checked, nullable: e.target.checked ? false : c.nullable })
                      }
                    />
                  </td>
                  <td className="px-1 text-center">
                    <input
                      type="checkbox"
                      aria-label="Auto increment"
                      checked={c.auto_increment}
                      disabled={!!c.generated}
                      onChange={(e) =>
                        set(i, {
                          auto_increment: e.target.checked,
                          ...(e.target.checked ? { default: null, nullable: false } : {}),
                        })
                      }
                    />
                  </td>
                  <td className="px-1 py-1">
                    <div className="flex items-center gap-1">
                      <input
                        className={`${cellInput} font-mono ${quoted ? "border-amber-600" : ""}`}
                        value={c.default ?? ""}
                        placeholder={c.generated ? "(generated)" : "none"}
                        disabled={!!c.generated || c.auto_increment}
                        title="SQL expression: 'text', 0, CURRENT_TIMESTAMP"
                        aria-label="Default"
                        onChange={(e) => set(i, { default: e.target.value || null })}
                      />
                      {quoted && (
                        <button
                          type="button"
                          className="shrink-0 whitespace-nowrap text-[11px] text-amber-400 hover:underline"
                          title="Text defaults need quotes"
                          onClick={() => set(i, { default: quoted })}
                        >
                          use {quoted.length > 14 ? "'…'" : quoted}
                        </button>
                      )}
                    </div>
                  </td>
                  {comments && (
                    <td className="px-1 py-1">
                      <input
                        className={cellInput}
                        value={c.comment ?? ""}
                        aria-label="Comment"
                        onChange={(e) => set(i, { comment: e.target.value || null })}
                      />
                    </td>
                  )}
                  <td className="whitespace-nowrap pr-1 text-right">
                    <button
                      type="button"
                      className={`rounded px-1.5 py-0.5 text-[11px] hover:bg-zinc-800 ${
                        special ? "text-sky-400" : "text-zinc-500"
                      }`}
                      aria-expanded={open === i}
                      onClick={() => setOpen(open === i ? null : i)}
                    >
                      More {open === i ? "▴" : "▾"}
                    </button>
                    <RowButton
                      label="✕"
                      title="Remove column"
                      danger
                      onClick={() => {
                        onChange(removeColumn(def, i));
                        setOpen(null);
                      }}
                    />
                  </td>
                </tr>
                {open === i && (
                  <tr className="bg-zinc-950/50">
                    <td></td>
                    <td colSpan={comments ? 8 : 7} className="px-1 pb-3 pt-1">
                      <ColumnDetails
                        column={c}
                        engine={engine}
                        existing={existing && !!c.original_name}
                        collations={collations}
                        listId={listId}
                        onChange={(patch) => set(i, patch)}
                      />
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      <div className="p-2">
        <button className={btn} onClick={() => onChange({ ...def, columns: [...def.columns, emptyColumn()] })}>
          + Column
        </button>
      </div>
      <datalist id={`${listId}-types`}>
        {(TYPE_SUGGESTIONS[engine] ?? []).map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>
      <datalist id={`${listId}-collations`}>
        {collations.map((c) => (
          <option key={c} value={c} />
        ))}
      </datalist>
    </>
  );
}

function ColumnDetails({
  column: c,
  engine,
  existing,
  collations,
  listId,
  onChange,
}: {
  column: ColumnDef;
  engine: Engine;
  existing: boolean;
  collations: string[];
  listId: string;
  onChange: (patch: Partial<ColumnDef>) => void;
}) {
  const mysql = engine === "mysql" || engine === "mariadb";
  // PostgreSQL can turn a generated column into a plain one, nothing else.
  const lockedExpr = engine === "postgres" && existing;
  return (
    <div className="grid grid-cols-2 gap-x-4 gap-y-2">
      <div>
        <label className={labelCls}>Generated from expression</label>
        <input
          className={`${cellInput} font-mono`}
          value={c.generated ?? ""}
          placeholder={lockedExpr ? "cannot be added to an existing column" : "price * quantity"}
          disabled={lockedExpr && !c.generated}
          title={lockedExpr ? "PostgreSQL can only clear this on an existing column" : undefined}
          onChange={(e) => {
            const generated = e.target.value || null;
            onChange({
              generated,
              ...(generated ? { default: null, auto_increment: false, on_update: null } : {}),
              ...(generated && engine === "postgres" ? { generated_stored: true } : {}),
            });
          }}
        />
      </div>
      <div className="flex items-end pb-1.5">
        <label className="flex items-center gap-1.5 text-zinc-400">
          <input
            type="checkbox"
            checked={!!c.generated_stored}
            disabled={!c.generated || engine === "postgres"}
            onChange={(e) => onChange({ generated_stored: e.target.checked })}
          />
          Stored on disk (otherwise computed when read)
        </label>
      </div>
      <div>
        <label className={labelCls}>Collation</label>
        <input
          className={cellInput}
          value={c.collation ?? ""}
          list={collations.length ? `${listId}-collations` : undefined}
          placeholder={c.charset ? `default of ${c.charset}` : "table default"}
          // The collation decides the character set, so an old one must not stay behind.
          onChange={(e) => onChange({ collation: e.target.value || null, charset: null })}
        />
      </div>
      {mysql && (
        <div>
          <label className={labelCls}>On update</label>
          <input
            className={`${cellInput} font-mono`}
            value={c.on_update ?? ""}
            placeholder="CURRENT_TIMESTAMP"
            disabled={!!c.generated}
            onChange={(e) => onChange({ on_update: e.target.value || null })}
          />
        </div>
      )}
      {mysql && (
        <div>
          <label className={labelCls}>Other attributes</label>
          <input
            className={`${cellInput} font-mono`}
            value={c.extra ?? ""}
            placeholder="INVISIBLE"
            onChange={(e) => onChange({ extra: e.target.value || null })}
          />
        </div>
      )}
    </div>
  );
}
