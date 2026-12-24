import { useResults } from "../../stores/results";
import { ErrorBanner, Spinner } from "../ui";

interface Props {
  tabId: string;
  /** DataTab: total matching rows (SELECT COUNT(*)). `null` = unknown/timed out. */
  total?: number | null;
  /** DataTab: the COUNT query is still running. */
  countPending?: boolean;
}

/** Status line under a result grid: row counts, timing, messages, errors. */
export function ResultMeta({ tabId, total, countPending }: Props) {
  const state = useResults((s) => s.byTab[tabId]);
  if (!state) return null;
  if (state.loading && !state.result) return <Spinner />;
  if (state.error) return <ErrorBanner message={state.error} />;
  if (state.stopped) {
    return (
      <div className="border-t border-zinc-800 bg-zinc-950 px-3 py-1 text-[11px] text-amber-400">
        Query stopped.{state.result ? " The rows shown are from the previous run." : ""}
      </div>
    );
  }
  const r = state.result;
  if (!r) return null;

  const loaded = r.rows.length;
  const showTotal = countPending !== undefined || total !== undefined;
  return (
    <div className="flex items-center gap-4 border-t border-zinc-800 bg-zinc-950 px-3 py-1 text-[11px] text-zinc-500">
      <span>
        {showTotal ? (
          <>
            {loaded.toLocaleString()} of{" "}
            {countPending ? "…" : total != null ? total.toLocaleString() : "~?"}
          </>
        ) : (
          <>
            {loaded.toLocaleString()} row(s){r.has_more ? "+" : ""}
          </>
        )}
      </span>
      {r.affected_rows > 0 && <span>{r.affected_rows} affected</span>}
      <span>{r.elapsed_ms} ms</span>
      {r.messages.length > 0 && (
        <span className="truncate text-zinc-600">{r.messages.join(" · ")}</span>
      )}
    </div>
  );
}
