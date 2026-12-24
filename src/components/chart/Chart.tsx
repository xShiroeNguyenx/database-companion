import { useMemo } from "react";
import {
  buildData,
  tickLabel,
  type ChartConfig,
  type ChartData,
  type Ink,
  type Series,
} from "./chartTypes";
import type { QueryResult } from "../../types/db";

interface Props {
  result: QueryResult | null;
  config: ChartConfig;
  palette: readonly string[];
  ink: Ink;
  /** Drawing size in viewBox units; the SVG scales to its container. */
  width?: number;
  height?: number;
  compact?: boolean;
}

/** SVG renderer shared by the single-chart view and the dashboard cards. */
export function Chart({ result, config, palette, ink, width = 820, height = 380, compact }: Props) {
  const data = useMemo(() => buildData(result, config), [result, config]);

  if (data.series.length === 0 || data.labels.length === 0) {
    return <div className="p-3 text-xs text-zinc-600">Pick a numeric column to plot.</div>;
  }
  if (config.type === "pie" || config.type === "donut") {
    return (
      <PieChart
        data={data}
        palette={palette}
        ink={ink}
        donut={config.type === "donut"}
        compact={compact}
      />
    );
  }
  return (
    <XYChart
      data={data}
      config={config}
      palette={palette}
      ink={ink}
      width={width}
      height={height}
      compact={compact}
    />
  );
}

/** Value range covering every series, always including zero for bar-like marks. */
function extent(series: Series[], stacked: boolean, labelCount: number): [number, number] {
  if (stacked) {
    let max = 0;
    let min = 0;
    for (let i = 0; i < labelCount; i++) {
      let pos = 0;
      let neg = 0;
      for (const s of series) {
        const v = s.values[i] ?? 0;
        if (v >= 0) pos += v;
        else neg += v;
      }
      max = Math.max(max, pos);
      min = Math.min(min, neg);
    }
    return [min, max];
  }
  const all = series.flatMap((s) => s.values);
  return [Math.min(0, ...all), Math.max(0, ...all)];
}

function XYChart({
  data,
  config,
  palette,
  ink,
  width,
  height,
  compact,
}: {
  data: ChartData;
  config: ChartConfig;
  palette: readonly string[];
  ink: Ink;
  width: number;
  height: number;
  compact?: boolean;
}) {
  const { labels, series } = data;
  const horizontal = config.type === "hbar";
  const stacked = config.type === "stacked";
  const m = compact
    ? { top: 10, right: 12, bottom: horizontal ? 26 : 44, left: horizontal ? 84 : 46 }
    : { top: 16, right: 20, bottom: horizontal ? 34 : 64, left: horizontal ? 132 : 62 };
  const pw = width - m.left - m.right;
  const ph = height - m.top - m.bottom;

  const [min, max] = extent(series, stacked, labels.length);
  const span = max - min || 1;
  /** Value → pixel along the value axis. */
  const val = (v: number) =>
    horizontal ? m.left + ((v - min) / span) * pw : m.top + ph - ((v - min) / span) * ph;
  const zero = val(0);
  const bandSize = (horizontal ? ph : pw) / labels.length;
  const bandStart = (i: number) => (horizontal ? m.top : m.left) + i * bandSize;
  const ticks = compact ? 3 : 4;
  const labelStep = Math.ceil(labels.length / (compact ? 8 : 20));
  const multi = series.length > 1;
  const groupWidth = Math.max(1, bandSize - (compact ? 2 : 4));
  const barWidth = stacked ? groupWidth : groupWidth / series.length;

  return (
    <div className="flex flex-col gap-1">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        style={{ maxWidth: compact ? undefined : 980 }}
        role="img"
        aria-label={series.map((s) => s.name).join(", ")}
      >
        {/* value gridlines + ticks */}
        {Array.from({ length: ticks + 1 }, (_, i) => {
          const v = min + (span * i) / ticks;
          const p = val(v);
          return horizontal ? (
            <g key={i}>
              <line x1={p} x2={p} y1={m.top} y2={m.top + ph} stroke={ink.grid} strokeWidth={1} />
              <text x={p} y={height - m.bottom + 14} textAnchor="middle" fontSize={10} fill={ink.muted}>
                {tickLabel(v)}
              </text>
            </g>
          ) : (
            <g key={i}>
              <line x1={m.left} x2={width - m.right} y1={p} y2={p} stroke={ink.grid} strokeWidth={1} />
              <text x={m.left - 6} y={p + 3} textAnchor="end" fontSize={10} fill={ink.muted}>
                {tickLabel(v)}
              </text>
            </g>
          );
        })}

        {/* zero baseline */}
        {horizontal ? (
          <line x1={zero} x2={zero} y1={m.top} y2={m.top + ph} stroke={ink.axis} strokeWidth={1.5} />
        ) : (
          <line x1={m.left} x2={width - m.right} y1={zero} y2={zero} stroke={ink.axis} strokeWidth={1.5} />
        )}

        {/* marks */}
        {config.type === "line" || config.type === "area" || config.type === "scatter"
          ? series.map((s, si) => {
              const color = palette[si % palette.length];
              const pts = s.values.map(
                (v, i) => [bandStart(i) + bandSize / 2, val(v)] as [number, number],
              );
              return (
                <g key={s.name}>
                  {config.type === "area" && (
                    <polygon
                      points={[
                        `${pts[0]?.[0] ?? m.left},${zero}`,
                        ...pts.map((p) => `${p[0]},${p[1]}`),
                        `${pts[pts.length - 1]?.[0] ?? m.left},${zero}`,
                      ].join(" ")}
                      fill={color}
                      fillOpacity={0.22}
                    />
                  )}
                  {config.type !== "scatter" && (
                    <polyline
                      points={pts.map((p) => `${p[0]},${p[1]}`).join(" ")}
                      fill="none"
                      stroke={color}
                      strokeWidth={2}
                      strokeLinejoin="round"
                    />
                  )}
                  {pts.map((p, i) => (
                    <circle key={i} cx={p[0]} cy={p[1]} r={config.type === "scatter" ? 3.5 : 2.5} fill={color}>
                      <title>{`${labels[i]} · ${s.name}: ${s.values[i].toLocaleString()}`}</title>
                    </circle>
                  ))}
                </g>
              );
            })
          : labels.map((label, i) => {
              let posAcc = 0;
              let negAcc = 0;
              return (
                <g key={i}>
                  {series.map((s, si) => {
                    const v = s.values[i] ?? 0;
                    const color = palette[si % palette.length];
                    let from: number;
                    let to: number;
                    if (stacked) {
                      const base = v >= 0 ? posAcc : negAcc;
                      const top = base + v;
                      if (v >= 0) posAcc = top;
                      else negAcc = top;
                      from = val(base);
                      to = val(top);
                    } else {
                      from = zero;
                      to = val(v);
                    }
                    const offset = stacked ? 0 : si * barWidth;
                    const cross = bandStart(i) + (compact ? 1 : 2) + offset;
                    const lo = Math.min(from, to);
                    const size = Math.max(1, Math.abs(to - from));
                    const thickness = Math.max(1, barWidth - (stacked ? 0 : 1));
                    return horizontal ? (
                      <rect key={s.name} x={lo} y={cross} width={size} height={thickness} rx={2} fill={color}>
                        <title>{`${label} · ${s.name}: ${v.toLocaleString()}`}</title>
                      </rect>
                    ) : (
                      <rect key={s.name} x={cross} y={lo} width={thickness} height={size} rx={2} fill={color}>
                        <title>{`${label} · ${s.name}: ${v.toLocaleString()}`}</title>
                      </rect>
                    );
                  })}
                </g>
              );
            })}

        {/* category labels */}
        {labels.map((label, i) => {
          if (i % labelStep !== 0) return null;
          const text = label.length > (compact ? 10 : 16) ? `${label.slice(0, compact ? 10 : 16)}…` : label;
          if (horizontal) {
            return (
              <text
                key={i}
                x={m.left - 6}
                y={bandStart(i) + bandSize / 2 + 3}
                textAnchor="end"
                fontSize={10}
                fill={ink.secondary}
              >
                {text}
              </text>
            );
          }
          const cx = bandStart(i) + bandSize / 2;
          const cy = height - m.bottom + 14;
          return (
            <text
              key={i}
              x={cx}
              y={cy}
              textAnchor="end"
              fontSize={10}
              fill={ink.secondary}
              transform={`rotate(-35 ${cx} ${cy})`}
            >
              {text}
            </text>
          );
        })}
      </svg>

      {multi && <Legend names={series.map((s) => s.name)} palette={palette} ink={ink} />}
    </div>
  );
}

function Legend({
  names,
  palette,
  ink,
}: {
  names: string[];
  palette: readonly string[];
  ink: Ink;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-[11px]">
      {names.map((n, i) => (
        <span key={n} className="flex items-center gap-1.5">
          <span
            className="inline-block size-2.5 rounded-sm"
            style={{ backgroundColor: palette[i % palette.length] }}
          />
          <span style={{ color: ink.secondary }}>{n}</span>
        </span>
      ))}
    </div>
  );
}

function PieChart({
  data,
  palette,
  ink,
  donut,
  compact,
}: {
  data: ChartData;
  palette: readonly string[];
  ink: Ink;
  donut: boolean;
  compact?: boolean;
}) {
  const values = data.series[0].values;
  const paired = data.labels
    .map((label, i) => ({ label, value: values[i] ?? 0 }))
    .filter((d) => d.value > 0)
    .sort((a, b) => b.value - a.value);

  // Fold beyond 7 slices into "Other" so hues never cycle.
  const head = paired.slice(0, 7);
  const restTotal = paired.slice(7).reduce((s, d) => s + d.value, 0);
  const slices = restTotal > 0 ? [...head, { label: "Other", value: restTotal }] : head;
  const total = slices.reduce((s, d) => s + d.value, 0) || 1;

  if (slices.length === 0) {
    return <div className="p-3 text-xs text-zinc-600">No positive values to chart.</div>;
  }

  const size = compact ? 180 : 280;
  const c = size / 2;
  const r = c - 10;
  const inner = donut ? r * 0.58 : 0;
  let acc = -Math.PI / 2;
  const arcs = slices.map((d, i) => {
    const a0 = acc;
    const a1 = acc + (d.value / total) * Math.PI * 2;
    acc = a1;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const p = (radius: number, a: number) => `${c + radius * Math.cos(a)} ${c + radius * Math.sin(a)}`;
    const path = donut
      ? `M ${p(r, a0)} A ${r} ${r} 0 ${large} 1 ${p(r, a1)} L ${p(inner, a1)} A ${inner} ${inner} 0 ${large} 0 ${p(inner, a0)} Z`
      : `M ${c} ${c} L ${p(r, a0)} A ${r} ${r} 0 ${large} 1 ${p(r, a1)} Z`;
    return { path, color: palette[i % palette.length], d, pct: (d.value / total) * 100 };
  });

  return (
    <div className="flex flex-wrap items-start gap-4">
      <svg viewBox={`0 0 ${size} ${size}`} width={size} role="img" aria-label={data.series[0].name}>
        {arcs.map((a, i) => (
          <path key={i} d={a.path} fill={a.color} stroke={ink.grid} strokeWidth={1.5}>
            <title>{`${a.d.label}: ${a.d.value.toLocaleString()} (${a.pct.toFixed(1)}%)`}</title>
          </path>
        ))}
        {donut && (
          <text x={c} y={c + 4} textAnchor="middle" fontSize={compact ? 12 : 15} fill={ink.primary}>
            {total.toLocaleString()}
          </text>
        )}
      </svg>
      <div className="flex flex-col gap-1 text-[11px]">
        {arcs.map((a, i) => (
          <div key={i} className="flex items-center gap-2">
            <span className="inline-block size-2.5 rounded-sm" style={{ backgroundColor: a.color }} />
            <span className="max-w-40 truncate" style={{ color: ink.primary }}>
              {a.d.label}
            </span>
            <span style={{ color: ink.muted }}>
              {a.d.value.toLocaleString()} ({a.pct.toFixed(1)}%)
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
