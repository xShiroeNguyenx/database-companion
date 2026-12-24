import { useEffect, useState } from "react";
import { useResults } from "../../stores/results";
import { ChartView } from "../chart/ChartView";
import { DashboardView } from "../chart/DashboardView";
import { ResultViewToggle, type ResultView } from "../chart/ResultViewToggle";
import { ResultGrid } from "../grid/ResultGrid";
import { ResultMeta } from "../grid/ResultMeta";
import { StaticResultGrid } from "../grid/StaticResultGrid";

/** Live result with a Table / Chart / Dashboard view toggle. */
function LiveResult({ tabId }: { tabId: string }) {
  const [view, setView] = useState<ResultView>("table");
  return (
    <div className="flex h-full flex-col">
      <ResultViewToggle view={view} onChange={setView} />
      <div className="min-h-0 flex-1">
        {view === "chart" ? (
          <ChartView tabId={tabId} />
        ) : view === "dashboard" ? (
          <DashboardView tabId={tabId} />
        ) : (
          <ResultGrid tabId={tabId} />
        )}
      </div>
      {view === "table" && <ResultMeta tabId={tabId} />}
    </div>
  );
}

/**
 * Result area for a query tab. A single SELECT renders one grid; a
 * multi-statement script gets a sub-tab strip (Result 1…N · Messages), where
 * the final statement keeps its live cursor and the earlier ones are static.
 */
export function QueryResults({ tabId }: { tabId: string }) {
  const state = useResults((s) => s.byTab[tabId]);
  const result = state?.result ?? null;

  const prior = result?.prior_results ?? [];
  const messages = result?.messages ?? [];
  const finalIsRow =
    !!result && (result.columns.length > 0 || result.has_more || result.rows.length > 0);

  // Pane list: prior results, then the final live result, then Messages.
  type Pane = { key: string; label: string };
  const panes: Pane[] = [
    ...prior.map((_, i) => ({ key: `p${i}`, label: `Result ${i + 1}` })),
    ...(finalIsRow ? [{ key: "final", label: `Result ${prior.length + 1}` }] : []),
    ...(messages.length > 0 ? [{ key: "msg", label: "Messages" }] : []),
  ];

  const finalIdx = finalIsRow ? prior.length : Math.max(0, panes.length - 1);
  const [active, setActive] = useState(0);
  useEffect(() => {
    setActive(finalIdx);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result]);

  // Single plain result (no prior, no messages): render directly.
  if (panes.length <= 1 && messages.length === 0) {
    return <LiveResult tabId={tabId} />;
  }

  const current = panes[Math.min(active, panes.length - 1)];

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-zinc-800 bg-zinc-950/60 px-1 py-0.5">
        {panes.map((p, i) => (
          <button
            key={p.key}
            className={`whitespace-nowrap rounded px-2 py-0.5 text-[11px] ${
              i === Math.min(active, panes.length - 1)
                ? "bg-zinc-800 text-zinc-100"
                : "text-zinc-400 hover:bg-zinc-800/60"
            }`}
            onClick={() => setActive(i)}
          >
            {p.label}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1">
        {current?.key === "msg" ? (
          <div className="h-full overflow-auto p-3 font-mono text-xs text-zinc-300">
            {messages.length === 0 ? (
              <span className="text-zinc-600">No messages.</span>
            ) : (
              messages.map((m, i) => (
                <div key={i} className="border-b border-zinc-800/50 py-0.5">
                  {m}
                </div>
              ))
            )}
          </div>
        ) : current?.key === "final" ? (
          <LiveResult tabId={tabId} />
        ) : current ? (
          <PriorPane index={Number(current.key.slice(1))} tabId={tabId} />
        ) : null}
      </div>
    </div>
  );
}

function PriorPane({ tabId, index }: { tabId: string; index: number }) {
  const sr = useResults((s) => s.byTab[tabId]?.result?.prior_results?.[index]);
  if (!sr) return null;
  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1">
        <StaticResultGrid columns={sr.columns} rows={sr.rows} />
      </div>
      <div className="flex items-center gap-3 border-t border-zinc-800 bg-zinc-950 px-3 py-1 text-[11px] text-zinc-500">
        <span>{sr.rows.length.toLocaleString()} row(s)</span>
        {sr.truncated && <span className="text-amber-400">first {sr.rows.length} only</span>}
        {sr.affected > 0 && <span>{sr.affected} affected</span>}
      </div>
    </div>
  );
}
