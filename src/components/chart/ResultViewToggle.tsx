import type { ReactNode } from "react";

export type ResultView = "table" | "chart" | "dashboard";

const VIEWS: { key: ResultView; label: string }[] = [
  { key: "table", label: "▤ Table" },
  { key: "chart", label: "📊 Chart" },
  { key: "dashboard", label: "▦ Dashboard" },
];

/** Table / Chart / Dashboard switcher, shared by the query and table tabs. */
export function ResultViewToggle({
  view,
  onChange,
  children,
}: {
  view: ResultView;
  onChange: (v: ResultView) => void;
  /** Shown after the switcher. */
  children?: ReactNode;
}) {
  return (
    <div className="flex shrink-0 items-center gap-1 border-b border-zinc-800 bg-zinc-950/60 px-2 py-0.5">
      {VIEWS.map((v) => (
        <button
          key={v.key}
          className={`rounded px-2 py-0.5 text-[11px] ${
            view === v.key ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:bg-zinc-800/60"
          }`}
          onClick={() => onChange(v.key)}
        >
          {v.label}
        </button>
      ))}
      {children}
    </div>
  );
}
