import { useEffect, useState } from "react";
import type { EditableTarget, NotEditable } from "../../lib/editableResult";
import { ipc } from "../../lib/ipc";
import { rowKey } from "../../lib/rowChanges";
import { useResults } from "../../stores/results";
import type { DbValue } from "../../types/db";
import { ChartView } from "../chart/ChartView";
import { DashboardView } from "../chart/DashboardView";
import { ResultViewToggle, type ResultView } from "../chart/ResultViewToggle";
import { ResultGrid } from "../grid/ResultGrid";
import { ResultMeta } from "../grid/ResultMeta";
import { useRowEditing } from "../grid/RowEditing";
import { StaticResultGrid } from "../grid/StaticResultGrid";

export interface ResultEditing {
  profileId: string;
  /** Null while it is being worked out. */
  target: EditableTarget | NotEditable | null;
  /** Run the SELECT again after a change. */
  reload: (statement: string) => Promise<void>;
}

/** Live result with a Table / Chart / Dashboard view toggle. */
function LiveResult({ tabId, editing }: { tabId: string; editing: ResultEditing }) {
  const [view, setView] = useState<ResultView>("table");
  const { profileId, target: t, reload } = editing;
  const target = t && !("reason" in t) ? t : null;
  const rows = useRowEditing(tabId, target && { profileId, entity: target.entity, map: target }, async () => {
    if (target) await reload(target.statement);
  });

  const readFullCell = (row: number, column: string): Promise<DbValue> => {
    const result = useResults.getState().byTab[tabId]?.result;
    const name = target?.columnOf(column);
    if (!target || !result || !name) return Promise.reject(new Error("this column is not read from a table directly"));
    return ipc.readCell(profileId, target.entity, name, rowKey(result, row, target));
  };

  return (
    <div className="flex h-full flex-col">
      <ResultViewToggle view={view} onChange={setView}>
        {target ? (
          <>
            <button
              className="rounded px-2 py-0.5 text-[11px] text-zinc-400 hover:bg-zinc-800"
              title={`Add a row to ${target.entity.name}`}
              onClick={rows.addRow}
            >
              + Row
            </button>
            {rows.bar}
          </>
        ) : (
          t && (
            <span className="truncate text-[11px] text-zinc-600" title={`Read-only: ${(t as NotEditable).reason}`}>
              read-only: {(t as NotEditable).reason}
            </span>
          )
        )}
      </ResultViewToggle>
      {rows.messages}
      {rows.dialog}
      <div className="min-h-0 flex-1">
        {view === "chart" ? (
          <ChartView tabId={tabId} />
        ) : view === "dashboard" ? (
          <DashboardView tabId={tabId} />
        ) : (
          <ResultGrid
            tabId={tabId}
            editable={target !== null}
            readOnly={target?.readOnly}
            meta={target?.meta}
            namespace={target?.entity.namespace}
            tableName={target?.entity.name}
            readFullCell={target ? readFullCell : undefined}
          />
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
export function QueryResults({ tabId, editing }: { tabId: string; editing: ResultEditing }) {
  const state = useResults((s) => s.byTab[tabId]);
  const result = state?.result ?? null;

  const prior = result?.prior_results ?? [];
  const messages = result?.messages ?? [];
  const errors = result?.errors ?? [];
  const finalIsRow =
    !!result && (result.columns.length > 0 || result.has_more || result.rows.length > 0);

  // Pane list: prior results, then the final live result, then Messages.
  type Pane = { key: string; label: string };
  const panes: Pane[] = [
    ...prior.map((_, i) => ({ key: `p${i}`, label: `Result ${i + 1}` })),
    ...(finalIsRow ? [{ key: "final", label: `Result ${prior.length + 1}` }] : []),
    ...(messages.length > 0 ? [{ key: "msg", label: errors.length > 0 ? `Messages · ${errors.length} failed` : "Messages" }] : []),
  ];

  // Failures are shown first: the results alone would look like a success.
  const finalIdx = errors.length > 0 ? panes.length - 1 : finalIsRow ? prior.length : Math.max(0, panes.length - 1);
  const [active, setActive] = useState(0);
  useEffect(() => {
    setActive(finalIdx);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result?.columns]);

  // Single plain result (no prior, no messages): render directly.
  if (panes.length <= 1 && messages.length === 0) {
    return <LiveResult tabId={tabId} editing={editing} />;
  }

  const current = panes[Math.min(active, panes.length - 1)];
  // The grid shows these itself; the other panes would pass off the run before as this one.
  const failure = current?.key === "final" ? null : (state?.error ?? (state?.stopped ? "The query was stopped." : null));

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
            } ${p.key === "msg" && errors.length > 0 ? "text-red-400" : ""}`}
            onClick={() => setActive(i)}
          >
            {p.label}
          </button>
        ))}
      </div>
      {failure && (
        <div role="alert" className="max-h-1/2 shrink-0 overflow-auto border-b border-zinc-800 p-3 font-mono text-xs text-red-300">
          <div className="whitespace-pre-wrap break-words">{failure}</div>
          <div className="mt-1 text-zinc-500">Below is the result of the run before.</div>
        </div>
      )}

      <div className={`min-h-0 flex-1 ${failure ? "opacity-50" : ""}`}>
        {current?.key === "msg" ? (
          <div className="h-full overflow-auto p-3 font-mono text-xs text-zinc-300">
            {messages.length === 0 ? (
              <span className="text-zinc-600">No messages.</span>
            ) : (
              messages.map((m, i) => {
                const failed = errors.find((e) => m.startsWith(`statement ${e.index}: failed:`));
                return (
                  <div key={i} className={`border-b border-zinc-800/50 py-0.5 ${failed ? "text-red-300" : ""}`}>
                    {m}
                    {failed && <div className="truncate pl-4 text-zinc-500">{failed.statement}</div>}
                  </div>
                );
              })
            )}
          </div>
        ) : current?.key === "final" ? (
          <LiveResult tabId={tabId} editing={editing} />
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
