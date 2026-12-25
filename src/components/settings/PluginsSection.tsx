import { useEffect, useState } from "react";
import { open as openFile } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { ipc } from "../../lib/ipc";
import { usePlugins } from "../../stores/plugins";
import { confirmAction } from "../../stores/settings";
import { errorMessage } from "../../types/db";
import { btn, btnPrimary } from "../ui";

/** A manifest that exercises every contribution point, doubling as docs. */
const EXAMPLE = {
  id: "example",
  name: "Example toolkit",
  version: "1.0.0",
  description: "Sample plugin — edit or delete it.",
  author: "you",
  engines: [] as string[],
  snippets: [{ name: "Rows per table", sql: "SELECT COUNT(*) AS rows FROM {{fqtn}};" }],
  commands: [
    {
      id: "top100",
      label: "Top 100 rows",
      scope: "table",
      sql: "SELECT * FROM {{fqtn}} LIMIT 100;",
      engines: [] as string[],
    },
    {
      id: "table-sizes",
      label: "Table sizes",
      scope: "namespace",
      sql: "SELECT table_name, table_rows FROM information_schema.tables WHERE table_schema = '{{db}}';",
      engines: ["mysql", "mariadb"],
    },
  ],
  formatters: [
    { column: "_at$|^created|^updated", kind: "epoch_ms" },
    { column: "size|bytes", kind: "bytes" },
  ],
};

/** Install / enable / remove declarative plugins. */
export function PluginsSection() {
  const { items, disabled, reload, install, remove, setEnabled } = usePlugins();
  const [dir, setDir] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void reload();
    ipc.pluginsDir().then(setDir).catch(() => {});
  }, [reload]);

  const guard = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const pickAndInstall = () =>
    guard(async () => {
      const picked = await openFile({ filters: [{ name: "Plugin manifest", extensions: ["json"] }] });
      if (typeof picked === "string") await install(picked);
    });

  const addExample = () =>
    guard(async () => {
      const target = dir || (await ipc.pluginsDir());
      await ipc.saveTextFile(`${target}/example.json`, JSON.stringify(EXAMPLE, null, 2));
      await reload();
    });

  return (
    <div>
      <p className="mb-3 text-[11px] leading-5 text-zinc-500">
        Plugins are JSON manifests in the plugins folder. They can contribute SQL snippets,
        context-menu commands (with <code className="text-zinc-400">{"{{table}}"}</code>,{" "}
        <code className="text-zinc-400">{"{{fqtn}}"}</code>, <code className="text-zinc-400">{"{{db}}"}</code>{" "}
        placeholders) and column formatters. They contain no executable code, so installing one
        can never run anything on your machine.
      </p>

      <div className="mb-3 flex flex-wrap gap-2">
        <button className={btnPrimary} disabled={busy} onClick={() => void pickAndInstall()}>
          Install from file…
        </button>
        <button className={btn} disabled={busy} onClick={() => void guard(reload)}>
          Reload
        </button>
        <button
          className={btn}
          disabled={!dir}
          onClick={() => void revealItemInDir(dir).catch((e) => setError(errorMessage(e)))}
        >
          Open folder
        </button>
        <button className={btn} disabled={busy} onClick={() => void addExample()}>
          Add example plugin
        </button>
      </div>

      {dir && <div className="mb-2 truncate font-mono text-[10px] text-zinc-600">{dir}</div>}
      {error && (
        <div className="mb-2 whitespace-pre-wrap rounded bg-red-950/60 px-2 py-1 text-[11px] text-red-300">
          {error}
        </div>
      )}

      {items.length === 0 ? (
        <div className="rounded border border-dashed border-zinc-800 px-3 py-4 text-center text-xs text-zinc-600">
          No plugins installed.
        </div>
      ) : (
        <div className="space-y-2">
          {items.map((p) => {
            const on = !disabled.includes(p.id);
            return (
              <div key={p.id} className="rounded border border-zinc-800 bg-zinc-950/40 px-3 py-2">
                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={on}
                    onChange={(e) => setEnabled(p.id, e.target.checked)}
                    title={on ? "Enabled" : "Disabled"}
                  />
                  <span className="text-xs font-medium text-zinc-200">{p.name}</span>
                  {p.version && <span className="text-[10px] text-zinc-600">v{p.version}</span>}
                  {p.engines.length > 0 && (
                    <span className="text-[10px] text-zinc-600">{p.engines.join(", ")}</span>
                  )}
                  <button
                    className="ml-auto px-1 text-xs text-zinc-600 hover:text-red-400"
                    title="Remove plugin"
                    onClick={async () => {
                      if (await confirmAction(`Delete plugin "${p.name}" from disk?`)) {
                        void guard(() => remove(p.id));
                      }
                    }}
                  >
                    ✕
                  </button>
                </div>
                {p.description && (
                  <div
                    className={`mt-1 text-[11px] ${
                      p.description.startsWith("⚠") ? "text-amber-400" : "text-zinc-500"
                    }`}
                  >
                    {p.description}
                  </div>
                )}
                <div className="mt-1 flex flex-wrap gap-3 text-[10px] text-zinc-600">
                  <span>{p.snippets.length} snippet(s)</span>
                  <span>{p.commands.length} command(s)</span>
                  <span>{p.formatters.length} formatter(s)</span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
