// Fill a table with generated rows: one generator per column, foreign keys
// pointing at existing rows, batched multi-row INSERTs that can be stopped.

import { useEffect, useMemo, useRef, useState } from "react";
import { fetchRows, fetchText } from "../../lib/fetchRows";
import { ipc } from "../../lib/ipc";
import { fkTargetNamespace } from "../../lib/quickFilter";
import { qualifiedName, quoteIdent, sqlLiteral, stringLiteral } from "../../lib/sqlLiteral";
import {
  generateRows,
  insertSql,
  planColumn,
  planProblems,
  seededRandom,
  type ColumnPlan,
  type GenContext,
} from "../../lib/testData";
import type { Engine, NamespacePath } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, btnPrimary, Field, inputCls, Modal, Spinner } from "../ui";

const BATCH = 100;
const MAX_ROWS = 1_000_000;

export function GenerateDataDialog({
  profileId,
  engine,
  namespace,
  table,
  onClose,
}: {
  profileId: string;
  engine: Engine;
  namespace: NamespacePath;
  table: string;
  onClose: () => void;
}) {
  const [plans, setPlans] = useState<ColumnPlan[] | null>(null);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [fkValues, setFkValues] = useState<Record<string, string[][]>>({});
  const [count, setCount] = useState("100");
  const [nullPct, setNullPct] = useState("10");
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [inserted, setInserted] = useState(0);
  const [done, setDone] = useState<string | null>(null);
  const stop = useRef(false);
  const seed = useRef(Math.floor(Math.random() * 2 ** 31));
  const runToken = useRef(Math.floor(Math.random() * 36 ** 4).toString(36));

  // Describe the table and work out a generator for each column.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const meta = await ipc.describeEntity(profileId, { namespace, name: table });
      const target = qualifiedName(engine, namespace, table);

      // PostgreSQL identity/generated columns are not visible in the column list.
      let dbFilled = new Set<string>();
      if (engine === "postgres") {
        const rows = await fetchText(
          profileId,
          "SELECT a.attname FROM pg_attribute a " +
            `WHERE a.attrelid = ${stringLiteral(engine, target)}::regclass AND a.attnum > 0 ` +
            "AND (a.attidentity <> '' OR a.attgenerated <> '')",
          { namespace },
        ).catch(() => []);
        dbFilled = new Set(rows.map((r) => r[0] ?? ""));
      }
      const pks = meta.columns.filter((c) => c.is_pk);
      const uniqueCols = new Set(
        meta.indexes.filter((i) => i.unique && i.columns.length === 1).map((i) => i.columns[0]),
      );
      if (pks.length === 1) uniqueCols.add(pks[0].name);
      const fkOf = new Map<string, { key: string; index: number }>();
      for (const fk of meta.foreign_keys) {
        fk.columns.forEach((c, index) => fkOf.set(c, { key: fk.name, index }));
      }

      const planned = meta.columns.map((c) =>
        planColumn(engine, c, {
          fk: fkOf.get(c.name),
          unique: uniqueCols.has(c.name),
          identity: dbFilled.has(c.name),
          rowidAlias: engine === "sqlite" && pks.length === 1 && c.is_pk && /^integer$/i.test(c.data_type.trim()),
        }),
      );

      // Unique integers continue after the current maximum.
      for (const p of planned) {
        if (p.kind === "int" && p.unique) {
          const rows = await fetchText(profileId, `SELECT MAX(${quoteIdent(engine, p.name)}) FROM ${target}`, {
            namespace,
          });
          p.start = Math.floor(Number(rows[0]?.[0] ?? 0) || 0) + 1;
        }
      }

      // Existing keys of every referenced table (up to 500 per key).
      const values: Record<string, string[][]> = {};
      for (const fk of meta.foreign_keys) {
        if (!planned.some((p) => p.kind === "fk" && p.fk?.key === fk.name)) continue;
        const refNs = fkTargetNamespace(engine, fk, namespace);
        const cols = fk.ref_columns.map((c) => quoteIdent(engine, c)).join(", ");
        const rows = await fetchRows(
          profileId,
          `SELECT DISTINCT ${cols} FROM ${qualifiedName(engine, refNs, fk.ref_table)} LIMIT 500`,
          { namespace, batch_size: 500 },
        );
        values[fk.name] = rows
          .map((r) => r.map((v) => sqlLiteral(engine, v)))
          .filter((t): t is string[] => t.every((l) => l !== null && l !== "NULL"));
      }
      if (cancelled) return;
      setFkValues(values);
      setPlans(planned);
    })().catch((e) => !cancelled && setError(errorMessage(e)));
    return () => {
      cancelled = true;
      stop.current = true;
    };
  }, [profileId, engine, namespace, table]);

  const active = useMemo(
    () =>
      (plans ?? []).map((p) =>
        excluded.has(p.name) && p.kind !== "skip" ? { ...p, kind: "skip" as const, reason: "excluded" } : p,
      ),
    [plans, excluded],
  );
  const columns = active.filter((p) => p.kind !== "skip").map((p) => p.name);
  const n = Math.floor(Number(count));
  const ratio = Math.min(Math.max(Number(nullPct) || 0, 0), 100) / 100;
  const ctx: GenContext = { nowMs: Date.now(), fkValues, runToken: runToken.current };
  const problems = planProblems(active, fkValues);
  const countError = !Number.isFinite(n) || n < 1 || n > MAX_ROWS ? `Rows must be 1–${MAX_ROWS.toLocaleString()}.` : null;

  const preview = plans
    ? insertSql(engine, namespace, table, columns, generateRows(engine, active, Math.min(n || 1, 3), ratio, seededRandom(seed.current), ctx))
    : "";

  const run = async () => {
    stop.current = false;
    setRunning(true);
    setError(null);
    setDone(null);
    setInserted(0);
    const rng = seededRandom(seed.current);
    let total = 0;
    try {
      while (total < n && !stop.current) {
        const size = Math.min(BATCH, n - total);
        const rows = generateRows(engine, active, size, ratio, rng, ctx, total);
        await fetchRows(profileId, insertSql(engine, namespace, table, columns, rows), { namespace });
        total += size;
        setInserted(total);
      }
      setDone(stop.current ? `Stopped after ${total.toLocaleString()} row(s).` : `Inserted ${total.toLocaleString()} row(s).`);
    } catch (e) {
      setError(`Stopped after ${total.toLocaleString()} row(s): ${errorMessage(e)}`);
    } finally {
      setRunning(false);
      // A new run continues with fresh unique values.
      seed.current = Math.floor(Math.random() * 2 ** 31);
      runToken.current = Math.floor(Math.random() * 36 ** 4).toString(36);
    }
  };

  return (
    <Modal title={`Generate data · ${table}`} wide onClose={() => !running && onClose()}>
      {!plans && !error && <Spinner />}
      {plans && (
        <>
          <div className="mb-3 flex gap-3">
            <Field label="Rows">
              <input className={`${inputCls} w-32`} value={count} onChange={(e) => setCount(e.target.value)} />
            </Field>
            <Field label="NULL in nullable columns (%)">
              <input className={`${inputCls} w-32`} value={nullPct} onChange={(e) => setNullPct(e.target.value)} />
            </Field>
          </div>
          <div className="mb-3 max-h-60 overflow-auto rounded border border-zinc-800">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-zinc-900 text-left text-zinc-500">
                <tr>
                  <th className="w-8 px-2 py-1" />
                  <th className="px-2 py-1 font-medium">Column</th>
                  <th className="px-2 py-1 font-medium">Type</th>
                  <th className="px-2 py-1 font-medium">Generated as</th>
                </tr>
              </thead>
              <tbody>
                {plans.map((p) => {
                  const a = active.find((x) => x.name === p.name)!;
                  return (
                    <tr key={p.name} className="border-t border-zinc-800/60">
                      <td className="px-2 py-0.5">
                        <input
                          type="checkbox"
                          disabled={p.kind === "skip" || running}
                          checked={a.kind !== "skip"}
                          onChange={(e) =>
                            setExcluded((s) => {
                              const next = new Set(s);
                              if (e.target.checked) next.delete(p.name);
                              else next.add(p.name);
                              return next;
                            })
                          }
                        />
                      </td>
                      <td className="px-2 py-0.5 font-mono text-zinc-200">{p.name}</td>
                      <td className="px-2 py-0.5 text-zinc-500">{p.type}</td>
                      <td className="px-2 py-0.5 text-zinc-400">
                        {a.kind === "skip"
                          ? `— left to the database (${a.reason})`
                          : a.kind === "fk"
                            ? `existing key (${fkValues[a.fk!.key]?.length ?? 0} found)`
                            : `${a.kind}${a.unique ? ", unique" : ""}${a.kind === "int" && a.unique ? ` from ${a.start}` : ""}`}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="mb-1 text-[11px] text-zinc-500">Preview (first rows):</div>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-zinc-950 p-2 font-mono text-[11px] text-zinc-300">
            {preview}
          </pre>
        </>
      )}
      {[countError, ...problems].filter(Boolean).map((p) => (
        <div key={p} className="mt-2 text-xs text-amber-300">
          {p}
        </div>
      ))}
      {error && <div className="mt-2 rounded bg-red-950/60 px-2 py-1 text-xs text-red-300">{error}</div>}
      {done && <div className="mt-2 text-xs text-emerald-400">{done}</div>}
      <div className="mt-3 flex items-center justify-end gap-2">
        {running && (
          <span className="mr-auto text-xs text-zinc-400">
            {inserted.toLocaleString()} / {n.toLocaleString()} rows…
          </span>
        )}
        {running ? (
          <button className={btn} onClick={() => (stop.current = true)}>
            Stop
          </button>
        ) : (
          <>
            <button className={btn} onClick={onClose}>
              Close
            </button>
            <button
              className={btnPrimary}
              disabled={!plans || !!countError || problems.length > 0}
              onClick={() => void run()}
            >
              Insert {Number.isFinite(n) && n > 0 ? n.toLocaleString() : ""} rows
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}
