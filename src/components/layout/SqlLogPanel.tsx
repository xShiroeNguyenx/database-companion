import { useEffect, useMemo, useRef, useState } from "react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { ipc } from "../../lib/ipc";
import { clockTime, filterLog, logToScript } from "../../lib/sqlLog";
import { useConnections } from "../../stores/connections";
import { useSettings } from "../../stores/settings";
import { useSqlLog } from "../../stores/sqlLog";
import { useTabs } from "../../stores/tabs";
import { errorMessage } from "../../types/db";

const toolBtn = "rounded px-2 py-0.5 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100";

/** Every statement the app sent, newest last (HeidiSQL-style query log). */
export function SqlLogPanel() {
  const entries = useSqlLog((s) => s.entries);
  const clear = useSqlLog((s) => s.clear);
  const setOpen = useSqlLog((s) => s.setOpen);
  const profiles = useConnections((s) => s.profiles);
  const openTab = useTabs((s) => s.open);
  const logToFile = useSettings((s) => s.logToFile);
  const fileError = useSqlLog((s) => s.fileError);
  const [filter, setFilter] = useState("");
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  const shown = useMemo(() => filterLog(entries, filter, errorsOnly), [entries, filter, errorsOnly]);
  const nameOf = (id: string | null) => profiles.find((p) => p.id === id)?.name ?? "—";

  // Follow new entries unless the user scrolled up to read older ones.
  useEffect(() => {
    const el = listRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [shown.length]);

  const exportScript = async () => {
    try {
      const path = await saveDialog({
        defaultPath: "sql-log.sql",
        filters: [{ name: "SQL", extensions: ["sql"] }],
      });
      if (!path) return;
      await ipc.saveTextFile(path, logToScript(shown, nameOf));
      setNotice(`Saved ${shown.length} entr${shown.length === 1 ? "y" : "ies"} to ${path}`);
    } catch (e) {
      setNotice(`Save failed: ${errorMessage(e)}`);
    }
  };

  const copyAll = () => {
    navigator.clipboard
      .writeText(logToScript(shown, nameOf))
      .then(() => setNotice(`Copied ${shown.length} entries`))
      .catch(() => setNotice("Could not write to the clipboard."));
  };

  return (
    <div className="flex h-full flex-col border-t border-zinc-800 bg-zinc-950">
      <div className="flex shrink-0 items-center gap-2 border-b border-zinc-800 px-2 py-1">
        <span className="text-[11px] font-semibold text-zinc-300">SQL log</span>
        <span className="text-[11px] text-zinc-600">
          {shown.length}
          {shown.length !== entries.length ? ` / ${entries.length}` : ""}
        </span>
        <input
          className="w-56 rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-200 outline-none focus:border-sky-600"
          placeholder="Filter statements or errors…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <label className="flex items-center gap-1 text-[11px] text-zinc-400">
          <input type="checkbox" checked={errorsOnly} onChange={(e) => setErrorsOnly(e.target.checked)} />
          errors only
        </label>
        {logToFile && (
          <span
            className={`truncate text-[11px] ${fileError ? "text-red-400" : "text-zinc-600"}`}
            title={fileError ?? "Settings → General"}
          >
            {fileError ? `Log file not written: ${fileError}` : "also written to file"}
          </span>
        )}
        {notice && <span className="truncate text-[11px] text-emerald-400">{notice}</span>}
        <span className="flex-1" />
        <button className={toolBtn} onClick={copyAll} disabled={shown.length === 0}>
          Copy
        </button>
        <button className={toolBtn} onClick={() => void exportScript()} disabled={shown.length === 0}>
          Save .sql…
        </button>
        <button className={toolBtn} onClick={clear}>
          Clear
        </button>
        <button className={toolBtn} onClick={() => setOpen(false)} title="Close the log">
          ✕
        </button>
      </div>
      <div
        ref={listRef}
        className="min-h-0 flex-1 overflow-auto font-mono text-[11px]"
        onScroll={(e) => {
          const el = e.currentTarget;
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {shown.length === 0 && (
          <div className="p-3 font-sans text-zinc-600">
            {entries.length === 0
              ? "Statements the app sends to a server appear here."
              : "No entries match the filter."}
          </div>
        )}
        {shown.map((e) => {
          const open = expanded === e.id;
          const firstLine = e.sql.trim().split("\n")[0];
          const multi = e.sql.trim().includes("\n");
          return (
            <div
              key={e.id}
              className={`group flex gap-2 border-b border-zinc-900 px-2 py-0.5 hover:bg-zinc-900 ${
                e.ok ? "" : "bg-red-950/30"
              }`}
            >
              <span className="shrink-0 text-zinc-600">{clockTime(e.at)}</span>
              <span className="w-24 shrink-0 truncate text-zinc-500" title={nameOf(e.profileId)}>
                {nameOf(e.profileId)}
              </span>
              <span className="w-14 shrink-0 text-right text-zinc-500">{e.durationMs} ms</span>
              <span className={`w-16 shrink-0 text-right ${e.ok ? "text-zinc-500" : "text-red-400"}`}>
                {e.ok ? (e.rows !== undefined ? `${e.rows} row${e.rows === 1 ? "" : "s"}` : "ok") : "error"}
              </span>
              <button
                className="min-w-0 flex-1 text-left"
                onClick={() => setExpanded(open ? null : e.id)}
                title={open ? "Collapse" : "Show the whole statement"}
              >
                {open ? (
                  <pre className="whitespace-pre-wrap break-all text-zinc-200">{e.sql}</pre>
                ) : (
                  <span className="block truncate text-zinc-300">
                    {firstLine}
                    {multi && <span className="text-zinc-600"> …</span>}
                  </span>
                )}
                {!e.ok && e.error && (
                  <span className={`block text-red-300 ${open ? "whitespace-pre-wrap" : "truncate"}`}>
                    {e.error}
                  </span>
                )}
              </button>
              {e.profileId && !e.sql.trimStart().startsWith("--") && (
                <button
                  className="invisible shrink-0 self-start text-sky-400 hover:text-sky-200 group-hover:visible"
                  title="Open in a new query tab"
                  onClick={() =>
                    openTab({
                      kind: "query",
                      title: `Query · ${nameOf(e.profileId)}`,
                      profileId: e.profileId,
                      payload: { sql: e.sql },
                    })
                  }
                >
                  ↗
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
