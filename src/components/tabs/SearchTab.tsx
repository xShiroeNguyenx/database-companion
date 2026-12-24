// Find text in every table of a namespace: one COUNT(*) per table, results
// shown as they arrive, stoppable between tables.

import { useCallback, useEffect, useRef, useState } from "react";
import { countWhereSql, searchableColumns, searchCondition, type TextMatch } from "../../lib/dbTools";
import { fetchText } from "../../lib/fetchRows";
import { ipc } from "../../lib/ipc";
import { useConnections } from "../../stores/connections";
import { useTabs, type Tab } from "../../stores/tabs";
import { useTree } from "../../stores/tree";
import { errorMessage, isCancelled } from "../../types/db";
import { btn, btnPrimary, inputCls } from "../ui";

interface Hit {
  table: string;
  count: number;
  columns: number;
  where: string;
}

export function SearchTab({ tab }: { tab: Tab }) {
  const profile = useConnections((s) => s.profiles.find((p) => p.id === tab.profileId));
  const ns = tab.payload.namespace ?? {};
  const [text, setText] = useState("");
  const [match, setMatch] = useState<TextMatch>("contains");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [allTypes, setAllTypes] = useState(false);
  const [views, setViews] = useState(false);
  const [tableFilter, setTableFilter] = useState("");
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number; table: string } | null>(null);
  const [hits, setHits] = useState<Hit[]>([]);
  const [failures, setFailures] = useState<{ table: string; message: string }[]>([]);
  const [searched, setSearched] = useState<string | null>(null);
  const stop = useRef(false);
  const queryId = useRef<string | null>(null);
  const profileId = profile?.id;

  /** Stop after this table, and stop the query that is searching it. */
  const halt = useCallback(() => {
    stop.current = true;
    if (profileId && queryId.current) void ipc.cancelQuery(profileId, queryId.current).catch(() => {});
  }, [profileId]);

  useEffect(() => halt, [halt]);

  if (!profile) return <div className="p-4 text-xs text-zinc-500">Connection not found.</div>;
  const engine = profile.engine;
  const label = ns.schema ?? ns.database ?? profile.name;

  const run = async () => {
    if (!text) return;
    stop.current = false;
    setRunning(true);
    setHits([]);
    setFailures([]);
    setSearched(null);
    const opts = { match, caseSensitive, allTypes };
    let done = 0;
    try {
      const tree = useTree.getState();
      const entities = await tree.loadEntities(profile.id, ns);
      const filter = tableFilter.trim().toLowerCase();
      const tables = entities
        .filter((e) => e.kind === "table" || (views && e.kind === "view"))
        .filter((e) => !filter || e.name.toLowerCase().includes(filter))
        .map((e) => e.name);
      for (const table of tables) {
        if (stop.current) break;
        setProgress({ done, total: tables.length, table });
        try {
          const meta = await ipc.describeEntity(profile.id, { namespace: ns, name: table });
          const where = searchCondition(engine, meta.columns, text, opts);
          if (where) {
            queryId.current = crypto.randomUUID();
            const rows = await fetchText(profile.id, countWhereSql(engine, ns, table, where), {
              namespace: ns,
              query_id: queryId.current,
            });
            const count = Number(rows[0]?.[0] ?? 0);
            if (count > 0) {
              const columns = searchableColumns(meta.columns, opts).length;
              setHits((h) => [...h, { table, count, columns, where }]);
            }
          }
        } catch (e) {
          if (isCancelled(e)) break;
          setFailures((f) => [...f, { table, message: errorMessage(e) }]);
        }
        done++;
      }
      setSearched(`${done} of ${tables.length} table(s) searched${stop.current ? " — stopped" : ""}`);
    } catch (e) {
      setFailures((f) => [...f, { table: label, message: errorMessage(e) }]);
    } finally {
      setRunning(false);
      setProgress(null);
    }
  };

  const open = (h: Hit) =>
    useTabs.getState().open({
      kind: "table",
      title: h.table,
      profileId: profile.id,
      payload: { entity: { namespace: ns, name: h.table }, initialWhere: h.where },
    });

  const total = hits.reduce((a, h) => a + h.count, 0);

  return (
    <div className="flex h-full flex-col overflow-hidden text-xs">
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 px-3 py-2">
        <span className="text-zinc-400">
          Find text in <span className="font-mono text-zinc-200">{label}</span>
        </span>
        <input
          autoFocus
          className={`${inputCls} w-64 font-mono`}
          placeholder="text to find"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && !running && void run()}
        />
        <select className={`${inputCls} w-32`} value={match} onChange={(e) => setMatch(e.target.value as TextMatch)}>
          <option value="contains">contains</option>
          <option value="starts">starts with</option>
          <option value="exact">exact value</option>
        </select>
        <label className="flex items-center gap-1 text-zinc-400">
          <input type="checkbox" checked={caseSensitive} onChange={(e) => setCaseSensitive(e.target.checked)} />
          Case-sensitive
        </label>
        <label className="flex items-center gap-1 text-zinc-400" title="Numbers, dates and other non-text columns, compared as text">
          <input type="checkbox" checked={allTypes} onChange={(e) => setAllTypes(e.target.checked)} />
          All column types
        </label>
        <label className="flex items-center gap-1 text-zinc-400">
          <input type="checkbox" checked={views} onChange={(e) => setViews(e.target.checked)} />
          Views too
        </label>
        <input
          className={`${inputCls} w-40`}
          placeholder="only tables named…"
          value={tableFilter}
          onChange={(e) => setTableFilter(e.target.value)}
        />
        {running ? (
          <button className={btn} onClick={halt}>
            Stop
          </button>
        ) : (
          <button className={btnPrimary} disabled={!text} onClick={() => void run()}>
            Search
          </button>
        )}
      </div>

      <div className="px-3 py-1.5 text-zinc-500">
        {progress
          ? `Searching ${progress.done + 1} of ${progress.total}: ${progress.table}…`
          : searched
            ? `${total} matching row(s) in ${hits.length} table(s) · ${searched}`
            : "Each table is searched with one COUNT(*) query; large tables can take a while."}
      </div>

      <div className="min-h-0 flex-1 overflow-auto px-3 pb-3">
        {hits.length > 0 && (
          <table className="w-full max-w-3xl">
            <thead className="text-left text-zinc-500">
              <tr>
                <th className="py-1 font-medium">Table</th>
                <th className="py-1 text-right font-medium">Matching rows</th>
                <th className="py-1 text-right font-medium">Columns searched</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {hits.map((h) => (
                <tr key={h.table} className="border-t border-zinc-800/60 hover:bg-zinc-800/40">
                  <td className="py-1 font-mono text-zinc-200">{h.table}</td>
                  <td className="py-1 text-right tabular-nums">{h.count.toLocaleString()}</td>
                  <td className="py-1 text-right tabular-nums text-zinc-500">{h.columns}</td>
                  <td className="py-1 text-right">
                    <button className={btn} onClick={() => open(h)} title="Open the table filtered to the matching rows">
                      Show rows
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {failures.length > 0 && (
          <div className="mt-3 max-w-3xl rounded bg-red-950/40 p-2 text-red-300">
            <div className="mb-1 font-medium">{failures.length} table(s) could not be searched:</div>
            {failures.map((f) => (
              <div key={f.table} className="font-mono">
                {f.table}: {f.message}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
