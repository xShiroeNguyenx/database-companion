import { useEffect, useState } from "react";
import { ipc, type AppInfo } from "../../lib/ipc";
import { confirmQuit } from "../../stores/transactions";
import { installUpdate, UpdaterNotConfigured } from "../../lib/updater";
import { isNewerVersion } from "../../lib/updateCheck";
import { useSettings } from "../../stores/settings";
import { useUpdates } from "../../stores/updates";
import { errorMessage } from "../../types/db";
import { btn, btnPrimary } from "../ui";

const mb = (n: number) => `${(n / (1024 * 1024)).toFixed(1)} MB`;

/** Check for, download and install a signed release build. */
export function UpdatesSection() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const { update, checkedAt, autoError, check: fetchUpdate } = useUpdates();
  const autoCheck = useSettings((s) => s.autoUpdateCheck);
  const updateSettings = useSettings((s) => s.update);
  const [state, setState] = useState<"idle" | "checking" | "current" | "found" | "installing">(
    update ? "found" : "idle",
  );
  const [progress, setProgress] = useState<{ done: number; total: number | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notConfigured, setNotConfigured] = useState(false);

  useEffect(() => {
    ipc
      .appInfo()
      .then((i) => {
        setInfo(i);
        // Announced by a check in an earlier run: fetch its notes and installer.
        const { found, update: ready } = useUpdates.getState();
        if (found && !ready && isNewerVersion(found, i.version)) void check();
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const check = async () => {
    setState("checking");
    setError(null);
    setNotConfigured(false);
    try {
      setState((await fetchUpdate()) ? "found" : "current");
    } catch (e) {
      setNotConfigured(e instanceof UpdaterNotConfigured);
      setError(errorMessage(e));
      setState("idle");
    }
  };

  const install = async () => {
    // Installing restarts the app.
    if (!update || !(await confirmQuit())) return;
    setState("installing");
    setError(null);
    try {
      await installUpdate(update, (done, total) => setProgress({ done, total }));
    } catch (e) {
      setError(errorMessage(e));
      setState("found");
    }
  };

  return (
    <div className="space-y-3">
      <div className="text-xs text-zinc-300">
        Installed version:{" "}
        <span className="font-mono text-zinc-100">{info ? `v${info.version}` : "…"}</span>
      </div>

      <div className="flex flex-wrap gap-2">
        <button className={btnPrimary} disabled={state === "checking" || state === "installing"} onClick={() => void check()}>
          {state === "checking" ? "Checking…" : "Check for updates"}
        </button>
        {state === "found" && update && (
          <button className={btn} disabled={state !== "found"} onClick={() => void install()}>
            Install v{update.version} &amp; restart
          </button>
        )}
      </div>

      {state === "current" && (
        <div className="rounded bg-zinc-800/60 px-2 py-1 text-[11px] text-zinc-300">
          You&apos;re on the latest version.
        </div>
      )}

      {state === "found" && update && (
        <div className="rounded border border-zinc-800 bg-zinc-950/40 p-2">
          <div className="text-xs text-zinc-200">
            v{update.version} available{update.date ? ` · ${update.date}` : ""}
          </div>
          {update.notes && (
            <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap text-[11px] text-zinc-400">
              {update.notes}
            </pre>
          )}
        </div>
      )}

      {state === "installing" && (
        <div className="text-[11px] text-zinc-400">
          {progress
            ? progress.total
              ? `Downloading ${mb(progress.done)} / ${mb(progress.total)}…`
              : `Downloading ${mb(progress.done)}…`
            : "Starting download…"}
          <div className="mt-1 h-1.5 w-full overflow-hidden rounded bg-zinc-800">
            <div
              className="h-full bg-sky-600 transition-[width]"
              style={{
                width:
                  progress?.total && progress.total > 0
                    ? `${Math.min(100, (progress.done / progress.total) * 100)}%`
                    : "35%",
              }}
            />
          </div>
        </div>
      )}

      {error && (
        <div
          className={`whitespace-pre-wrap rounded px-2 py-1 text-[11px] ${
            notConfigured ? "bg-amber-950/50 text-amber-300" : "bg-red-950/60 text-red-300"
          }`}
        >
          {error}
        </div>
      )}

      <label className="flex items-start gap-2 text-xs text-zinc-300">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={autoCheck}
          onChange={(e) => updateSettings({ autoUpdateCheck: e.target.checked })}
        />
        <span>
          Look for a new version once a day
          <span className="block text-[11px] text-zinc-500">
            Shows a notice in the status bar. Nothing is installed until you choose to.
            {checkedAt ? ` Last check: ${new Date(checkedAt).toLocaleString()}.` : ""}
          </span>
          {autoCheck && autoError && !error && (
            <span className="block text-[11px] text-amber-300">The last automatic check failed: {autoError}</span>
          )}
        </span>
      </label>

      <p className="text-[11px] leading-5 text-zinc-500">
        Updates are downloaded from the release endpoint in <code>tauri.conf.json</code> and only
        installed if their minisign signature matches this build&apos;s public key.
      </p>
    </div>
  );
}
