// Database overview: every table and view of a namespace with its size,
// estimated rows, engine and collation — sortable, with totals.

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  formatBytes,
  objectSizesSql,
  parseObjectSizes,
  sizeTotals,
  totalBytes,
  type ObjectSize,
} from "../../lib/dbTools";
import { fetchText } from "../../lib/fetchRows";
import { useConnections } from "../../stores/connections";
import { useTabs, type Tab } from "../../stores/tabs";
import { errorMessage } from "../../types/db";
import { btn, ErrorBanner, inputCls, Spinner } from "../ui";

type SortCol = "name" | "type" | "rows" | "data" | "index" | "total" | "free" | "engine" | "collation" | "updated";

const SORT_VALUE: Record<SortCol, (s: ObjectSize) => string | number | null> = {
  name: (s) => s.name.toLowerCase(),
  type: (s) => s.type,
  rows: (s) => s.rows,
  data: (s) => s.dataBytes,
  index: (s) => s.indexBytes,
  total: (s) => totalBytes(s),
  free: (s) => s.freeBytes,
  engine: (s) => s.engine,
  collation: (s) => s.collation,
  updated: (s) => s.updated,
};

export function OverviewTab({ tab }: { tab: Tab }) {
  const profile = useConnections((s) => s.profiles.find((p) => p.id === tab.profileId));
  const ns = useMemo(() => tab.payload.namespace ?? {}, [tab.payload.namespace]);
  const [sizes, setSizes] = useState<ObjectSize[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<{ col: SortCol; desc: boolean }>({ col: "total", desc: true });

  const engine = profile?.engine;
  const pid = profile?.id;

  const load = useCallback(async () => {
    if (!pid || !engine) return;
    setLoading(true);
    setError(null);
    setNote(null);
    try {
      let rows: (string | null)[][];
      try {
        rows = await fetchText(pid, objectSizesSql(engine, ns), { batch_size: 10000 });
      } catch (e) {
        if (engine !== "sqlite") throw e;
        // SQLite builds without the dbstat table: list the objects without sizes.
        rows = await fetchText(pid, objectSizesSql(engine, ns, false), { batch_size: 10000 });
        setNote(`Sizes are unavailable on this SQLite build (${errorMessage(e)}).`);
      }
      setSizes(parseObjectSizes(rows));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [pid, engine, ns]);

  useEffect(() => {
    void load();
  }, [load]);

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const list = (sizes ?? []).filter((s) => !f || s.name.toLowerCase().includes(f));
    const get = SORT_VALUE[sort.col];
    return [...list].sort((a, b) => {
      const x = get(a);
      const y = get(b);
      // Unknown values always last.
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
      const c = x < y ? -1 : x > y ? 1 : 0;
      return sort.desc ? -c : c;
    });
  }, [sizes, filter, sort]);

  if (!profile) return <div className="p-4 text-xs text-zinc-500">Connection not found.</div>;
  const label = ns.schema ?? ns.database ?? profile.name;
  const totals = sizeTotals(shown);
  const mysql = profile.engine === "mysql" || profile.engine === "mariadb";

  const head = (col: SortCol, text: string, right = false) => (
    <th
      className={`cursor-pointer select-none whitespace-nowrap px-2 py-1 font-medium hover:text-zinc-300 ${right ? "text-right" : ""}`}
      onClick={() => setSort((s) => ({ col, desc: s.col === col ? !s.desc : col !== "name" }))}
    >
      {text}
      {sort.col === col ? (sort.desc ? " ▼" : " ▲") : ""}
    </th>
  );

  const open = (s: ObjectSize) =>
    useTabs.getState().open({
      kind: "table",
      title: s.name,
      profileId: profile.id,
      payload: { entity: { namespace: ns, name: s.name } },
    });

  return (
    <div className="flex h-full flex-col overflow-hidden text-xs">
      <div className="flex items-center gap-2 border-b border-zinc-800 px-3 py-2">
        <span className="text-zinc-400">
          Overview of <span className="font-mono text-zinc-200">{label}</span>
        </span>
        <input
          className={`${inputCls} w-48`}
          placeholder="filter by name"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <button className={btn} onClick={() => void load()} disabled={loading}>
          Refresh
        </button>
        {loading && <Spinner />}
        {sizes && (
          <span className="ml-auto text-zinc-500">
            {shown.length} object(s) · {formatBytes(totals.totalBytes)}
            {profile.engine !== "sqlite" && ` · ~${totals.rows.toLocaleString()} rows`}
          </span>
        )}
      </div>
      {error && <ErrorBanner message={error} />}
      {note && <div className="px-3 py-1 text-amber-300/80">{note}</div>}
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full">
          <thead className="sticky top-0 bg-zinc-900 text-left text-zinc-500">
            <tr>
              {head("name", "Name")}
              {head("type", "Type")}
              {head("rows", "Rows (est.)", true)}
              {head("data", "Data", true)}
              {head("index", "Indexes", true)}
              {head("total", "Total", true)}
              {mysql && head("free", "Free", true)}
              {mysql && head("engine", "Engine")}
              {mysql && head("collation", "Collation")}
              {mysql && head("updated", "Updated")}
              <th className="px-2 py-1 font-medium">Comment</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((s) => (
              <tr key={s.name} className="border-t border-zinc-800/60 hover:bg-zinc-800/40">
                <td className="px-2 py-1">
                  <button className="font-mono text-zinc-200 hover:underline" onClick={() => open(s)}>
                    {s.name}
                  </button>
                </td>
                <td className="px-2 py-1 text-zinc-500">{s.type}</td>
                <td className="px-2 py-1 text-right tabular-nums">{s.rows?.toLocaleString() ?? ""}</td>
                <td className="px-2 py-1 text-right tabular-nums">{formatBytes(s.dataBytes)}</td>
                <td className="px-2 py-1 text-right tabular-nums">{formatBytes(s.indexBytes)}</td>
                <td className="px-2 py-1 text-right tabular-nums text-zinc-200">{formatBytes(totalBytes(s))}</td>
                {mysql && <td className="px-2 py-1 text-right tabular-nums">{formatBytes(s.freeBytes)}</td>}
                {mysql && <td className="px-2 py-1">{s.engine ?? ""}</td>}
                {mysql && <td className="px-2 py-1 text-zinc-500">{s.collation ?? ""}</td>}
                {mysql && <td className="whitespace-nowrap px-2 py-1 text-zinc-500">{s.updated ?? ""}</td>}
                <td className="max-w-xs truncate px-2 py-1 text-zinc-500" title={s.comment ?? ""}>
                  {s.comment ?? ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {sizes && shown.length === 0 && <div className="p-3 text-zinc-500">No tables or views.</div>}
      </div>
      <div className="border-t border-zinc-800 px-3 py-1 text-[11px] text-zinc-500">
        Row counts and sizes come from the server's statistics and can lag behind the real values
        {profile.engine === "postgres" ? " (run ANALYZE to refresh them)" : ""}.
      </div>
    </div>
  );
}
