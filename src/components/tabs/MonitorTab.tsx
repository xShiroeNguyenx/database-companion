import { useCallback, useEffect, useMemo, useState } from "react";
import { ipc } from "../../lib/ipc";
import { useConnections } from "../../stores/connections";
import { confirmAction } from "../../stores/settings";
import type { Tab } from "../../stores/tabs";
import type { QueryResult } from "../../types/db";
import { displayValue, errorMessage } from "../../types/db";
import { StaticResultGrid } from "../grid/StaticResultGrid";
import { btn, ErrorBanner, Spinner } from "../ui";
import { SetVariableDialog } from "../tree/AdminDialogs";
import { VARIABLE_SCOPES } from "../../lib/connAdmin";

type View = "proc" | "info";

export function MonitorTab({ tab }: { tab: Tab }) {
  const profile = useConnections((s) => s.profiles.find((p) => p.id === tab.profileId));
  const [view, setView] = useState<View>("proc");
  const [proc, setProc] = useState<QueryResult | null>(null);
  const [serverInfo, setServerInfo] = useState<QueryResult | null>(null);
  const [auto, setAuto] = useState(false);
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [varName, setVarName] = useState("");
  const [editVar, setEditVar] = useState<{ name: string; current: string } | null>(null);

  const pid = profile?.id;

  const loadProc = useCallback(async () => {
    if (!pid) return;
    setLoading(true);
    setError(null);
    try {
      setProc(await ipc.processList(pid));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [pid]);

  const loadInfo = useCallback(async () => {
    if (!pid) return;
    setLoading(true);
    setError(null);
    try {
      setServerInfo(await ipc.serverInfo(pid));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [pid]);

  useEffect(() => {
    void loadProc();
  }, [loadProc]);

  useEffect(() => {
    if (view === "info" && !serverInfo) void loadInfo();
  }, [view, serverInfo, loadInfo]);

  // Auto-refresh the process list every 5s while enabled.
  useEffect(() => {
    if (!auto || view !== "proc") return;
    const t = setInterval(() => void loadProc(), 5000);
    return () => clearInterval(t);
  }, [auto, view, loadProc]);

  const kill = async (id: string) => {
    if (!pid || !(await confirmAction(`Kill session ${id}?`))) return;
    try {
      await ipc.killProcess(pid, id);
      await loadProc();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const idCol = useMemo(() => {
    const cols = proc?.columns ?? [];
    const i = cols.findIndex((c) => /^(id|pid)$/i.test(c.name));
    return i >= 0 ? i : 0;
  }, [proc]);

  const infoFiltered = useMemo(() => {
    if (!serverInfo) return null;
    const q = search.trim().toLowerCase();
    if (!q) return serverInfo.rows;
    return serverInfo.rows.filter((r) => r.some((v) => displayValue(v).toLowerCase().includes(q)));
  }, [serverInfo, search]);

  // Both MySQL (SHOW VARIABLES) and PostgreSQL (pg_settings) list name, value first.
  const variableNames = useMemo(
    () => (serverInfo?.rows ?? []).map((r) => (r[0] ? displayValue(r[0]) : "")).filter(Boolean),
    [serverInfo],
  );
  const canEditVars = !!profile && (VARIABLE_SCOPES[profile.engine]?.length ?? 0) > 0;
  const openEditVar = () => {
    const name = varName.trim();
    const row = serverInfo?.rows.find((r) => r[0] && displayValue(r[0]).toLowerCase() === name.toLowerCase());
    if (!row) {
      setError(`No variable named "${name}" in the list.`);
      return;
    }
    setError(null);
    setEditVar({ name: displayValue(row[0]), current: row[1] && row[1].t !== "Null" ? displayValue(row[1]) : "" });
  };

  if (!profile) {
    return <div className="p-4 text-sm text-zinc-500">Monitor tab missing connection.</div>;
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-zinc-800 bg-zinc-950/60 px-2 py-1">
        <button
          className={view === "proc" ? "rounded bg-zinc-800 px-2 py-0.5 text-xs text-zinc-100" : "px-2 py-0.5 text-xs text-zinc-400"}
          onClick={() => setView("proc")}
        >
          Processes
        </button>
        <button
          className={view === "info" ? "rounded bg-zinc-800 px-2 py-0.5 text-xs text-zinc-100" : "px-2 py-0.5 text-xs text-zinc-400"}
          onClick={() => setView("info")}
        >
          Server info
        </button>
        <div className="mx-1 h-4 w-px bg-zinc-800" />
        {view === "proc" ? (
          <>
            <button className={btn} onClick={() => void loadProc()}>
              ⟳ Refresh
            </button>
            <label className="flex items-center gap-1 text-[11px] text-zinc-400">
              <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
              Auto 5s
            </label>
          </>
        ) : (
          <>
            <button className={btn} onClick={() => void loadInfo()}>
              ⟳ Refresh
            </button>
            <input
              className="w-56 rounded border border-zinc-800 bg-zinc-950 px-2 py-0.5 text-xs text-zinc-200 outline-none focus:border-sky-600"
              placeholder="Filter variables…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {canEditVars && (
              <>
                <input
                  className="w-48 rounded border border-zinc-800 bg-zinc-950 px-2 py-0.5 font-mono text-xs text-zinc-200 outline-none focus:border-sky-600"
                  placeholder="variable to change…"
                  list="dc-monitor-vars"
                  value={varName}
                  onChange={(e) => setVarName(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && varName.trim() && openEditVar()}
                />
                <datalist id="dc-monitor-vars">
                  {variableNames.map((n) => (
                    <option key={n} value={n} />
                  ))}
                </datalist>
                <button className={btn} disabled={!varName.trim()} onClick={openEditVar}>
                  Edit…
                </button>
              </>
            )}
          </>
        )}
        <span className="ml-auto text-[11px] text-zinc-600">
          {profile.name} · {profile.engine}
        </span>
      </div>

      {error && <ErrorBanner message={error} />}

      <div className="min-h-0 flex-1">
        {view === "proc" ? (
          loading && !proc ? (
            <Spinner />
          ) : proc && proc.columns.length > 0 ? (
            <div className="h-full overflow-auto">
              <table className="w-full border-collapse text-xs">
                <thead className="sticky top-0 bg-zinc-950 text-zinc-400">
                  <tr>
                    <th className="border-b border-zinc-800 px-2 py-1 text-left font-medium">Kill</th>
                    {proc.columns.map((c) => (
                      <th key={c.name} className="border-b border-zinc-800 px-2 py-1 text-left font-medium">
                        {c.name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {proc.rows.map((row, ri) => {
                    const id = displayValue(row[idCol]);
                    return (
                      <tr key={ri} className="hover:bg-zinc-800/40">
                        <td className="border-b border-zinc-900 px-2 py-0.5">
                          <button
                            className="rounded bg-red-900/60 px-1.5 text-[10px] text-red-200 hover:bg-red-800"
                            onClick={() => void kill(id)}
                          >
                            ✕
                          </button>
                        </td>
                        {row.map((v, ci) => (
                          <td
                            key={ci}
                            className="max-w-[400px] truncate border-b border-zinc-900 px-2 py-0.5 font-mono text-zinc-300"
                            title={displayValue(v)}
                          >
                            {v.t === "Null" ? "" : displayValue(v)}
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {proc.rows.length === 0 && (
                <div className="p-4 text-xs text-zinc-600">No active sessions.</div>
              )}
            </div>
          ) : (
            <div className="p-4 text-xs text-zinc-600">No process list for this engine.</div>
          )
        ) : loading && !serverInfo ? (
          <Spinner />
        ) : serverInfo && serverInfo.columns.length > 0 && infoFiltered ? (
          <StaticResultGrid columns={serverInfo.columns} rows={infoFiltered} />
        ) : (
          <div className="p-4 text-xs text-zinc-600">No server info for this engine.</div>
        )}
      </div>
      {editVar && (
        <SetVariableDialog
          profileId={profile.id}
          engine={profile.engine}
          name={editVar.name}
          current={editVar.current}
          onClose={() => setEditVar(null)}
          onDone={() => void loadInfo()}
        />
      )}
    </div>
  );
}
