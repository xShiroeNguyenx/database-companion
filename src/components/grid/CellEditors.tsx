// Typed overlay editors for the result grid: ENUM/SET pickers, date/time
// inputs and a foreign-key lookup. Glide does not tell an editor which cell
// it edits, so the grid resolves the target when it picks the editor and
// hands it over through `CellEditContext`.

import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { GridCell, ProvideEditorComponent } from "@glideapps/glide-data-grid";
import {
  applyDateTimeEdit,
  fkLookupSql,
  joinSet,
  nowParts,
  pickLabelColumn,
  splitDateTime,
  splitSet,
  type EditorKind,
} from "../../lib/cellEditing";
import { fkTargetNamespace } from "../../lib/quickFilter";
import { qualifiedName, textToValue } from "../../lib/sqlLiteral";
import { ipc } from "../../lib/ipc";
import type { ColumnInfo, DbValue, Engine, FkInfo, NamespacePath } from "../../types/db";
import { displayValue, errorMessage, NULL } from "../../types/db";

export interface EditTarget {
  column: ColumnInfo;
  value: DbValue;
  kind: EditorKind | "fk";
  fk?: FkInfo;
}

export interface CellEditContextValue {
  /** The cell the open editor writes to (set when the editor is chosen). */
  target: () => EditTarget | null;
  commit: (v: DbValue) => void;
  profileId: string | null;
  engine: Engine | undefined;
  namespace: NamespacePath | undefined;
}

export const CellEditContext = createContext<CellEditContextValue | null>(null);

type Editor = ProvideEditorComponent<GridCell>;

const panel =
  "w-72 rounded border border-zinc-600 bg-zinc-900 p-2 text-xs text-zinc-200 shadow-2xl";
const smallBtn =
  "rounded bg-zinc-800 px-2 py-1 text-[11px] text-zinc-200 hover:bg-zinc-700 disabled:opacity-40";
const okBtn = "rounded bg-sky-700 px-2 py-1 text-[11px] font-medium text-white hover:bg-sky-600";

function useEditTarget() {
  const ctx = useContext(CellEditContext);
  // Resolve once: the selection may move while the editor is open.
  const [target] = useState(() => ctx?.target() ?? null);
  return { ctx, target };
}

function Footer({
  nullable,
  onNull,
  onCancel,
  children,
}: {
  nullable: boolean;
  onNull: () => void;
  onCancel: () => void;
  children?: React.ReactNode;
}) {
  return (
    <div className="mt-2 flex items-center gap-1.5">
      {nullable && (
        <button className={smallBtn} onClick={onNull}>
          NULL
        </button>
      )}
      <span className="flex-1" />
      <button className={smallBtn} onClick={onCancel}>
        Cancel
      </button>
      {children}
    </div>
  );
}

// ---- ENUM ------------------------------------------------------------------------

export const EnumEditor: Editor = ({ onFinishedEditing }) => {
  const { ctx, target } = useEditTarget();
  const options = target?.column.enum_values ?? [];
  const current = target && target.value.t !== "Null" ? displayValue(target.value) : null;
  const [active, setActive] = useState(Math.max(0, current === null ? 0 : options.indexOf(current)));
  const listRef = useRef<HTMLDivElement>(null);
  // React only auto-focuses form controls; the list needs focus for arrow keys.
  useEffect(() => listRef.current?.focus(), []);
  if (!ctx || !target) return null;

  const pick = (v: DbValue) => {
    ctx.commit(v);
    onFinishedEditing(undefined, [0, 1]);
  };

  return (
    <div
      ref={listRef}
      className={panel}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "ArrowDown") setActive((a) => Math.min(options.length - 1, a + 1));
        else if (e.key === "ArrowUp") setActive((a) => Math.max(0, a - 1));
        else if (e.key === "Enter" && options[active] !== undefined) pick({ t: "Text", v: options[active] });
        else if (e.key === "Escape") onFinishedEditing();
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <div className="max-h-56 overflow-auto">
        {options.map((o, i) => (
          <button
            key={o}
            className={`block w-full truncate rounded px-2 py-1 text-left font-mono ${
              i === active ? "bg-sky-700 text-white" : o === current ? "text-sky-300" : "hover:bg-zinc-800"
            }`}
            onMouseEnter={() => setActive(i)}
            onClick={() => pick({ t: "Text", v: o })}
          >
            {o === "" ? <span className="italic text-zinc-500">(empty)</span> : o}
          </button>
        ))}
      </div>
      <Footer
        nullable={target.column.nullable}
        onNull={() => pick(NULL)}
        onCancel={() => onFinishedEditing()}
      />
    </div>
  );
};

// ---- SET -------------------------------------------------------------------------

export const SetEditor: Editor = ({ onFinishedEditing }) => {
  const { ctx, target } = useEditTarget();
  const allowed = target?.column.enum_values ?? [];
  const [chosen, setChosen] = useState<Set<string>>(
    () => new Set(target && target.value.t !== "Null" ? splitSet(displayValue(target.value)) : []),
  );
  if (!ctx || !target) return null;

  const save = () => {
    ctx.commit({ t: "Text", v: joinSet(chosen, allowed) });
    onFinishedEditing(undefined, [0, 1]);
  };

  return (
    <div
      className={panel}
      onKeyDown={(e) => {
        if (e.key === "Enter") save();
        else if (e.key === "Escape") onFinishedEditing();
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <div className="max-h-56 overflow-auto">
        {allowed.map((o, i) => (
          <label key={o} className="flex items-center gap-2 rounded px-2 py-1 hover:bg-zinc-800">
            <input
              type="checkbox"
              autoFocus={i === 0}
              checked={chosen.has(o)}
              onChange={(e) =>
                setChosen((s) => {
                  const next = new Set(s);
                  if (e.target.checked) next.add(o);
                  else next.delete(o);
                  return next;
                })
              }
            />
            <span className="font-mono">{o}</span>
          </label>
        ))}
      </div>
      <Footer
        nullable={target.column.nullable}
        onNull={() => {
          ctx.commit(NULL);
          onFinishedEditing(undefined, [0, 1]);
        }}
        onCancel={() => onFinishedEditing()}
      >
        <button className={okBtn} onClick={save}>
          OK
        </button>
      </Footer>
    </div>
  );
};

// ---- Date / time ---------------------------------------------------------------------

export const DateTimeEditor: Editor = ({ onFinishedEditing }) => {
  const { ctx, target } = useEditTarget();
  const kind = (target?.kind ?? "datetime") as EditorKind;
  const original = target && target.value.t !== "Null" ? displayValue(target.value) : null;
  const parts = useMemo(() => (original ? splitDateTime(original) : null), [original]);
  const [date, setDate] = useState(parts?.date ?? "");
  const [time, setTime] = useState(parts?.time ?? "");
  const [raw, setRaw] = useState(original ?? "");
  // Values the inputs cannot represent are edited as text instead.
  const unparsed = original !== null && parts === null;
  if (!ctx || !target) return null;

  const showDate = kind !== "time";
  const showTime = kind !== "date";

  const incomplete = !unparsed && ((showDate && !date) || (showTime && !time));

  const save = () => {
    if (incomplete) return;
    const text = unparsed
      ? raw
      : applyDateTimeEdit(original, kind, {
          date: showDate ? date : undefined,
          time: showTime ? time : undefined,
        });
    ctx.commit({ t: "DateTime", v: text });
    onFinishedEditing(undefined, [0, 1]);
  };

  const now = () => {
    const n = nowParts(parts?.suffix ?? "", Date.now(), -new Date().getTimezoneOffset());
    setDate(n.date);
    setTime(n.time);
  };

  return (
    <div
      className={panel}
      onKeyDown={(e) => {
        if (e.key === "Enter") save();
        else if (e.key === "Escape") onFinishedEditing();
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {unparsed ? (
        <input
          autoFocus
          className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono outline-none focus:border-sky-600"
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
        />
      ) : (
        <div className="flex items-center gap-1.5">
          {showDate && (
            <input
              type="date"
              autoFocus
              className="rounded border border-zinc-700 bg-zinc-950 px-1.5 py-1 outline-none focus:border-sky-600 [color-scheme:dark]"
              value={date}
              onChange={(e) => setDate(e.target.value)}
            />
          )}
          {showTime && (
            <input
              type="time"
              step={1}
              autoFocus={!showDate}
              className="rounded border border-zinc-700 bg-zinc-950 px-1.5 py-1 outline-none focus:border-sky-600 [color-scheme:dark]"
              value={time}
              onChange={(e) => setTime(e.target.value)}
            />
          )}
          {parts?.suffix && <span className="font-mono text-[10px] text-zinc-500">{parts.suffix}</span>}
        </div>
      )}
      <Footer
        nullable={target.column.nullable}
        onNull={() => {
          ctx.commit(NULL);
          onFinishedEditing(undefined, [0, 1]);
        }}
        onCancel={() => onFinishedEditing()}
      >
        {!unparsed && (
          <button className={smallBtn} onClick={now}>
            Now
          </button>
        )}
        <button className={okBtn} onClick={save} disabled={incomplete}>
          OK
        </button>
      </Footer>
    </div>
  );
};

// ---- Foreign-key lookup ------------------------------------------------------------

const LOOKUP_LIMIT = 200;

export const FkLookupEditor: Editor = ({ onFinishedEditing, initialValue }) => {
  const { ctx, target } = useEditTarget();
  const [search, setSearch] = useState(initialValue ?? "");
  const [rows, setRows] = useState<DbValue[][]>([]);
  const [labelCol, setLabelCol] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [active, setActive] = useState(0);

  const fk = target?.fk;
  const refColumn = fk?.ref_columns[0];
  const refNs = useMemo(
    () => (fk && ctx?.engine && ctx.namespace ? fkTargetNamespace(ctx.engine, fk, ctx.namespace) : null),
    [fk, ctx?.engine, ctx?.namespace],
  );

  // Pick the label column once from the referenced table's structure.
  useEffect(() => {
    if (!ctx?.profileId || !fk || !refNs || !refColumn) return;
    let cancelled = false;
    ipc
      .describeEntity(ctx.profileId, { namespace: refNs, name: fk.ref_table })
      .then((m) => !cancelled && setLabelCol(pickLabelColumn(m, refColumn)))
      .catch(() => !cancelled && setLabelCol(null));
    return () => {
      cancelled = true;
    };
  }, [ctx?.profileId, fk, refNs, refColumn]);

  // Debounced search.
  useEffect(() => {
    if (labelCol === undefined || !ctx?.profileId || !ctx.engine || !fk || !refNs || !refColumn) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      setLoading(true);
      const sql = fkLookupSql(
        ctx.engine!,
        qualifiedName(ctx.engine!, refNs, fk.ref_table),
        refColumn,
        labelCol,
        search,
        LOOKUP_LIMIT,
      );
      ipc
        .executeQuery(ctx.profileId!, { kind: "Sql", text: sql }, { namespace: refNs, batch_size: LOOKUP_LIMIT })
        .then((r) => {
          if (cancelled) return;
          setRows(r.rows);
          setActive(0);
          setError(null);
          if (r.session_id) void ipc.closeSession(r.session_id).catch(() => {});
        })
        .catch((e) => !cancelled && setError(errorMessage(e)))
        .finally(() => !cancelled && setLoading(false));
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [search, labelCol, ctx?.profileId, ctx?.engine, fk, refNs, refColumn]);

  if (!ctx || !target || !fk) return null;

  const pick = (v: DbValue) => {
    ctx.commit(v);
    onFinishedEditing(undefined, [0, 1]);
  };

  return (
    <div className={`${panel} w-96`}>
      <div className="mb-1 truncate text-[10px] text-zinc-500">
        → {fk.ref_table}.{refColumn}
        {labelCol ? ` · ${labelCol}` : ""}
      </div>
      <input
        autoFocus
        className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono outline-none focus:border-sky-600"
        placeholder="Search key or label…"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") setActive((a) => Math.min(rows.length - 1, a + 1));
          else if (e.key === "ArrowUp") setActive((a) => Math.max(0, a - 1));
          else if (e.key === "Enter" && rows[active]) pick(rows[active][0] ?? NULL);
          else if (e.key === "Escape") onFinishedEditing();
          else return;
          e.preventDefault();
          e.stopPropagation();
        }}
      />
      {error && <div className="mt-1 rounded bg-red-950/60 px-2 py-1 text-red-300">{error}</div>}
      <div className="mt-1 max-h-60 overflow-auto">
        {rows.map((r, i) => (
          <button
            key={i}
            className={`flex w-full gap-2 rounded px-2 py-1 text-left ${
              i === active ? "bg-sky-700 text-white" : "hover:bg-zinc-800"
            }`}
            onMouseEnter={() => setActive(i)}
            onClick={() => pick(r[0] ?? NULL)}
          >
            <span className="shrink-0 font-mono">{displayValue(r[0] ?? NULL)}</span>
            {r.length > 1 && <span className="truncate text-zinc-400">{displayValue(r[1] ?? NULL)}</span>}
          </button>
        ))}
        {!loading && !error && rows.length === 0 && (
          <div className="px-2 py-1 text-zinc-500">No matching rows.</div>
        )}
        {loading && <div className="px-2 py-1 text-zinc-500">Searching…</div>}
        {rows.length >= LOOKUP_LIMIT && (
          <div className="px-2 py-1 text-[10px] text-zinc-500">
            First {LOOKUP_LIMIT} rows — type to narrow down.
          </div>
        )}
      </div>
      <Footer
        nullable={target.column.nullable}
        onNull={() => pick(NULL)}
        onCancel={() => onFinishedEditing()}
      >
        <button
          className={smallBtn}
          disabled={!search.trim()}
          title="Write the typed text as is, without picking a row"
          onClick={() => pick(textToValue(search, target.column.data_type))}
        >
          Use typed value
        </button>
      </Footer>
    </div>
  );
};

export const EDITORS: Record<EditTarget["kind"], Editor> = {
  enum: EnumEditor,
  set: SetEditor,
  date: DateTimeEditor,
  datetime: DateTimeEditor,
  time: DateTimeEditor,
  fk: FkLookupEditor,
};
