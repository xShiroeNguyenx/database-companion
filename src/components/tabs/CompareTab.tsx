import { useCallback, useEffect, useState } from "react";
import { ipc } from "../../lib/ipc";
import { quoteIdent } from "../../lib/sqlLiteral";
import { scriptStatements } from "../../lib/tableDef";
import { useConnections } from "../../stores/connections";
import { confirmAction } from "../../stores/settings";
import { useSettings } from "../../stores/settings";
import type { CompareResult, Entity, Namespace, NamespacePath } from "../../types/db";
import { errorMessage } from "../../types/db";
import type { Tab } from "../../stores/tabs";
import { btn, btnPrimary, ErrorBanner } from "../ui";

const selectCls =
  "rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-200 outline-none focus:border-sky-600";

function nsPathOf(n: Namespace): NamespacePath {
  return n.kind === "schema" ? { schema: n.name } : { database: n.name };
}

/** One side (source or target) of the comparison: connection → namespace → table. */
interface Side {
  profileId: string;
  ns: NamespacePath | null;
  namespaces: Namespace[];
  tables: Entity[];
  table: string;
}

const emptySide: Side = { profileId: "", ns: null, namespaces: [], tables: [], table: "" };

/** Row-level data compare: diff two tables by PK and sync the target to match. */
export function CompareTab({ tab }: { tab: Tab }) {
  const profiles = useConnections((s) => s.profiles);
  const states = useConnections((s) => s.states);
  const theme = useSettings((s) => s.theme);
  const connected = profiles.filter((p) => states[p.id]?.connected && p.engine !== "redis" && p.engine !== "mongodb");

  const [src, setSrc] = useState<Side>({
    ...emptySide,
    profileId: tab.profileId ?? "",
    ns: tab.payload.entity?.namespace ?? null,
    table: tab.payload.entity?.name ?? "",
  });
  const [dst, setDst] = useState<Side>(emptySide);
  const [result, setResult] = useState<CompareResult | null>(null);
  const [script, setScript] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [applied, setApplied] = useState<string | null>(null);

  const loadNamespaces = useCallback(async (profileId: string, setSide: (fn: (s: Side) => Side) => void, keepNs?: NamespacePath | null) => {
    if (!profileId) return;
    try {
      const namespaces = await ipc.listNamespaces(profileId);
      setSide((s) => ({ ...s, namespaces, ns: keepNs ?? (namespaces[0] ? nsPathOf(namespaces[0]) : null) }));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  const loadTables = useCallback(async (profileId: string, ns: NamespacePath | null, setSide: (fn: (s: Side) => Side) => void) => {
    if (!profileId || !ns) return;
    try {
      const ents = await ipc.listEntities(profileId, ns);
      setSide((s) => ({ ...s, tables: ents.filter((e) => e.kind === "table" || e.kind === "view") }));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  // Initial load for a preset source.
  useEffect(() => {
    if (src.profileId) void loadNamespaces(src.profileId, setSrc, src.ns);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (src.profileId && src.ns) void loadTables(src.profileId, src.ns, setSrc);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src.profileId, src.ns?.database, src.ns?.schema]);
  useEffect(() => {
    if (dst.profileId && dst.ns) void loadTables(dst.profileId, dst.ns, setDst);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dst.profileId, dst.ns?.database, dst.ns?.schema]);

  const compare = async () => {
    if (!src.profileId || !src.ns || !src.table || !dst.profileId || !dst.ns || !dst.table) return;
    setBusy(true);
    setError(null);
    setResult(null);
    setScript("");
    setApplied(null);
    try {
      const r = await ipc.compareTables({
        src_profile: src.profileId,
        src_entity: { namespace: src.ns, name: src.table },
        dst_profile: dst.profileId,
        dst_entity: { namespace: dst.ns, name: dst.table },
      });
      setResult(r);
      setScript(
        r.statements.length
          ? r.statements.map((s) => (s.trim().endsWith(";") ? s.trim() : `${s.trim()};`)).join("\n")
          : "-- Tables already identical.",
      );
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    if (!dst.profileId || !script.trim()) return;
    if (!(await confirmAction(`Apply the sync to "${profiles.find((p) => p.id === dst.profileId)?.name}" · ${dst.table}?`))) return;
    if (!(await confirmAction(`Confirm again — this INSERTs/UPDATEs/DELETEs rows on the target.`))) return;
    setBusy(true);
    setError(null);
    try {
      const engine = profiles.find((p) => p.id === dst.profileId)?.engine;
      if (engine === "mysql" || engine === "mariadb") {
        // The script may set the time zone. applyDdl then uses a connection of
        // its own, so later queries keep the server's.
        const statements = scriptStatements(script, engine);
        if (!statements.length) return;
        const use = dst.ns?.database ? [`USE ${quoteIdent(engine, dst.ns.database)}`] : [];
        await ipc.applyDdl(dst.profileId, [...use, ...statements]);
      } else {
        const text = script.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n").trim();
        if (!text) return;
        await ipc.executeQuery(dst.profileId, { kind: "Sql", text }, { namespace: dst.ns });
      }
      setApplied("Sync applied. Re-compare to verify.");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const sidePicker = (side: Side, setSide: (fn: (s: Side) => Side) => void, label: string) => (
    <div className="flex items-center gap-1.5">
      <span className="text-[11px] uppercase tracking-wide text-zinc-500">{label}</span>
      <select
        className={selectCls}
        value={side.profileId}
        onChange={(e) => {
          const profileId = e.target.value;
          setSide(() => ({ ...emptySide, profileId }));
          void loadNamespaces(profileId, setSide);
        }}
      >
        <option value="">— connection —</option>
        {connected.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name} ({p.engine})
          </option>
        ))}
      </select>
      <select
        className={selectCls}
        disabled={!side.namespaces.length}
        value={side.ns?.schema ?? side.ns?.database ?? ""}
        onChange={(e) => {
          const n = side.namespaces.find((x) => x.name === e.target.value);
          if (n) setSide((s) => ({ ...s, ns: nsPathOf(n), table: "" }));
        }}
      >
        {side.namespaces.map((n) => (
          <option key={n.name} value={n.name}>
            {n.name}
          </option>
        ))}
      </select>
      <select
        className={selectCls}
        disabled={!side.tables.length}
        value={side.table}
        onChange={(e) => setSide((s) => ({ ...s, table: e.target.value }))}
      >
        <option value="">— table —</option>
        {side.tables.map((t) => (
          <option key={t.name} value={t.name}>
            {t.name}
          </option>
        ))}
      </select>
    </div>
  );

  return (
    <div className="flex h-full flex-col text-zinc-200">
      <div className="flex flex-wrap items-center gap-3 border-b border-zinc-800 bg-zinc-950/60 px-3 py-2">
        {sidePicker(src, setSrc, "Source")}
        <span className="text-zinc-600">→</span>
        {sidePicker(dst, setDst, "Target")}
        <button
          className={btnPrimary}
          disabled={busy || !src.table || !dst.table}
          onClick={() => void compare()}
        >
          {busy ? "Working…" : "Compare data"}
        </button>
      </div>

      {error && <ErrorBanner message={error} />}
      {applied && (
        <div className="m-2 rounded border border-emerald-800 bg-emerald-950/40 px-3 py-2 text-xs text-emerald-300">
          {applied}
        </div>
      )}

      {result && (
        <div className="flex items-center gap-4 border-b border-zinc-800 px-3 py-1.5 text-xs">
          <span className="text-emerald-400">＋ {result.added} to insert</span>
          <span className="text-amber-400">≠ {result.changed} to update</span>
          <span className="text-red-400">－ {result.removed} to delete</span>
          <span className="text-zinc-500">= {result.identical} identical</span>
          {result.truncated && (
            <span className="text-amber-400">⚠ partial (row cap 50k hit)</span>
          )}
          <button
            className={`${btn} ml-auto`}
            disabled={busy || !script.trim() || !result.statements.length}
            onClick={() => void apply()}
          >
            ⚠ Apply sync to target
          </button>
        </div>
      )}

      {result ? (
        <textarea
          className={`min-h-0 flex-1 resize-none p-3 font-mono text-xs outline-none ${
            theme === "light" ? "bg-white text-zinc-800" : "bg-zinc-950 text-zinc-200"
          }`}
          spellCheck={false}
          value={script}
          onChange={(e) => setScript(e.target.value)}
        />
      ) : (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-zinc-500">
          Pick a source and target table (source needs a primary key), then Compare to see the
          INSERT/UPDATE/DELETE that syncs the target to the source.
        </div>
      )}
    </div>
  );
}
