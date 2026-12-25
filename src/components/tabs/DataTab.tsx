import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ipc } from "../../lib/ipc";
import { useConnections, useReadOnly } from "../../stores/connections";
import { useResults } from "../../stores/results";
import { useSettings } from "../../stores/settings";
import { useTree } from "../../stores/tree";
import { useTabs, type Tab } from "../../stores/tabs";
import { orderByClause, type SortKey } from "../../lib/gridSort";
import { appendCondition, fkTargetNamespace } from "../../lib/quickFilter";
import { rowKey, type RowMapping } from "../../lib/rowChanges";
import { EMPTY_VIEW, fitView, hasFilter, type TableView } from "../../lib/tableView";
import { readTableView, saveTableView } from "../../stores/tableViews";
import { isNumericType, qualifiedName, quoteIdent as quote } from "../../lib/sqlLiteral";
import type { DbValue, EntityMeta, Engine, FkInfo } from "../../types/db";
import { ChartView } from "../chart/ChartView";
import { DashboardView } from "../chart/DashboardView";
import { ResultViewToggle, type ResultView } from "../chart/ResultViewToggle";
import { ResultGrid } from "../grid/ResultGrid";
import { ResultMeta } from "../grid/ResultMeta";
import { useRowEditing } from "../grid/RowEditing";
import { btn, btnPrimary } from "../ui";
import { StopButton } from "../StopButton";
import { ExportDialog } from "../transfer/ExportDialog";
import { ImportDialog } from "../transfer/ImportDialog";
import { BINARY_TYPE, InsertFilesDialog } from "../transfer/InsertFilesDialog";

/** Fully-qualified `db.table` / `schema.table` for the engine. */
function qualifiedTable(engine: Engine, tab: Tab): string {
  const entity = tab.payload.entity!;
  return qualifiedName(engine, entity.namespace, entity.name);
}

/** The manual WHERE text AND each non-empty per-column filter. */
function combineWhere(
  engine: Engine,
  where: string,
  colFilters: Record<string, string>,
  meta: EntityMeta | null,
): string {
  const parts: string[] = [];
  if (where.trim()) parts.push(where.trim());
  for (const [name, val] of Object.entries(colFilters)) {
    if (!val.trim()) continue;
    const col = meta?.columns.find((c) => c.name === name);
    if (col && isNumericType(col.data_type) && !Number.isNaN(Number(val))) {
      parts.push(`${quote(engine, name)} = ${Number(val)}`);
    } else {
      parts.push(`${quote(engine, name)} LIKE '%${val.replace(/'/g, "''")}%'`);
    }
  }
  return parts.map((p) => `(${p})`).join(" AND ");
}

function buildSelect(
  engine: Engine,
  tab: Tab,
  meta: EntityMeta | null,
  where = "",
  orderBy = "",
): string {
  const table = qualifiedTable(engine, tab);
  const needsRowid = engine === "sqlite" && meta?.info?.row_key === "rowid";
  let sql = needsRowid ? `SELECT rowid, * FROM ${table}` : `SELECT * FROM ${table}`;
  if (where.trim()) sql += ` WHERE ${where.trim()}`;
  if (orderBy.trim()) sql += ` ORDER BY ${orderBy.trim()}`;
  return sql;
}

/** A COUNT query that resolves to `null` if it doesn't finish within 5s. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    p,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

/** Browse + edit one table (Navicat data tab). */
export function DataTab({ tab }: { tab: Tab }) {
  const profile = useConnections((s) => s.profiles.find((p) => p.id === tab.profileId));
  const readOnly = useReadOnly(tab.profileId);
  const { setLoading, setResult, setFailure } = useResults();
  const resultState = useResults((s) => s.byTab[tab.id]);
  const cacheMeta = useTree((s) => s.cacheMeta);
  const [meta, setMeta] = useState<EntityMeta | null>(null);
  const [showExport, setShowExport] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [showFiles, setShowFiles] = useState(false);
  // Opened to show certain rows (a foreign key): the filter kept for the table
  // is neither used nor replaced.
  const linkWhere = tab.payload.initialWhere;
  const [kept] = useState<TableView>(() =>
    tab.profileId && tab.payload.entity ? readTableView(tab.profileId, tab.payload.entity) : EMPTY_VIEW,
  );
  const keptFilters = linkWhere === undefined ? kept.colFilters : EMPTY_VIEW.colFilters;
  const [where, setWhere] = useState(linkWhere ?? kept.where);
  const [orderBy, setOrderBy] = useState(kept.orderBy);
  const [sorts, setSorts] = useState<SortKey[]>(kept.sorts);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set(kept.hidden));
  const [view, setView] = useState<ResultView>("table");
  const [colFilters, setColFilters] = useState<Record<string, string>>(keptFilters);
  const [showFilters, setShowFilters] = useState(() => hasFilter({ ...EMPTY_VIEW, colFilters: keptFilters }));
  const [showKept, setShowKept] = useState(() => linkWhere === undefined && hasFilter(kept));
  const [total, setTotal] = useState<number | null>(null);
  const [countPending, setCountPending] = useState(false);

  const entity = tab.payload.entity;
  const engine = profile?.engine ?? "sqlite";

  // Combined WHERE: manual box AND each non-empty per-column filter.
  const effectiveWhere = useMemo(
    () => combineWhere(engine, where, colFilters, meta),
    [where, colFilters, meta, engine],
  );

  const effectiveOrderBy = useMemo(
    () => (sorts.length > 0 ? orderByClause(engine, sorts) : orderBy.trim()),
    [sorts, orderBy, engine],
  );

  // Keep query inputs in a ref so `load` keeps a stable identity (the mount
  // effect must not refire per keystroke).
  const viewRef = useRef<TableView>(EMPTY_VIEW);
  viewRef.current = { where, orderBy, sorts, colFilters, hidden: [...hidden] };
  /** What the rows on screen were read with: only a filter that worked is kept. */
  const appliedRef = useRef<TableView | null>(null);
  const keep = (v: TableView) => {
    appliedRef.current = v;
    if (!profile || !entity) return;
    const filter = linkWhere === undefined ? v : readTableView(profile.id, entity);
    saveTableView(profile.id, entity, { ...v, where: filter.where, colFilters: filter.colFilters });
  };

  const loadCount = useCallback(
    async (whereClause: string) => {
      if (!profile || !entity) return;
      setCountPending(true);
      setTotal(null);
      try {
        let sql = `SELECT COUNT(*) FROM ${qualifiedTable(profile.engine, tab)}`;
        if (whereClause.trim()) sql += ` WHERE ${whereClause.trim()}`;
        const query_id = crypto.randomUUID();
        const res = await withTimeout(
          ipc.executeQuery(
            profile.id,
            { kind: "Sql", text: sql },
            { namespace: entity.namespace, batch_size: 1, query_id },
          ),
          5000,
        );
        // Nobody waits for a slow count any more, so do not leave it running.
        if (!res) void ipc.cancelQuery(profile.id, query_id).catch(() => {});
        const v = res?.rows[0]?.[0];
        setTotal(v && (v.t === "Int" || v.t === "UInt") ? v.v : null);
      } catch {
        setTotal(null);
      } finally {
        setCountPending(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [profile?.id, entity?.name, tab],
  );

  const load = useCallback(
    async (override?: Partial<TableView>) => {
      if (!profile || !entity) return;
      const asked = { ...viewRef.current, ...override };
      const query_id = crypto.randomUUID();
      setLoading(tab.id, query_id);
      try {
        const m = await ipc.describeEntity(profile.id, entity);
        setMeta(m);
        cacheMeta(profile.id, entity.name, m);
        const v = fitView(asked, [...m.columns.map((c) => c.name), "rowid"]);
        if (v.sorts.length < asked.sorts.length) setSorts(v.sorts);
        const w = combineWhere(profile.engine, v.where, v.colFilters, m);
        const ob = v.sorts.length > 0 ? orderByClause(profile.engine, v.sorts) : v.orderBy.trim();
        const sql = buildSelect(profile.engine, tab, m, w, ob);
        const result = await ipc.executeQuery(
          profile.id,
          { kind: "Sql", text: sql },
          { namespace: entity.namespace, batch_size: useSettings.getState().batchSize, query_id },
        );
        setResult(tab.id, result);
        keep(v);
        void loadCount(w);
      } catch (e) {
        setFailure(tab.id, e);
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    },
    [profile?.id, entity?.name],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const pkCols = useMemo(() => {
    const explicit = (meta?.columns ?? []).filter((c) => c.is_pk).map((c) => c.name);
    if (explicit.length > 0) return explicit;
    if (meta?.info?.row_key === "rowid") return ["rowid"];
    return [];
  }, [meta]);

  const rowMap = useMemo<RowMapping>(
    () => ({ keys: pkCols.map((c) => ({ result: c, column: c })), columnOf: (name) => name }),
    [pkCols],
  );
  const editing = useRowEditing(
    tab.id,
    profile && entity ? { profileId: profile.id, entity, map: rowMap } : null,
    () => load(),
  );

  // Header click / header menu → new sort keys, re-queried server-side.
  const onSortChange = useCallback(
    (next: SortKey[]) => {
      setSorts(next);
      void load({ sorts: next });
    },
    [load],
  );

  // Quick filter from the grid: AND it onto the WHERE box and re-query.
  const onAddFilter = useCallback(
    (clause: string) => {
      const next = appendCondition(where, clause);
      setWhere(next);
      void load({ where: next });
    },
    [where, load],
  );

  const clearWhere = useCallback(() => {
    setWhere("");
    void load({ where: "" });
  }, [load]);

  const clearAllFilters = () => {
    setShowKept(false);
    setWhere("");
    setColFilters({});
    void load({ where: "", colFilters: {} });
  };

  const onHiddenChange = (next: Set<string>) => {
    setHidden(next);
    if (appliedRef.current) keep({ ...appliedRef.current, hidden: [...next] });
  };

  // Foreign key → open the referenced table filtered to the parent row.
  const openTab = useTabs((s) => s.open);
  const onFollowFk = useCallback(
    (fk: FkInfo, fkWhere: string) => {
      if (!profile || !entity) return;
      const ns = fkTargetNamespace(engine, fk, entity.namespace);
      openTab({
        kind: "table",
        title: fk.ref_table,
        profileId: profile.id,
        payload: { entity: { namespace: ns, name: fk.ref_table }, initialWhere: fkWhere },
      });
    },
    [profile, entity, engine, openTab],
  );

  const readFullCell = useCallback(
    (rowIndex: number, column: string): Promise<DbValue> => {
      const r = resultState?.result;
      if (!profile || !entity || !r) return Promise.reject(new Error("no connection"));
      return ipc.readCell(profile.id, entity, column, rowKey(r, rowIndex, rowMap));
    },
    [profile, entity, resultState, rowMap],
  );

  if (!profile || !entity) {
    return <div className="p-4 text-sm text-zinc-500">Table tab missing context.</div>;
  }

  const editable = !readOnly && pkCols.length > 0 && profile.engine !== "mongodb" && profile.engine !== "redis";

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-zinc-800 bg-zinc-950/60 px-2 py-1">
        <button className={btn} onClick={() => void load()}>
          ⟳ Refresh
        </button>
        <StopButton tabId={tab.id} profileId={profile.id} />
        {editable && (
          <button className={btn} onClick={editing.addRow}>
            + Row
          </button>
        )}
        <button className={btn} onClick={() => setShowExport(true)}>
          Export…
        </button>
        {editable && (
          <button className={btn} onClick={() => setShowImport(true)}>
            Import CSV…
          </button>
        )}
        {editable && meta?.columns.some((c) => BINARY_TYPE.test(c.data_type)) && (
          <button className={btn} onClick={() => setShowFiles(true)} title="One new row per file">
            Insert files…
          </button>
        )}
        <button
          className={showFilters ? btnPrimary : btn}
          onClick={() => setShowFilters((v) => !v)}
          title="Per-column filters"
        >
          Filters
        </button>
        {!editable && meta && (
          <span className="text-[11px] text-amber-500/80">{readOnly ? "read-only connection" : "no key — read-only"}</span>
        )}
        {editing.bar}
        <span className="ml-auto text-[11px] text-zinc-600">
          {entity.namespace.database ?? entity.namespace.schema ?? ""} / {entity.name}
        </span>
      </div>

      {editing.messages}
      {showKept && where === kept.where && colFilters === keptFilters && (
        <div className="flex items-center gap-3 border-b border-zinc-800 px-3 py-1 text-[11px] text-amber-400">
          <span>Showing only some rows: the filter from last time is still on.</span>
          <button className="underline hover:text-amber-200" onClick={clearAllFilters}>
            Show all rows
          </button>
          <button className="ml-auto" aria-label="Dismiss" onClick={() => setShowKept(false)}>
            ✕
          </button>
        </div>
      )}

      <div className="flex items-center gap-2 border-b border-zinc-800 bg-zinc-950/40 px-2 py-1">
        <span className="text-[11px] text-zinc-500">WHERE</span>
        <input
          className="min-w-0 flex-1 rounded border border-zinc-800 bg-zinc-950 px-2 py-0.5 font-mono text-xs text-zinc-200 outline-none focus:border-sky-600"
          placeholder="ví dụ: status = 1 AND name LIKE '%abc%'"
          value={where}
          onChange={(e) => setWhere(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void load()}
        />
        {where.trim() && (
          <button
            className="text-xs text-zinc-500 hover:text-zinc-200"
            title="Clear the WHERE filter"
            onClick={clearWhere}
          >
            ✕
          </button>
        )}
        <span className="text-[11px] text-zinc-500">ORDER BY</span>
        <input
          className="w-48 rounded border border-zinc-800 bg-zinc-950 px-2 py-0.5 font-mono text-xs text-zinc-200 outline-none focus:border-sky-600"
          placeholder="id DESC"
          value={orderBy}
          onChange={(e) => {
            setOrderBy(e.target.value);
            setSorts([]);
          }}
          onKeyDown={(e) => e.key === "Enter" && void load()}
        />
        <button className={btn} onClick={() => void load()}>
          Apply
        </button>
      </div>

      {showFilters && meta && (
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 bg-zinc-950/30 px-2 py-1.5">
          {meta.columns.map((c) => (
            <div key={c.name} className="flex items-center gap-1">
              <span className="text-[10px] text-zinc-500">{c.name}</span>
              <input
                className="w-28 rounded border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 font-mono text-[11px] text-zinc-200 outline-none focus:border-sky-600"
                value={colFilters[c.name] ?? ""}
                onChange={(e) => setColFilters((f) => ({ ...f, [c.name]: e.target.value }))}
                onKeyDown={(e) => e.key === "Enter" && void load()}
              />
            </div>
          ))}
          <button className={btn} onClick={() => void load()}>
            Apply
          </button>
          <button
            className={btn}
            onClick={() => {
              setColFilters({});
              void load({ colFilters: {} });
            }}
          >
            Clear
          </button>
        </div>
      )}

      <ResultViewToggle view={view} onChange={setView} />
      <div className="min-h-0 flex-1">
        {view === "chart" ? (
          <ChartView tabId={tab.id} />
        ) : view === "dashboard" ? (
          <DashboardView tabId={tab.id} />
        ) : (
          <ResultGrid
            tabId={tab.id}
            editable={editable}
            hidden={hidden}
            onHiddenChange={onHiddenChange}
            sorts={sorts}
            onSortChange={onSortChange}
            readFullCell={pkCols.length ? readFullCell : undefined}
            tableName={entity.name}
            meta={meta}
            namespace={entity.namespace}
            onAddFilter={onAddFilter}
            onFollowFk={onFollowFk}
          />
        )}
      </div>
      {view === "table" && (
        <ResultMeta tabId={tab.id} total={total} countPending={countPending} />
      )}

      {editing.dialog}

      {showExport && (
        <ExportDialog
          profileId={profile.id}
          input={{
            kind: "Sql",
            text: buildSelect(profile.engine, tab, meta, effectiveWhere, effectiveOrderBy),
          }}
          namespace={entity.namespace}
          tableName={entity.name}
          // Real PK only: a SQLite rowid is not part of `SELECT *`.
          keyColumns={(meta?.columns ?? []).filter((c) => c.is_pk).map((c) => c.name)}
          onClose={() => setShowExport(false)}
        />
      )}
      {showFiles && meta && (
        <InsertFilesDialog
          profileId={profile.id}
          entity={entity}
          columns={meta.columns}
          onClose={(inserted) => {
            setShowFiles(false);
            if (inserted) void load();
          }}
        />
      )}
      {showImport && meta && (
        <ImportDialog
          profileId={profile.id}
          entity={entity}
          columns={meta.columns.map((c) => c.name)}
          onClose={() => {
            setShowImport(false);
            void load();
          }}
        />
      )}
    </div>
  );
}
