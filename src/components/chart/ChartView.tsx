import { useMemo, useState } from "react";
import { useResults } from "../../stores/results";
import { useSettings } from "../../stores/settings";
import { Chart } from "./Chart";
import {
  CAP,
  CAT,
  CHART_TYPES,
  INK,
  SINGLE_SERIES,
  defaultConfig,
  numericColumns,
  type ChartConfig,
  type ChartType,
} from "./chartTypes";

const selectCls =
  "rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-200 outline-none focus:border-sky-600";

/** Inline chart of the current query result — 8 chart types, multi-series. */
export function ChartView({ tabId }: { tabId: string }) {
  const result = useResults((s) => s.byTab[tabId]?.result ?? null);
  const theme = useSettings((s) => s.theme);
  const ink = INK[theme];
  const cat = CAT[theme];

  const cols = result?.columns ?? [];
  const numeric = useMemo(() => numericColumns(result), [result]);

  const [override, setOverride] = useState<Partial<ChartConfig>>({});
  const base = useMemo(() => defaultConfig(result, "inline"), [result]);
  const cfg: ChartConfig = {
    ...base,
    ...override,
    // Drop selections that no longer exist after a different query ran.
    x: cols.some((c) => c.name === override.x) ? override.x! : base.x,
    y: (override.y ?? base.y).filter((n) => numeric.includes(n)),
  };
  if (cfg.y.length === 0) cfg.y = base.y;

  if (!result || cols.length === 0) {
    return <div className="p-4 text-xs text-zinc-600">Run a query to chart its result.</div>;
  }
  if (numeric.length === 0) {
    return <div className="p-4 text-xs text-zinc-600">No numeric column to chart.</div>;
  }

  const singleSeries = SINGLE_SERIES.includes(cfg.type);
  const toggleY = (name: string) => {
    if (singleSeries) {
      setOverride((o) => ({ ...o, y: [name] }));
      return;
    }
    const has = cfg.y.includes(name);
    const next = has ? cfg.y.filter((n) => n !== name) : [...cfg.y, name];
    setOverride((o) => ({ ...o, y: next.length > 0 ? next : cfg.y }));
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 bg-zinc-950/60 px-3 py-1.5 text-xs">
        <div className="flex flex-wrap gap-1">
          {CHART_TYPES.map((t) => (
            <button
              key={t.type}
              title={t.label}
              className={`rounded px-2 py-0.5 ${
                cfg.type === t.type ? "bg-sky-700 text-white" : "text-zinc-400 hover:bg-zinc-800"
              }`}
              onClick={() => {
                const type = t.type as ChartType;
                setOverride((o) => ({
                  ...o,
                  type,
                  // Pie/donut plot one value; keep the first selection.
                  y: SINGLE_SERIES.includes(type) ? cfg.y.slice(0, 1) : cfg.y,
                }));
              }}
            >
              {t.icon} {t.label}
            </button>
          ))}
        </div>

        <span className="ml-2 text-zinc-500">{singleSeries ? "Label" : "X"}</span>
        <select
          className={selectCls}
          value={cfg.x}
          onChange={(e) => setOverride((o) => ({ ...o, x: e.target.value }))}
        >
          {cols.map((c) => (
            <option key={c.name} value={c.name}>
              {c.name}
            </option>
          ))}
        </select>

        <span className="text-zinc-500">{singleSeries ? "Value" : "Y"}</span>
        <div className="flex flex-wrap gap-1">
          {numeric.map((c) => (
            <button
              key={c}
              className={`rounded px-2 py-0.5 ${
                cfg.y.includes(c) ? "bg-zinc-700 text-zinc-100" : "text-zinc-400 hover:bg-zinc-800"
              }`}
              onClick={() => toggleY(c)}
              title={singleSeries ? "Pick the value column" : "Toggle this series"}
            >
              {c}
            </button>
          ))}
        </div>

        {result.rows.length > CAP && <span className="text-amber-400">first {CAP} rows</span>}
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-3">
        <Chart result={result} config={cfg} palette={cat} ink={ink} />
      </div>
    </div>
  );
}
