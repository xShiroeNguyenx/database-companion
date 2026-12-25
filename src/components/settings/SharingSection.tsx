import { useState } from "react";
import { open as openFile, save as saveFile } from "@tauri-apps/plugin-dialog";
import { ipc } from "../../lib/ipc";
import { exportWorkspace, importWorkspace } from "../../lib/workspace";
import { useConnections } from "../../stores/connections";
import { confirmAction } from "../../stores/settings";
import { errorMessage } from "../../types/db";
import { btn, btnPrimary } from "../ui";

/**
 * Team features: share connection configs (never their secrets) and move a
 * whole workspace — tabs, favorites, snippets, schedules, dashboards — between
 * machines.
 */
export function SharingSection() {
  const profiles = useConnections((s) => s.profiles);
  const refresh = useConnections((s) => s.refresh);
  const [picked, setPicked] = useState<string[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keepSettings, setKeepSettings] = useState(true);

  const guard = async (fn: () => Promise<void>) => {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const exportConnections = () =>
    guard(async () => {
      const path = await saveFile({
        defaultPath: "connections.dbcx.json",
        filters: [{ name: "Connection bundle", extensions: ["json"] }],
      });
      if (typeof path !== "string") return;
      const json = await ipc.profilesExport(picked);
      await ipc.saveTextFile(path, json);
      setStatus(`Exported ${picked.length || profiles.length} connection(s) to ${path}`);
    });

  const importConnections = (mode: "merge" | "copy") =>
    guard(async () => {
      const source = await openFile({ filters: [{ name: "Connection bundle", extensions: ["json"] }] });
      if (typeof source !== "string") return;
      const text = await ipc.readTextFile(source);
      const all = await ipc.profilesImport(text, mode);
      await refresh();
      setStatus(`Imported — ${all.length} connection(s) now saved. Passwords are not included; you'll be asked on first connect.`);
    });

  const exportWorkspaceFile = () =>
    guard(async () => {
      const path = await saveFile({
        defaultPath: "workspace.dbcw.json",
        filters: [{ name: "Workspace", extensions: ["json"] }],
      });
      if (typeof path !== "string") return;
      await ipc.saveTextFile(path, JSON.stringify(exportWorkspace(), null, 2));
      setStatus(`Workspace written to ${path} (AI keys excluded).`);
    });

  const importWorkspaceFile = () =>
    guard(async () => {
      const source = await openFile({ filters: [{ name: "Workspace", extensions: ["json"] }] });
      if (typeof source !== "string") return;
      if (
        !(await confirmAction(
          "Importing a workspace replaces your open tabs, favorites, snippets, schedules and dashboards, then reloads the window.\n\nContinue?",
        ))
      ) {
        return;
      }
      const text = await ipc.readTextFile(source);
      importWorkspace(text, keepSettings);
      location.reload();
    });

  const toggle = (id: string) =>
    setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));

  return (
    <div className="space-y-5">
      <section>
        <div className="mb-1 text-[11px] uppercase tracking-wide text-zinc-500">Connections</div>
        <p className="mb-2 text-[11px] leading-5 text-zinc-500">
          Shares host, port, user, database, SSH and TLS settings. Passwords and key passphrases
          stay in this machine&apos;s credential store and are never written to the file.
        </p>
        <div className="mb-2 max-h-36 overflow-auto rounded border border-zinc-800">
          {profiles.length === 0 ? (
            <div className="px-3 py-2 text-xs text-zinc-600">No connections yet.</div>
          ) : (
            profiles.map((p) => (
              <label
                key={p.id}
                className="flex cursor-pointer items-center gap-2 px-3 py-1 text-xs text-zinc-300 hover:bg-zinc-800/50"
              >
                <input type="checkbox" checked={picked.includes(p.id)} onChange={() => toggle(p.id)} />
                <span
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: p.color || "#64748b" }}
                />
                <span className="truncate">{p.name}</span>
                <span className="ml-auto text-[10px] text-zinc-600">{p.engine}</span>
              </label>
            ))
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <button className={btnPrimary} onClick={() => void exportConnections()}>
            Export {picked.length > 0 ? `${picked.length} selected` : "all"}…
          </button>
          <button className={btn} onClick={() => void importConnections("merge")}>
            Import (merge)…
          </button>
          <button className={btn} onClick={() => void importConnections("copy")}>
            Import as copies…
          </button>
        </div>
      </section>

      <section className="border-t border-zinc-800 pt-4">
        <div className="mb-1 text-[11px] uppercase tracking-wide text-zinc-500">Workspace</div>
        <p className="mb-2 text-[11px] leading-5 text-zinc-500">
          Open tabs, favorites, snippets, scheduled backups, dashboards and preferences in one
          file. AI API keys are excluded.
        </p>
        <label className="mb-2 flex cursor-pointer items-center gap-2 text-xs text-zinc-300">
          <input
            type="checkbox"
            checked={keepSettings}
            onChange={(e) => setKeepSettings(e.target.checked)}
          />
          Keep my local preferences on import (theme, batch size, AI provider)
        </label>
        <div className="flex flex-wrap gap-2">
          <button className={btnPrimary} onClick={() => void exportWorkspaceFile()}>
            Export workspace…
          </button>
          <button className={btn} onClick={() => void importWorkspaceFile()}>
            Import workspace…
          </button>
        </div>
      </section>

      {status && (
        <div className="whitespace-pre-wrap rounded bg-zinc-800/60 px-2 py-1 text-[11px] text-zinc-300">
          {status}
        </div>
      )}
      {error && (
        <div className="whitespace-pre-wrap rounded bg-red-950/60 px-2 py-1 text-[11px] text-red-300">
          {error}
        </div>
      )}
    </div>
  );
}
