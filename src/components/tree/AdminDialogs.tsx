// Server administration dialogs: FLUSH, connection info and editing a server
// variable. Each one shows the exact statements before anything runs.

import { useEffect, useMemo, useState } from "react";
import {
  connectionInfoQueries,
  FLUSH_OPTIONS,
  flushStatements,
  formatDuration,
  logStats,
  setVariableSql,
  VARIABLE_SCOPES,
  variableFollowUp,
  type VariableScope,
} from "../../lib/connAdmin";
import { cellText, fetchRows } from "../../lib/fetchRows";
import { useConnections } from "../../stores/connections";
import { useSqlLog } from "../../stores/sqlLog";
import type { ConnectionProfile, Engine } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, btnDanger, btnPrimary, Field, inputCls, Modal, Spinner } from "../ui";

/** Run statements one by one, stopping at the first failure. */
async function runAll(profileId: string, statements: string[]): Promise<void> {
  for (const [i, sql] of statements.entries()) {
    try {
      await fetchRows(profileId, sql);
    } catch (e) {
      throw new Error(
        statements.length > 1
          ? `Statement ${i + 1} of ${statements.length} (${sql}) failed: ${errorMessage(e)}`
          : errorMessage(e),
      );
    }
  }
}

export function FlushDialog({ profile, onClose }: { profile: ConnectionProfile; onClose: () => void }) {
  const [chosen, setChosen] = useState<string[]>(["PRIVILEGES"]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const statements = flushStatements(chosen);

  const run = async () => {
    setBusy(true);
    setResult(null);
    try {
      await runAll(profile.id, statements);
      setResult({ ok: true, text: `${statements.length} statement(s) done.` });
    } catch (e) {
      setResult({ ok: false, text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Flush · ${profile.name}`} onClose={onClose}>
      <div className="mb-3 space-y-1">
        {FLUSH_OPTIONS.map((o) => (
          <label key={o.key} className="flex items-center gap-2 text-xs text-zinc-300">
            <input
              type="checkbox"
              checked={chosen.includes(o.key)}
              onChange={(e) =>
                setChosen((c) => (e.target.checked ? [...c, o.key] : c.filter((k) => k !== o.key)))
              }
            />
            <span className="w-28">{o.label}</span>
            {o.note && <span className="text-[11px] text-zinc-500">{o.note}</span>}
          </label>
        ))}
      </div>
      <pre className="mb-3 max-h-40 overflow-auto rounded bg-zinc-950 p-2 font-mono text-xs text-zinc-300">
        {statements.length ? statements.join(";\n") + ";" : "-- nothing selected"}
      </pre>
      <p className="mb-2 text-[11px] text-zinc-500">Needs the RELOAD privilege.</p>
      {result && (
        <div
          className={`mb-3 rounded px-2 py-1.5 text-xs ${result.ok ? "bg-emerald-950/60 text-emerald-300" : "bg-red-950/60 text-red-300"}`}
        >
          {result.text}
        </div>
      )}
      <div className="flex justify-end gap-2">
        <button className={btn} onClick={onClose}>
          Close
        </button>
        <button className={btnDanger} disabled={busy || statements.length === 0} onClick={() => void run()}>
          {busy ? "Running…" : "Execute"}
        </button>
      </div>
    </Modal>
  );
}

export function ConnectionInfoDialog({
  profile,
  onClose,
}: {
  profile: ConnectionProfile;
  onClose: () => void;
}) {
  const since = useConnections((s) => s.states[profile.id]?.since);
  const entries = useSqlLog((s) => s.entries);
  const stats = useMemo(() => logStats(entries, profile.id, since ?? 0), [entries, profile.id, since]);
  const queries = useMemo(() => connectionInfoQueries(profile.engine), [profile.engine]);
  const [values, setValues] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(queries.length > 0);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const out: Record<string, string> = {};
      for (const q of queries) {
        try {
          const rows = await fetchRows(profile.id, q.sql);
          const row = rows[0];
          const raw = row ? cellText(row[row.length - 1]) : null;
          if (raw === null) out[q.label] = "—";
          else if (q.format === "seconds") out[q.label] = formatDuration(Number(raw));
          else out[q.label] = raw;
        } catch (e) {
          out[q.label] = `unavailable (${errorMessage(e)})`;
        }
      }
      if (alive) {
        setValues(out);
        setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [profile.id, queries]);

  const rows: [string, string][] = [
    ["Engine", profile.engine],
    [
      "Connected",
      since ? `${new Date(since).toLocaleString()} (${formatDuration((Date.now() - since) / 1000)} ago)` : "—",
    ],
    ["Statements sent", String(stats.statements)],
    ["Failed", String(stats.errors)],
    ["Total time", `${stats.totalMs} ms`],
    ["Slowest", `${stats.slowestMs} ms`],
    ...queries.map((q) => [q.label, loading ? "…" : (values[q.label] ?? "—")] as [string, string]),
  ];

  return (
    <Modal title={`Connection info · ${profile.name}`} onClose={onClose}>
      <table className="w-full text-xs">
        <tbody>
          {rows.map(([k, v]) => (
            <tr key={k} className="border-b border-zinc-800/60">
              <td className="py-1 pr-3 text-zinc-500">{k}</td>
              <td className="py-1 font-mono text-zinc-200">{v}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 text-[11px] text-zinc-500">
        Statement counts come from this session's SQL log (the last 1000 statements of all
        connections), since this connection was opened.
      </p>
      {loading && (
        <div className="mt-2">
          <Spinner />
        </div>
      )}
    </Modal>
  );
}

/** Edit one server variable: choose the scope, review the statement, run it. */
export function SetVariableDialog({
  profileId,
  engine,
  name,
  current,
  onDone,
  onClose,
}: {
  profileId: string;
  engine: Engine;
  name: string;
  current: string;
  onDone: () => void;
  onClose: () => void;
}) {
  const scopes = VARIABLE_SCOPES[engine] ?? [];
  const [scope, setScope] = useState<VariableScope>(scopes[0]?.value ?? "global");
  const [value, setValue] = useState(current);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  let statements: string[] = [];
  let buildError: string | null = null;
  try {
    statements = [setVariableSql(engine, scope, name, value, target)];
    const follow = variableFollowUp(engine, scope);
    if (follow) statements.push(follow);
  } catch (e) {
    buildError = errorMessage(e);
  }

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await runAll(profileId, statements);
      onDone();
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Set variable · ${name}`} onClose={onClose}>
      <Field label="Scope">
        <select className={inputCls} value={scope} onChange={(e) => setScope(e.target.value as VariableScope)}>
          {scopes.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
      </Field>
      {(scope === "database" || scope === "role") && (
        <Field label={scope === "database" ? "Database" : "Role"}>
          <input className={inputCls} value={target} onChange={(e) => setTarget(e.target.value)} />
        </Field>
      )}
      <Field label="New value (DEFAULT resets it)">
        <input
          autoFocus
          className={`${inputCls} font-mono`}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      </Field>
      <pre className="mb-3 max-h-32 overflow-auto rounded bg-zinc-950 p-2 font-mono text-xs text-zinc-300">
        {buildError ? `-- ${buildError}` : statements.join(";\n") + ";"}
      </pre>
      <p className="mb-2 text-[11px] text-zinc-500">
        Session values are not offered: queries run over several pooled connections, so a SET
        SESSION would only hold on one of them. Put session settings in the connection's startup
        script instead.
      </p>
      {error && <div className="mb-3 rounded bg-red-950/60 px-2 py-1.5 text-xs text-red-300">{error}</div>}
      <div className="flex justify-end gap-2">
        <button className={btn} onClick={onClose}>
          Cancel
        </button>
        <button className={btnPrimary} disabled={busy || !!buildError} onClick={() => void run()}>
          {busy ? "Running…" : "Execute"}
        </button>
      </div>
    </Modal>
  );
}
