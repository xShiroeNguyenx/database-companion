import { useState } from "react";
import { ipc } from "../../lib/ipc";
import { useConnections } from "../../stores/connections";
import { confirmAction } from "../../stores/settings";
import { useSettings } from "../../stores/settings";
import { adaptForTarget, creationOrder, sameStructure, scriptStatements, syncSession } from "../../lib/tableDef";
import type { DdlPlan, Namespace, NamespacePath } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, btnPrimary, ErrorBanner } from "../ui";

type Status = "missing" | "different" | "extra" | "same";

interface DiffRow {
  name: string;
  status: Status;
  /** DDL to make target match source; null when already identical. */
  plan: DdlPlan | null;
  /** Something the user should know about this table. */
  note?: string;
}

const selectCls =
  "rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-200 outline-none focus:border-sky-600";

function nsPathOf(n: Namespace): NamespacePath {
  return n.kind === "schema" ? { schema: n.name } : { database: n.name };
}

function nsLabel(ns: NamespacePath): string {
  return ns.schema ?? ns.database ?? "(default)";
}

const STATUS_META: Record<Status, { label: string; cls: string; actionable: boolean }> = {
  missing: { label: "＋ create", cls: "text-emerald-400", actionable: true },
  different: { label: "≠ alter", cls: "text-amber-400", actionable: true },
  extra: { label: "－ drop", cls: "text-red-400", actionable: true },
  same: { label: "= same", cls: "text-zinc-600", actionable: false },
};

/** Compare two same-engine schemas and apply structure DDL to the target. */
export function SyncTab() {
  const profiles = useConnections((s) => s.profiles);
  const states = useConnections((s) => s.states);
  const theme = useSettings((s) => s.theme);
  const connectedProfiles = profiles.filter((p) => states[p.id]?.connected);

  const [srcId, setSrcId] = useState("");
  const [dstId, setDstId] = useState("");
  const [srcNamespaces, setSrcNamespaces] = useState<Namespace[]>([]);
  const [dstNamespaces, setDstNamespaces] = useState<Namespace[]>([]);
  const [srcNs, setSrcNs] = useState<NamespacePath | null>(null);
  const [dstNs, setDstNs] = useState<NamespacePath | null>(null);
  const [rows, setRows] = useState<DiffRow[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [script, setScript] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [applied, setApplied] = useState<string | null>(null);

  const srcProfile = profiles.find((p) => p.id === srcId);
  const dstProfile = profiles.find((p) => p.id === dstId);
  const engineMismatch = !!srcProfile && !!dstProfile && srcProfile.engine !== dstProfile.engine;

  const pickProfile = async (
    id: string,
    setId: (v: string) => void,
    setNs: (v: NamespacePath | null) => void,
    setNamespaces: (v: Namespace[]) => void,
  ) => {
    setId(id);
    setNs(null);
    setNamespaces([]);
    setRows(null);
    setScript("");
    setApplied(null);
    if (!id) return;
    try {
      const list = await ipc.listNamespaces(id);
      setNamespaces(list);
      if (list[0]) setNs(nsPathOf(list[0]));
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const compare = async () => {
    if (!srcId || !dstId || !srcNs || !dstNs || !dstProfile) return;
    setBusy(true);
    setError(null);
    setRows(null);
    setScript("");
    setApplied(null);
    try {
      const [srcDefs, dstDefs] = await Promise.all([
        ipc.snapshotTableDefs(srcId, srcNs),
        ipc.snapshotTableDefs(dstId, dstNs),
      ]);
      const dstMap = new Map(dstDefs.map((d) => [d.name, d]));
      const srcNames = new Set(srcDefs.map((d) => d.name));
      const diff: DiffRow[] = [];
      // New tables first and in foreign-key order, so the script runs top to bottom.
      const order = creationOrder(srcDefs);
      for (const src of [...order.filter((s) => !dstMap.has(s.name)), ...order.filter((s) => dstMap.has(s.name))]) {
        const name = src.name;
        const d = dstMap.get(name) ?? null;
        const s = adaptForTarget(src, d);
        if (!d) {
          const lost = src.warnings.length ? `not copied: ${src.warnings.join("; ")}` : undefined;
          diff.push({ name, status: "missing", plan: { kind: "Create", namespace: dstNs, table: s }, note: lost });
        } else if (!sameStructure(dstProfile.engine, s, d)) {
          diff.push({ name, status: "different", plan: { kind: "Alter", namespace: dstNs, from: d, to: s } });
        } else {
          diff.push({ name, status: "same", plan: null });
        }
      }
      for (const d of dstDefs) {
        if (!srcNames.has(d.name)) {
          diff.push({ name: d.name, status: "extra", plan: { kind: "Drop", namespace: dstNs, name: d.name } });
        }
      }
      setRows(diff);
      // Default-select create + alter; NEVER drops (safety).
      setSelected(
        new Set(diff.filter((r) => r.status === "missing" || r.status === "different").map((r) => r.name)),
      );
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const generateScript = async () => {
    if (!rows || !dstId) return;
    setBusy(true);
    setError(null);
    try {
      const chosen = rows.filter((r) => r.plan && selected.has(r.name));
      const out: string[] = [];
      const failed: string[] = [];
      const session = dstProfile && syncSession(dstProfile.engine, chosen.map((r) => r.plan!));
      if (session) out.push(session, "");
      for (const r of chosen) {
        out.push(`-- ${r.status.toUpperCase()}: ${r.name}`);
        if (r.note) out.push(`-- ${r.note.replace(/\s+/g, " ")}`);
        // One table the engine cannot alter must not hide the script of the others.
        let stmts: string[];
        try {
          stmts = await ipc.generateDdl(dstId, r.plan!);
        } catch (e) {
          failed.push(`${r.name}: ${errorMessage(e)}`);
          out.push(`-- SKIPPED: ${errorMessage(e).replace(/\s+/g, " ")}`, "");
          continue;
        }
        for (const s of stmts) out.push(s.trim().endsWith(";") ? s.trim() : `${s.trim()};`);
        out.push("");
      }
      setScript(out.join("\n") || "-- Nothing selected.");
      if (failed.length) setError(`Left out of the script:\n${failed.join("\n")}`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    if (!dstProfile || !script.trim()) return;
    if (!(await confirmAction(`Apply this script to "${dstProfile?.name}"? It modifies the target schema.`))) return;
    if (!(await confirmAction(`Confirm again — structure changes on "${dstProfile?.name}" can be destructive and are not automatically reversible.`))) return;
    setBusy(true);
    setError(null);
    setApplied(null);
    try {
      const statements = scriptStatements(script, dstProfile.engine);
      if (statements.length === 0) {
        setError("The script has no statements to run.");
        return;
      }
      await ipc.applyDdl(dstId, statements);
      setApplied(`Applied ${statements.length} statement(s) to "${dstProfile?.name}". Re-compare to verify.`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const toggleSel = (name: string) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  const actionable = rows?.filter((r) => STATUS_META[r.status].actionable) ?? [];

  return (
    <div className="flex h-full flex-col text-zinc-200">
      <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800 bg-zinc-950/60 px-3 py-2">
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] uppercase tracking-wide text-zinc-500">Source</span>
          <select
            className={selectCls}
            value={srcId}
            onChange={(e) => void pickProfile(e.target.value, setSrcId, setSrcNs, setSrcNamespaces)}
          >
            <option value="">— connection —</option>
            {connectedProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.engine})
              </option>
            ))}
          </select>
          <select
            className={selectCls}
            value={srcNs ? nsLabel(srcNs) : ""}
            disabled={!srcNamespaces.length}
            onChange={(e) => {
              const n = srcNamespaces.find((x) => x.name === e.target.value);
              if (n) setSrcNs(nsPathOf(n));
            }}
          >
            {srcNamespaces.map((n) => (
              <option key={n.name} value={n.name}>
                {n.name}
              </option>
            ))}
          </select>
        </div>

        <span className="text-zinc-600">→</span>

        <div className="flex items-center gap-1.5">
          <span className="text-[11px] uppercase tracking-wide text-zinc-500">Target</span>
          <select
            className={selectCls}
            value={dstId}
            onChange={(e) => void pickProfile(e.target.value, setDstId, setDstNs, setDstNamespaces)}
          >
            <option value="">— connection —</option>
            {connectedProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.engine})
              </option>
            ))}
          </select>
          <select
            className={selectCls}
            value={dstNs ? nsLabel(dstNs) : ""}
            disabled={!dstNamespaces.length}
            onChange={(e) => {
              const n = dstNamespaces.find((x) => x.name === e.target.value);
              if (n) setDstNs(nsPathOf(n));
            }}
          >
            {dstNamespaces.map((n) => (
              <option key={n.name} value={n.name}>
                {n.name}
              </option>
            ))}
          </select>
        </div>

        <button
          className={btnPrimary}
          disabled={busy || !srcNs || !dstNs || engineMismatch}
          onClick={() => void compare()}
        >
          {busy ? "Working…" : "Compare"}
        </button>
        {engineMismatch && (
          <span className="text-[11px] text-red-400">Source and target must be the same engine.</span>
        )}
      </div>

      {error && <ErrorBanner message={error} />}
      {applied && (
        <div className="m-2 rounded border border-emerald-800 bg-emerald-950/40 px-3 py-2 text-xs text-emerald-300">
          {applied}
        </div>
      )}

      {rows && (
        <div className="grid min-h-0 flex-1 grid-cols-2 gap-0">
          {/* Object list */}
          <div className="flex min-h-0 flex-col border-r border-zinc-800">
            <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-1.5 text-[11px] text-zinc-500">
              <span>
                {actionable.length} difference(s) · {rows.filter((r) => r.status === "same").length} identical
              </span>
              <button className={btn} disabled={busy || !selected.size} onClick={() => void generateScript()}>
                Generate script →
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto py-1 text-xs">
              {[...rows].sort((a, b) => a.name.localeCompare(b.name)).map((r) => {
                const meta = STATUS_META[r.status];
                return (
                  <label
                    key={`${r.status}:${r.name}`}
                    className={`flex items-center gap-2 px-3 py-1 ${meta.actionable ? "cursor-pointer hover:bg-zinc-800/60" : ""}`}
                  >
                    <input
                      type="checkbox"
                      disabled={!meta.actionable}
                      checked={selected.has(r.name) && meta.actionable}
                      onChange={() => toggleSel(r.name)}
                    />
                    <span className={`w-16 shrink-0 ${meta.cls}`}>{meta.label}</span>
                    <span className="truncate">{r.name}</span>
                    {r.note && (
                      <span className="shrink-0 text-amber-400" title={r.note}>
                        ⚠
                      </span>
                    )}
                  </label>
                );
              })}
              {rows.length === 0 && <div className="px-3 py-4 text-zinc-600">No tables found.</div>}
            </div>
          </div>

          {/* Script panel */}
          <div className="flex min-h-0 flex-col">
            <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-1.5 text-[11px] text-zinc-500">
              <span>Script (editable) — runs on target</span>
              <button className={btn} disabled={busy || !script.trim()} onClick={() => void apply()}>
                ⚠ Apply to target
              </button>
            </div>
            <textarea
              className={`min-h-0 flex-1 resize-none p-3 font-mono text-xs outline-none ${
                theme === "light" ? "bg-white text-zinc-800" : "bg-zinc-950 text-zinc-200"
              }`}
              spellCheck={false}
              placeholder="Select objects on the left, then “Generate script”. Edit here before applying."
              value={script}
              onChange={(e) => setScript(e.target.value)}
            />
          </div>
        </div>
      )}

      {!rows && !error && (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-zinc-500">
          Pick a source and target connection (same engine), choose a database/schema on each side, then
          <br />
          Compare to see missing, extra, and differing tables. Drops are never selected automatically.
        </div>
      )}
    </div>
  );
}
