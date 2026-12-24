import { useEffect, useState } from "react";
import { ipc, type AppInfo } from "../../lib/ipc";
import { useConnections } from "../../stores/connections";
import { useSettings } from "../../stores/settings";
import { useSqlLog } from "../../stores/sqlLog";
import { SettingsDialog } from "../settings/SettingsDialog";

export function StatusBar() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const showSettings = useSettings((s) => s.dialogOpen);
  const setShowSettings = useSettings((s) => s.setDialogOpen);
  const states = useConnections((s) => s.states);
  const logOpen = useSqlLog((s) => s.open);
  const setLogOpen = useSqlLog((s) => s.setOpen);
  const logErrors = useSqlLog((s) => s.entries.reduce((n, e) => n + (e.ok ? 0 : 1), 0));

  useEffect(() => {
    ipc
      .appInfo()
      .then(setInfo)
      .catch((e) => setError(String((e as { message?: string })?.message ?? e)));
  }, []);

  const connected = Object.values(states).filter((s) => s.connected).length;

  return (
    <div className="flex h-6 shrink-0 items-center justify-between border-t border-zinc-800 bg-zinc-950 px-3 text-[11px] text-zinc-500">
      <span>{error ? `IPC error: ${error}` : `${connected} connection(s) active`}</span>
      <div className="flex items-center gap-3">
        <button
          className={`rounded px-1.5 ${logOpen ? "bg-zinc-800 text-zinc-200" : "text-zinc-500 hover:text-zinc-200"}`}
          title="Every statement the app sends to a server"
          onClick={() => setLogOpen(!logOpen)}
        >
          SQL log{logErrors > 0 ? ` · ${logErrors} error${logErrors > 1 ? "s" : ""}` : ""}
        </button>
        <span>{info ? `${info.name} v${info.version}` : "…"}</span>
        <button
          className="rounded px-1 text-zinc-500 hover:text-zinc-200"
          title="Settings"
          onClick={() => setShowSettings(true)}
        >
          ⚙
        </button>
      </div>
      {showSettings && <SettingsDialog onClose={() => setShowSettings(false)} />}
    </div>
  );
}
