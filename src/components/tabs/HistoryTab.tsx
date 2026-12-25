import { useCallback, useEffect, useState } from "react";
import { ipc } from "../../lib/ipc";
import { useConnections } from "../../stores/connections";
import { confirmAction } from "../../stores/settings";
import { useTabs } from "../../stores/tabs";
import type { HistoryEntry } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, ErrorBanner, inputCls } from "../ui";

export function HistoryTab() {
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const profiles = useConnections((s) => s.profiles);
  const tabs = useTabs();

  const load = useCallback(async (q: string) => {
    try {
      setEntries(await ipc.historyList(q, 300));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    void load("");
  }, [load]);

  const rerun = (e: HistoryEntry) => {
    const profile = profiles.find((p) => p.id === e.profile_id);
    if (!profile) return;
    tabs.open({
      kind: "query",
      title: `Query · ${profile.name}`,
      profileId: profile.id,
      payload: { sql: e.query },
    });
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-zinc-800 bg-zinc-950/60 p-2">
        <input
          className={`${inputCls} max-w-md`}
          placeholder="Search queries…"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            void load(e.target.value);
          }}
        />
        <button
          className={btn}
          onClick={async () => {
            if (await confirmAction("Clear all history?")) {
              void ipc.historyClear().then(() => load(""));
            }
          }}
        >
          Clear history
        </button>
      </div>
      {error && <ErrorBanner message={error} />}
      <div className="min-h-0 flex-1 overflow-auto">
        {entries.map((e) => (
          <div
            key={e.id}
            className="cursor-pointer border-b border-zinc-800/60 px-3 py-2 hover:bg-zinc-800/50"
            onDoubleClick={() => rerun(e)}
            title="Double-click to open in a query tab"
          >
            <div className="flex items-center gap-3 text-[11px] text-zinc-500">
              <span className={e.status === "ok" ? "text-emerald-500" : "text-red-400"}>
                {e.status}
              </span>
              <span>{e.profile_name || e.profile_id.slice(0, 8)}</span>
              <span>{new Date(e.started_at).toLocaleString()}</span>
              <span>{e.duration_ms} ms</span>
              <span>{e.row_count} rows</span>
            </div>
            <div className="mt-0.5 truncate font-mono text-xs text-zinc-300">{e.query}</div>
            {e.error && (
              <div className="mt-0.5 truncate font-mono text-[11px] text-red-400">{e.error}</div>
            )}
          </div>
        ))}
        {entries.length === 0 && <div className="p-4 text-xs text-zinc-600">No history.</div>}
      </div>
    </div>
  );
}
