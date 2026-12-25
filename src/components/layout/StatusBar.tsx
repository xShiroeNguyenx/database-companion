import { useEffect, useState } from "react";
import { ipc, type AppInfo } from "../../lib/ipc";
import { useConnections } from "../../stores/connections";
import { useSettings } from "../../stores/settings";
import { useSqlLog } from "../../stores/sqlLog";
import { useAutoUpdateCheck, useUpdates } from "../../stores/updates";
import { useTabs } from "../../stores/tabs";
import { EnvBadge } from "../EnvBadge";
import { isNewerVersion } from "../../lib/updateCheck";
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

  const autoCheck = useSettings((s) => s.autoUpdateCheck);
  const found = useUpdates((s) => s.found);
  useAutoUpdateCheck();

  useEffect(() => {
    ipc
      .appInfo()
      .then(setInfo)
      .catch((e) => setError(String((e as { message?: string })?.message ?? e)));
  }, []);

  const activeProfile = useTabs((s) => s.tabs.find((t) => t.id === s.activeId)?.profileId);
  const profile = useConnections((s) => s.profiles.find((p) => p.id === activeProfile));

  const connected = Object.values(states).filter((s) => s.connected).length;

  // `found` outlives a restart, so compare: it may be the version running now.
  const newVersion = autoCheck && info && found && isNewerVersion(found, info.version) ? found : null;

  return (
    <div className="flex h-6 shrink-0 items-center justify-between border-t border-zinc-800 bg-zinc-950 px-3 text-[11px] text-zinc-500">
      <span className="flex min-w-0 items-center gap-2">
        {error ? `IPC error: ${error}` : `${connected} connection(s) active`}
        {profile && (
          <>
            <span className="truncate text-zinc-400">{profile.name}</span>
            <EnvBadge profile={profile} />
          </>
        )}
      </span>
      <div className="flex items-center gap-3">
        <button
          className={`rounded px-1.5 ${logOpen ? "bg-zinc-800 text-zinc-200" : "text-zinc-500 hover:text-zinc-200"}`}
          title="Every statement the app sends to a server"
          onClick={() => setLogOpen(!logOpen)}
        >
          SQL log{logErrors > 0 ? ` · ${logErrors} error${logErrors > 1 ? "s" : ""}` : ""}
        </button>
        {newVersion && (
          <button
            className="rounded bg-sky-700 px-1.5 text-white hover:bg-sky-600"
            title="See what is new and install it"
            onClick={() => setShowSettings(true, "updates")}
          >
            ⬆ v{newVersion} available
          </button>
        )}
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
