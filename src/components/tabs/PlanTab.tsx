import { useCallback, useEffect, useMemo, useState } from "react";
import {
  countNodes,
  explainStatement,
  parsePlan,
  planText,
  supportsAnalyze,
  type ParsedPlan,
  type PlanNode,
} from "../../lib/explainPlan";
import { ipc } from "../../lib/ipc";
import { compact, ms } from "../../lib/planFormat";
import { guardInput } from "../../stores/guard";
import { useConnections } from "../../stores/connections";
import { usePlans } from "../../stores/plans";
import { confirmAction, useSettings } from "../../stores/settings";
import type { Tab } from "../../stores/tabs";
import { errorMessage, type QueryResult } from "../../types/db";
import { btn, btnPrimary, ErrorBanner, Spinner } from "../ui";
import { PlanCompare } from "./PlanCompare";

/** Heat colour for a node's share of the plan's most expensive step. */
function heat(share: number): string {
  if (share >= 0.66) return "#e34948";
  if (share >= 0.33) return "#eda100";
  return "#2a78d6";
}

/**
 * Estimate vs reality. A planner that expects 10 rows and gets 100k is the
 * single most common reason a query is slow, so it gets called out.
 */
function rowSkew(n: PlanNode): number | null {
  if (n.rows === undefined || n.actualRows === undefined) return null;
  const est = Math.max(n.rows, 1);
  const act = Math.max(n.actualRows, 1);
  return act / est;
}

function PlanRow({
  node,
  depth,
  maxSelfCost,
  analyzed,
}: {
  node: PlanNode;
  depth: number;
  maxSelfCost: number;
  analyzed: boolean;
}) {
  // Every step is in view at first; the facts of the deeper ones are a click away.
  const [open, setOpen] = useState(depth < 2 || node.children.length > 0);
  const share = maxSelfCost > 0 && node.selfCost !== undefined ? node.selfCost / maxSelfCost : 0;
  const skew = rowSkew(node);
  const badSkew = skew !== null && (skew > 10 || skew < 0.1);
  const hasDetail = node.extra.length > 0;

  return (
    <div>
      <div
        className="flex items-start gap-2 border-b border-zinc-800/60 px-2 py-1 hover:bg-zinc-800/30"
        style={{ paddingLeft: 8 + depth * 18 }}
      >
        <button
          className={`mt-0.5 w-3 shrink-0 text-[10px] ${
            node.children.length > 0 || hasDetail ? "text-zinc-500 hover:text-zinc-200" : "text-transparent"
          }`}
          onClick={() => setOpen((v) => !v)}
          disabled={node.children.length === 0 && !hasDetail}
        >
          {open ? "▾" : "▸"}
        </button>

        <div
          className="mt-1.5 h-2 w-16 shrink-0 rounded-sm bg-zinc-800"
          title={
            node.selfCost === undefined
              ? "no cost reported"
              : analyzed
                ? `own time ${ms(node.selfCost)}`
                : `own cost ${compact(node.selfCost)}`
          }
        >
          <div
            className="h-full rounded-sm"
            style={{ width: `${Math.max(share * 100, share > 0 ? 4 : 0)}%`, backgroundColor: heat(share) }}
          />
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="text-xs font-medium text-zinc-100">{node.label}</span>
            {node.target && <span className="truncate text-xs text-sky-300">{node.target}</span>}
            {node.rows !== undefined && (
              <span className="text-[11px] text-zinc-500">est {compact(node.rows)} rows</span>
            )}
            {node.actualRows !== undefined && (
              <span className={`text-[11px] ${badSkew ? "text-amber-400" : "text-zinc-400"}`}>
                actual {compact(node.actualRows)} rows
                {skew !== null && badSkew ? ` (${skew >= 1 ? "×" : "÷"}${compact(skew >= 1 ? skew : 1 / skew)})` : ""}
              </span>
            )}
            {node.timeMs !== undefined && (
              <span className="text-[11px] text-zinc-400">{ms(node.timeMs)}</span>
            )}
            {node.cost !== undefined && !analyzed && (
              <span className="text-[11px] text-zinc-500">cost {compact(node.cost)}</span>
            )}
          </div>
          {open && hasDetail && (
            <div className="mt-1 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5 rounded bg-zinc-950/60 p-1.5">
              {node.extra.map((x, i) => (
                <div key={i} className="contents">
                  <span className="text-[10px] uppercase tracking-wide text-zinc-600">{x.label}</span>
                  <span className="break-all font-mono text-[11px] text-zinc-300">{x.value}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      {open &&
        node.children.map((c, i) => (
          <PlanRow key={i} node={c} depth={depth + 1} maxSelfCost={maxSelfCost} analyzed={analyzed} />
        ))}
    </div>
  );
}

/**
 * Visual query-plan viewer. Runs EXPLAIN for the tab's statement and draws the
 * plan as a tree with a heat bar per step; with ANALYZE it shows measured time
 * and flags estimate/reality row mismatches.
 */
export function PlanTab({ tab }: { tab: Tab }) {
  const profile = useConnections((s) => s.profiles.find((p) => p.id === tab.profileId));
  const [analyze, setAnalyze] = useState(false);
  const [raw, setRaw] = useState(false);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { kept, keep, forget } = usePlans();
  const [compareId, setCompareId] = useState<number | null>(null);

  const sql = tab.payload.sql ?? "";

  const run = useCallback(
    async (withAnalyze: boolean) => {
      if (!profile || !sql.trim()) return;
      setBusy(true);
      setError(null);
      try {
        const stmt = explainStatement(profile.engine, sql, withAnalyze);
        if (withAnalyze && !(await guardInput(profile.id, { kind: "Sql", text: stmt }, tab.payload.namespace))) return;
        const r = await ipc.executeQuery(
          profile.id,
          { kind: "Sql", text: stmt },
          {
            namespace: tab.payload.namespace ?? null,
            batch_size: useSettings.getState().batchSize,
          },
        );
        setResult(r);
      } catch (e) {
        setError(errorMessage(e));
        setResult(null);
      } finally {
        setBusy(false);
      }
    },
    [profile, sql, tab.payload.namespace],
  );

  useEffect(() => {
    void run(false);
  }, [run]);

  const plan = useMemo<ParsedPlan | null>(
    () => (result && profile ? parsePlan(profile.engine, result) : null),
    [result, profile],
  );

  if (!profile) return <div className="p-4 text-sm text-zinc-500">Connection no longer exists.</div>;

  const canAnalyze = supportsAnalyze(profile.engine);
  const candidates = kept.filter((k) => k.engine === profile.engine);
  const compared = candidates.find((k) => k.id === compareId);

  const toggleAnalyze = async () => {
    const next = !analyze;
    if (
      next &&
      !(await confirmAction(
        "ANALYZE runs the statement for real to measure it.\n\n" +
          "On an INSERT/UPDATE/DELETE that means the data changes. Continue?",
      ))
    ) {
      return;
    }
    setAnalyze(next);
    void run(next);
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 bg-zinc-950/60 px-2 py-1">
        <button className={btnPrimary} disabled={busy} onClick={() => void run(analyze)}>
          {busy ? "Running…" : "↻ Re-run"}
        </button>
        {canAnalyze && (
          <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-zinc-300">
            <input type="checkbox" checked={analyze} onChange={() => void toggleAnalyze()} disabled={busy} />
            ANALYZE (executes the statement)
          </label>
        )}
        <button className={btn} onClick={() => setRaw((v) => !v)}>
          {raw ? "Tree" : "Raw output"}
        </button>
        <button
          className={btn}
          disabled={!plan || busy}
          title="Put this plan aside, change something (add an index, say), then re-run to see the difference"
          onClick={() => {
            if (!plan) return;
            setCompareId(
              keep({ title: tab.title, profileId: profile.id, profileName: profile.name, engine: profile.engine, sql, plan }),
            );
            setRaw(false);
          }}
        >
          Keep to compare
        </button>
        {candidates.length > 0 && (
          <select
            className="max-w-56 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[11px] text-zinc-300"
            aria-label="Compare with a kept plan"
            value={compared?.id ?? ""}
            onChange={(e) => {
              setCompareId(e.target.value ? Number(e.target.value) : null);
              setRaw(false);
            }}
          >
            <option value="">Compare with…</option>
            {candidates.map((k) => (
              <option key={k.id} value={k.id}>
                #{k.id} {k.time} · {k.title}
              </option>
            ))}
          </select>
        )}
        {compared && (
          <button className={btn} onClick={() => forget(compared.id)} title="Forget the kept plan">
            ✕
          </button>
        )}
        {plan && (
          <span className="text-[11px] text-zinc-500">
            {countNodes(plan.root)} steps · {plan.analyzed ? "measured" : "estimated"}
            {plan.note ? ` · ${plan.note}` : ""}
          </span>
        )}
        <span className="ml-auto truncate text-[11px] text-zinc-600" title={sql}>
          {profile.name} ({profile.engine})
        </span>
      </div>

      {error && <ErrorBanner message={error} />}
      {busy && !result && <Spinner />}

      <div className="min-h-0 flex-1 overflow-auto">
        {!busy && !error && result && !plan && !raw && (
          <div className="p-3 text-xs text-zinc-500">
            This plan format isn&apos;t recognised — showing the raw output below.
          </div>
        )}
        {raw || (result && !plan) ? (
          <pre className="whitespace-pre-wrap p-3 font-mono text-[11px] leading-5 text-zinc-300">
            {result ? planText(result) : ""}
          </pre>
        ) : plan && compared ? (
          <PlanCompare kept={compared} now={{ profileId: profile.id, profileName: profile.name, sql, plan }} />
        ) : plan ? (
          <>
            <div className="flex items-center gap-3 border-b border-zinc-800 px-2 py-1 text-[10px] uppercase tracking-wide text-zinc-600">
              <span className="w-3" />
              <span className="w-16">{plan.analyzed ? "Own time" : "Own cost"}</span>
              <span>Step</span>
            </div>
            <PlanRow node={plan.root} depth={0} maxSelfCost={plan.maxSelfCost} analyzed={plan.analyzed} />
          </>
        ) : null}
      </div>

      <div className="shrink-0 border-t border-zinc-800 bg-zinc-950 px-3 py-1 text-[11px] text-zinc-600">
        {compared
          ? "Steps that read the same table are paired. ≠ another way to read it, − only in the kept plan, + only in the plan now. Kept plans are forgotten when the app closes."
          : "Bars show each step's own share of the plan's cost (or time with ANALYZE). Amber row counts mean the planner's estimate was off by more than 10×."}
      </div>
    </div>
  );
}
