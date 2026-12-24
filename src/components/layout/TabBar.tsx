import { openQueryTab, useTabs } from "../../stores/tabs";

const KIND_ICONS: Record<string, string> = {
  welcome: "👋",
  query: "⌨",
  table: "▦",
  mongo: "🍃",
  redis: "⚡",
  designer: "🛠",
  erd: "🗺",
  history: "🕘",
  plan: "📉",
  definition: "📄",
  monitor: "📊",
  sync: "⇄",
  users: "👤",
  compare: "⚖",
  search: "🔍",
  overview: "📦",
};

export function TabBar() {
  const { tabs, activeId, setActive, close, open } = useTabs();

  return (
    <div className="flex h-9 shrink-0 items-end gap-0.5 overflow-x-auto border-b border-zinc-800 bg-zinc-950 px-1">
      {tabs.map((t) => (
        <div
          key={t.id}
          className={`group flex h-7 max-w-52 shrink-0 cursor-pointer items-center gap-1.5 rounded-t-md border border-b-0 px-2.5 text-xs ${
            t.id === activeId
              ? "border-zinc-700 bg-zinc-900 text-zinc-100"
              : "border-transparent bg-zinc-950 text-zinc-500 hover:bg-zinc-900/60"
          }`}
          onClick={() => setActive(t.id)}
          onAuxClick={(e) => {
            if (e.button === 1) close(t.id);
          }}
        >
          <span className="text-[11px]">{KIND_ICONS[t.kind] ?? "•"}</span>
          <span className="truncate">{t.title}</span>
          {t.kind !== "welcome" && (
            <button
              className="rounded px-0.5 text-zinc-600 opacity-0 hover:bg-zinc-700 hover:text-zinc-200 group-hover:opacity-100"
              onClick={(e) => {
                e.stopPropagation();
                close(t.id);
              }}
            >
              ✕
            </button>
          )}
        </div>
      ))}
      <button
        title="New SQL query tab (Ctrl+T)"
        className="ml-auto shrink-0 self-center rounded px-2 py-0.5 text-xs text-sky-400 hover:bg-zinc-800 hover:text-sky-300"
        onClick={() => openQueryTab()}
      >
        ⌨ New query
      </button>
      <button
        title="Query history"
        className="mr-1 shrink-0 self-center rounded px-2 py-0.5 text-xs text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
        onClick={() =>
          open({ id: "history", kind: "history", title: "History", profileId: null, payload: {} })
        }
      >
        🕘 History
      </button>
    </div>
  );
}
