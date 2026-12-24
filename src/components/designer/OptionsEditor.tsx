import type { Engine, TableOptions } from "../../types/db";
import { Field, inputCls } from "../ui";

/** Table-level settings: storage, character set, comment, partitioning. */
export function OptionsEditor({
  engine,
  options,
  existing,
  storageEngines,
  charsets,
  collations,
  onChange,
}: {
  engine: Engine;
  options: TableOptions;
  existing: boolean;
  storageEngines: string[];
  charsets: string[];
  collations: { name: string; charset: string }[];
  onChange: (o: TableOptions) => void;
}) {
  const mysql = engine === "mysql" || engine === "mariadb";
  const set = (patch: Partial<TableOptions>) => onChange({ ...options, ...patch });
  // The current value stays selectable even if the server does not list it.
  const withCurrent = (list: string[], cur?: string | null) =>
    cur && !list.some((x) => x.toLowerCase() === cur.toLowerCase()) ? [cur, ...list] : list;
  const pick = (list: string[], cur?: string | null) =>
    list.find((x) => x.toLowerCase() === (cur ?? "").toLowerCase()) ?? cur ?? "";

  if (engine === "sqlite") {
    return (
      <div className="max-w-xl p-3">
        <Field label="Table options">
          <input
            className={`${inputCls} font-mono`}
            value={options.extra ?? ""}
            placeholder="STRICT, WITHOUT ROWID"
            onChange={(e) => set({ extra: e.target.value || null })}
          />
          <p className="mt-1 text-[11px] text-zinc-500">
            STRICT enforces column types; WITHOUT ROWID stores rows in primary-key order.
          </p>
        </Field>
      </div>
    );
  }

  const collationNames = collations
    .filter((c) => !options.charset || c.charset === options.charset)
    .map((c) => c.name);
  const partitionLocked = engine === "postgres" && existing;

  return (
    <div className="max-w-2xl p-3">
      {mysql && (
        <div className="grid grid-cols-3 gap-3">
          <Field label="Storage engine">
            <select
              className={inputCls}
              value={pick(storageEngines, options.engine)}
              onChange={(e) => set({ engine: e.target.value || null })}
            >
              {!options.engine && <option value="">server default</option>}
              {withCurrent(storageEngines, options.engine).map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </Field>
          <Field label="Default character set">
            <select
              className={inputCls}
              value={options.charset ?? ""}
              // The old collation belongs to the old character set.
              onChange={(e) => set({ charset: e.target.value || null, collation: null })}
            >
              {(!options.charset || !existing) && <option value="">database default</option>}
              {withCurrent(charsets, options.charset).map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </Field>
          <Field label="Default collation">
            <select
              className={inputCls}
              value={options.collation ?? ""}
              onChange={(e) => {
                const collation = e.target.value || null;
                const charset = collations.find((c) => c.name === collation)?.charset;
                set({ collation, ...(charset ? { charset } : {}) });
              }}
            >
              <option value="">default of the character set</option>
              {withCurrent(collationNames, options.collation).map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </Field>
        </div>
      )}
      {mysql && existing && (
        <p className="-mt-1 mb-3 text-[11px] text-zinc-500">
          The default applies to new columns. To convert the columns that exist, use Bulk table edit on the database.
        </p>
      )}
      <Field label="Comment">
        <input
          className={inputCls}
          value={options.comment ?? ""}
          onChange={(e) => set({ comment: e.target.value || null })}
        />
      </Field>
      {mysql && (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Next AUTO_INCREMENT value">
            <input
              className={inputCls}
              inputMode="numeric"
              value={options.auto_increment ?? ""}
              placeholder="automatic"
              onChange={(e) => {
                const digits = e.target.value.replace(/\D/g, "").slice(0, 15);
                set({ auto_increment: digits ? Number(digits) : null });
              }}
            />
          </Field>
          <Field label="Other table options">
            <input
              className={`${inputCls} font-mono`}
              value={options.extra ?? ""}
              placeholder="ROW_FORMAT=DYNAMIC"
              onChange={(e) => set({ extra: e.target.value || null })}
            />
          </Field>
        </div>
      )}
      <Field label="Partitioning">
        <textarea
          className={`${inputCls} h-32 font-mono`}
          spellCheck={false}
          value={options.partition ?? ""}
          readOnly={partitionLocked}
          placeholder={
            partitionLocked
              ? "PostgreSQL cannot change the partitioning of an existing table"
              : mysql
                ? "PARTITION BY RANGE (YEAR(created_at)) (\n  PARTITION p2025 VALUES LESS THAN (2026),\n  PARTITION pmax VALUES LESS THAN MAXVALUE\n)"
                : "PARTITION BY RANGE (created_at)"
          }
          onChange={(e) => set({ partition: e.target.value || null })}
        />
        {mysql && existing && options.partition && (
          <p className="mt-1 text-[11px] text-zinc-500">
            Clear this box to remove partitioning. Rows are kept, but the table is rebuilt.
          </p>
        )}
      </Field>
    </div>
  );
}
