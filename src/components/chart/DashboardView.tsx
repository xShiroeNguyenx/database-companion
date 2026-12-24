import { useMemo } from "react";
import { newChartId, useDashboards } from "../../stores/dashboards";
import { useResults } from "../../stores/results";
import { useSettings } from "../../stores/settings";
import type { QueryResult } from "../../types/db";
import { btnPrimary } from "../ui";
import { Chart } from "./Chart";
import {
  CAT,
  CHART_TYPES,
  INK,
  SINGLE_SERIES,
  defaultConfig,
  numericColumns,
  type ChartConfig,
} from "./chartTypes";

/** Stable identity: a fresh `[]` from the selector would change the store
 *  snapshot on every render and send useSyncExternalStore into a loop. */
const NO_CARDS: ChartConfig[] = [];

const selectCls =
  "rounded border border-zinc-700 bg-zinc-950 px-1.5 py-0.5 text-[11px] text-zinc-200 outline-none focus:border-sky-600";

/**
 * Several charts over the same result set. Cards are stored per tab and
 * restored with the workspace, so a dashboard you build survives a restart.
 */
export function DashboardView({ tabId }: { tabId: string }) {
  const result = useResults((s) => s.byTab[tabId]?.result ?? null);
  const theme = useSettings((s) => s.theme);
  const cards = useDashboards((s) => s.byTab[tabId] ?? NO_CARDS);
  const { add, update, remove } = useDashboards();

  const numeric = useMemo(() => numericColumns(result), [result]);
  const cols = result?.columns ?? [];

  if (!result || cols.length === 0) {
    return <div className="p-4 text-xs text-zinc-600">Run a query to build a dashboard on it.</div>;
  }
  if (numeric.length === 0) {
    return <div className="p-4 text-xs text-zinc-600">No numeric column to chart.</div>;
  }

  const addCard = () => {
    const base = defaultConfig(result, newChartId());
    // Vary the type and the measure so a second card isn't a copy of the first.
    const types = ["bar", "line", "pie", "area", "hbar", "donut"] as const;
    add(tabId, {
      ...base,
      type: types[cards.length % types.length],
      y: [numeric[Math.min(cards.length, numeric.length - 1)]],
      title: `Chart ${cards.length + 1}`,
    });
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-zinc-800 bg-zinc-950/60 px-3 py-1.5">
        <button className={btnPrimary} onClick={addCard}>
          + Add chart
        </button>
        <span className="text-[11px] text-zinc-500">
          {cards.length} chart(s) over {result.rows.length.toLocaleString()} loaded row(s)
        </span>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-3">
        {cards.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs text-zinc-600">
            No charts yet — add one to start a dashboard.
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 2xl:grid-cols-2">
            {cards.map((cfg) => (
              <Card
                key={cfg.id}
                cfg={cfg}
                columns={cols.map((c) => c.name)}
                numeric={numeric}
                theme={theme}
                onChange={(patch) => update(tabId, cfg.id, patch)}
                onRemove={() => remove(tabId, cfg.id)}
                result={result}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function Card({
  cfg,
  columns,
  numeric,
  theme,
  result,
  onChange,
  onRemove,
}: {
  cfg: ChartConfig;
  columns: string[];
  numeric: string[];
  theme: "dark" | "light";
  result: QueryResult | null;
  onChange: (patch: Partial<ChartConfig>) => void;
  onRemove: () => void;
}) {
  const singleSeries = SINGLE_SERIES.includes(cfg.type);
  const activeY = cfg.y.filter((n) => numeric.includes(n));
  const y = activeY.length > 0 ? activeY : numeric.slice(0, 1);

  const toggleY = (name: string) => {
    if (singleSeries) return onChange({ y: [name] });
    const next = y.includes(name) ? y.filter((n) => n !== name) : [...y, name];
    if (next.length > 0) onChange({ y: next });
  };

  return (
    <div className="rounded border border-zinc-800 bg-zinc-950/40">
      <div className="flex items-center gap-2 border-b border-zinc-800 px-2 py-1">
        <input
          className="min-w-0 flex-1 bg-transparent text-xs font-medium text-zinc-200 outline-none"
          value={cfg.title ?? ""}
          placeholder="Untitled chart"
          onChange={(e) => onChange({ title: e.target.value })}
        />
        <button className="px-1 text-xs text-zinc-600 hover:text-red-400" title="Remove" onClick={onRemove}>
          ✕
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 border-b border-zinc-800/60 px-2 py-1 text-[11px]">
        <select
          className={selectCls}
          value={cfg.type}
          onChange={(e) => {
            const type = e.target.value as ChartConfig["type"];
            onChange({ type, y: SINGLE_SERIES.includes(type) ? y.slice(0, 1) : y });
          }}
        >
          {CHART_TYPES.map((t) => (
            <option key={t.type} value={t.type}>
              {t.label}
            </option>
          ))}
        </select>
        <select className={selectCls} value={cfg.x} onChange={(e) => onChange({ x: e.target.value })}>
          {columns.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <div className="flex flex-wrap gap-1">
          {numeric.map((c) => (
            <button
              key={c}
              className={`rounded px-1.5 py-0.5 ${
                y.includes(c) ? "bg-zinc-700 text-zinc-100" : "text-zinc-500 hover:bg-zinc-800"
              }`}
              onClick={() => toggleY(c)}
            >
              {c}
            </button>
          ))}
        </div>
      </div>

      <div className="overflow-auto p-2">
        <Chart
          result={result}
          config={{ ...cfg, y }}
          palette={CAT[theme]}
          ink={INK[theme]}
          width={560}
          height={280}
          compact
        />
      </div>
    </div>
  );
}
