import { useMemo } from "react";
import type { ParsedPlan, PlanNode } from "../../lib/explainPlan";
import { changeText, comparePlans, stepFacts, type Change, type StepPair } from "../../lib/planCompare";
import { compact, ms } from "../../lib/planFormat";
import type { KeptPlan } from "../../stores/plans";

const KIND = {
  same: { mark: "", row: "", title: "" },
  changed: { mark: "≠", row: "bg-amber-950/30", title: "The step reads the same data in another way" },
  removed: { mark: "−", row: "bg-red-950/40", title: "Only in the plan kept earlier" },
  added: { mark: "+", row: "bg-emerald-950/40", title: "Only in the plan now" },
} as const;

function Step({ node, depth }: { node?: PlanNode; depth: number }) {
  if (!node) return <div className="border-l border-zinc-800" />;
  const { index } = stepFacts(node);
  // SQLite and MySQL's tree already name the index in the step itself.
  const named = `${node.label} ${node.target ?? ""}`;
  return (
    <div className="min-w-0 border-l border-zinc-800 py-1 pr-2" style={{ paddingLeft: 8 + depth * 14 }}>
      <div className="break-words text-xs">
        <span className="font-medium text-zinc-100">{node.label}</span>{" "}
        {node.target && <span className="text-sky-300">{node.target}</span>}
        {index && !named.includes(index) && <span className="text-zinc-400"> using {index}</span>}
      </div>
      <div className="flex flex-wrap gap-x-2 text-[11px] text-zinc-500">
        {node.rows !== undefined && <span>est {compact(node.rows)} rows</span>}
        {node.actualRows !== undefined && <span>actual {compact(node.actualRows)} rows</span>}
        {node.cost !== undefined && <span>cost {compact(node.cost)}</span>}
        {node.timeMs !== undefined && <span>{ms(node.timeMs)}</span>}
      </div>
    </div>
  );
}

function Row({ pair }: { pair: StepPair }) {
  const k = KIND[pair.kind];
  return (
    <div className={`grid grid-cols-[1.5rem_1fr_1fr] border-b border-zinc-800/60 ${k.row}`} title={k.title}>
      <span className="py-1 text-center text-xs text-zinc-400">{k.mark}</span>
      <Step node={pair.before} depth={pair.depthBefore} />
      <Step node={pair.after} depth={pair.depthAfter} />
    </div>
  );
}

function Total({ label, change, format }: { label: string; change: Change; format: (n: number) => string }) {
  const text = changeText(change);
  const colour = text.endsWith("lower") ? "text-emerald-400" : text.endsWith("higher") ? "text-red-400" : "text-zinc-400";
  return (
    <span>
      {label} {format(change.before)} → {format(change.after)} <span className={colour}>({text})</span>
    </span>
  );
}

/** A kept plan (left) next to the current one (right), step by step. */
export function PlanCompare({
  kept,
  now,
}: {
  kept: KeptPlan;
  now: { profileId: string; profileName: string; sql: string; plan: ParsedPlan };
}) {
  const c = useMemo(() => comparePlans(kept.plan, now.plan), [kept.plan, now.plan]);
  const notes = [
    kept.profileId !== now.profileId && "The plans come from different connections, so their costs may not be comparable.",
    kept.sql.trim() !== now.sql.trim() && "The two statements are different.",
    kept.plan.analyzed !== now.plan.analyzed &&
      "One plan is measured and the other estimated. Run both the same way for a fair comparison.",
  ].filter((n) => n !== false);

  return (
    <div className="text-zinc-300">
      <div role="status" className="space-y-1 border-b border-zinc-800 px-3 py-2 text-xs">
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {c.timeMs && <Total label="Time" change={c.timeMs} format={ms} />}
          {c.cost && <Total label="Estimated cost" change={c.cost} format={compact} />}
          {c.gained.length > 0 && <span className="text-emerald-400">Now uses {c.gained.join(", ")}</span>}
          {c.dropped.length > 0 && <span className="text-amber-400">No longer uses {c.dropped.join(", ")}</span>}
          {c.sameShape && <span className="text-zinc-400">Both plans take the same steps.</span>}
        </div>
        {notes.map((n) => (
          <div key={n} className="text-[11px] text-amber-400">
            {n}
          </div>
        ))}
      </div>
      <div className="grid grid-cols-[1.5rem_1fr_1fr] border-b border-zinc-800 text-[11px] text-zinc-500">
        <span />
        <span className="truncate border-l border-zinc-800 px-2 py-1" title={kept.sql}>
          Kept {kept.time} · {kept.profileName}
        </span>
        <span className="truncate border-l border-zinc-800 px-2 py-1" title={now.sql}>
          Now · {now.profileName}
        </span>
      </div>
      {c.steps.map((p, i) => (
        <Row key={i} pair={p} />
      ))}
    </div>
  );
}
