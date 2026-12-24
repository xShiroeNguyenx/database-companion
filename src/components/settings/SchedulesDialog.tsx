import { useEffect, useState } from "react";
import { open as openDir } from "@tauri-apps/plugin-dialog";
import { ipc } from "../../lib/ipc";
import { useConnections } from "../../stores/connections";
import { useSchedules } from "../../stores/schedules";
import type { Namespace, NamespacePath } from "../../types/db";
import { errorMessage } from "../../types/db";
import { Field, Modal, btn, btnDanger, btnPrimary, inputCls } from "../ui";

const SQL_ENGINES = ["mysql", "mariadb", "postgres", "sqlite"];

const INTERVALS: { label: string; minutes: number }[] = [
  { label: "Every 15 min", minutes: 15 },
  { label: "Hourly", minutes: 60 },
  { label: "Every 6 hours", minutes: 360 },
  { label: "Daily", minutes: 1440 },
];

function nsPathOf(n: Namespace): NamespacePath {
  return n.kind === "schema" ? { schema: n.name } : { database: n.name };
}

function nsLabel(ns: NamespacePath): string {
  return ns.schema ?? ns.database ?? "(default)";
}

/** Manage recurring in-app backups (dumps). Runs only while the app is open. */
export function SchedulesDialog({ onClose }: { onClose: () => void }) {
  const profiles = useConnections((s) => s.profiles);
  const states = useConnections((s) => s.states);
  const { items, add, remove, toggle } = useSchedules();
  const sqlProfiles = profiles.filter((p) => SQL_ENGINES.includes(p.engine));

  const [name, setName] = useState("");
  const [profileId, setProfileId] = useState("");
  const [namespaces, setNamespaces] = useState<Namespace[]>([]);
  const [ns, setNs] = useState<NamespacePath | null>(null);
  const [dir, setDir] = useState("");
  const [minutes, setMinutes] = useState(1440);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!profileId || !states[profileId]?.connected) {
      setNamespaces([]);
      setNs(null);
      return;
    }
    ipc
      .listNamespaces(profileId)
      .then((list) => {
        setNamespaces(list);
        setNs(list[0] ? nsPathOf(list[0]) : null);
      })
      .catch((e) => setError(errorMessage(e)));
  }, [profileId, states]);

  const canAdd = name.trim() && profileId && ns && dir;

  const pickDir = async () => {
    const picked = await openDir({ directory: true });
    if (typeof picked === "string") setDir(picked);
  };

  const submit = () => {
    if (!canAdd || !ns) return;
    add({ name: name.trim(), profileId, namespace: ns, dir, intervalMinutes: minutes, enabled: true });
    setName("");
  };

  const profileName = (id: string) => profiles.find((p) => p.id === id)?.name ?? "(deleted)";

  return (
    <Modal title="Scheduled backups" onClose={onClose} wide>
      <p className="mb-3 text-[11px] text-zinc-500">
        Dumps run only while Database Companion is open, and only when the connection is active.
        Each run writes a timestamped <code>.sql</code> into the chosen folder.
      </p>

      {items.length > 0 && (
        <div className="mb-4 overflow-hidden rounded border border-zinc-800">
          <table className="w-full text-xs">
            <thead className="bg-zinc-950 text-zinc-500">
              <tr>
                <th className="px-2 py-1 text-left">Name</th>
                <th className="px-2 py-1 text-left">Connection</th>
                <th className="px-2 py-1 text-left">Every</th>
                <th className="px-2 py-1 text-left">Last run</th>
                <th className="px-2 py-1"></th>
              </tr>
            </thead>
            <tbody>
              {items.map((s) => (
                <tr key={s.id} className="border-t border-zinc-800/60">
                  <td className="px-2 py-1">{s.name}</td>
                  <td className="px-2 py-1 text-zinc-400">
                    {profileName(s.profileId)} · {nsLabel(s.namespace)}
                  </td>
                  <td className="px-2 py-1 text-zinc-400">{s.intervalMinutes} min</td>
                  <td className="px-2 py-1 text-zinc-500">
                    {s.lastRun ? `${new Date(s.lastRun).toLocaleString()} · ${s.lastStatus ?? ""}` : "never"}
                  </td>
                  <td className="px-2 py-1 text-right">
                    <button
                      className={`mr-1 rounded px-1.5 py-0.5 ${s.enabled ? "text-emerald-400" : "text-zinc-600"}`}
                      title={s.enabled ? "Enabled — click to pause" : "Paused — click to enable"}
                      onClick={() => toggle(s.id)}
                    >
                      {s.enabled ? "● on" : "○ off"}
                    </button>
                    <button className="rounded px-1.5 py-0.5 text-red-400 hover:text-red-300" onClick={() => remove(s.id)}>
                      ✕
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {error && <div className="mb-2 rounded bg-red-950/50 px-3 py-1.5 text-xs text-red-300">{error}</div>}

      <div className="rounded border border-zinc-800 p-3">
        <div className="mb-2 text-[11px] uppercase tracking-wide text-zinc-500">New backup</div>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Name">
            <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="nightly-prod" />
          </Field>
          <Field label="Connection">
            <select className={inputCls} value={profileId} onChange={(e) => setProfileId(e.target.value)}>
              <option value="">— select —</option>
              {sqlProfiles.map((p) => (
                <option key={p.id} value={p.id} disabled={!states[p.id]?.connected}>
                  {p.name} ({p.engine}){states[p.id]?.connected ? "" : " — not connected"}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Database / schema">
            <select className={inputCls} value={ns ? nsLabel(ns) : ""} disabled={!namespaces.length} onChange={(e) => {
              const n = namespaces.find((x) => x.name === e.target.value);
              if (n) setNs(nsPathOf(n));
            }}>
              {namespaces.map((n) => (
                <option key={n.name} value={n.name}>
                  {n.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Interval">
            <select className={inputCls} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
              {INTERVALS.map((i) => (
                <option key={i.minutes} value={i.minutes}>
                  {i.label}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <Field label="Destination folder">
          <div className="flex gap-2">
            <input className={inputCls} value={dir} onChange={(e) => setDir(e.target.value)} placeholder="Pick a folder…" readOnly />
            <button className={btn} onClick={() => void pickDir()}>Browse…</button>
          </div>
        </Field>
        <div className="mt-2 flex justify-end">
          <button className={btnPrimary} disabled={!canAdd} onClick={submit}>
            Add backup
          </button>
        </div>
      </div>

      <div className="mt-4 flex justify-end">
        <button className={btnDanger} onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}
