import { useState } from "react";
import { confirmAction, useKeyHint } from "../../stores/settings";
import { useConnections } from "../../stores/connections";
import { useTransactions } from "../../stores/transactions";
import { EnvBadge } from "../EnvBadge";
import { openQueryTab, useTabs, type Tab } from "../../stores/tabs";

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

/** Environment, read-only and uncommitted marks of a tab. */
function TabMarks({ tab }: { tab: Tab }) {
  const profile = useConnections((s) => s.profiles.find((p) => p.id === tab.profileId));
  const pending = useTransactions((s) => {
    const tx = s.byTab[tab.id];
    return tx?.open ? tx.changes : 0;
  });
  return (
    <>
      {pending > 0 && (
        <span className="text-amber-400" title={`${pending} statement(s) not committed yet`}>
          ●
        </span>
      )}
      {profile && <EnvBadge profile={profile} />}
    </>
  );
}

export function TabBar() {
  const { tabs, activeId, setActive, close, closeMany, rename, open } = useTabs();
  const [menu, setMenu] = useState<{ x: number; y: number; tab: Tab } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const newKeys = useKeyHint("newQuery");
  const closeKeys = useKeyHint("closeTab");

  const closeAll = async (list: Tab[]) => {
    const ids = list.filter((t) => t.kind !== "welcome").map((t) => t.id);
    if (ids.length === 0) return;
    if (ids.length > 1 && !(await confirmAction(`Close ${ids.length} tabs? Unsaved edits and query text in them are lost.`)))
      return;
    closeMany(ids);
  };

  const at = menu ? tabs.findIndex((t) => t.id === menu.tab.id) : -1;
  const closable = (list: Tab[]) => list.some((t) => t.kind !== "welcome");
  const others = tabs.filter((_, i) => i !== at);
  const right = tabs.slice(at + 1);
  const left = tabs.slice(0, Math.max(at, 0));
  const items = menu
    ? [
        { label: "Rename…", off: menu.tab.kind === "welcome", run: () => setRenaming(menu.tab.id) },
        { label: `Close${closeKeys}`, off: menu.tab.kind === "welcome", run: () => close(menu.tab.id) },
        { label: "Close others", off: !closable(others), run: () => void closeAll(others) },
        { label: "Close to the right", off: !closable(right), run: () => void closeAll(right) },
        { label: "Close to the left", off: !closable(left), run: () => void closeAll(left) },
        { label: "Close all", off: !closable(tabs), run: () => void closeAll(tabs) },
      ]
    : [];

  return (
    <div className="flex h-9 shrink-0 items-end gap-0.5 overflow-x-auto border-b border-zinc-800 bg-zinc-950 px-1">
      {tabs.map((t) => (
        <div
          key={t.id}
          className={`group flex h-7 max-w-64 shrink-0 cursor-pointer items-center gap-1.5 rounded-t-md border border-b-0 px-2.5 text-xs ${
            t.id === activeId
              ? "border-zinc-700 bg-zinc-900 text-zinc-100"
              : "border-transparent bg-zinc-950 text-zinc-500 hover:bg-zinc-900/60"
          }`}
          title={t.title}
          onClick={() => setActive(t.id)}
          onDoubleClick={() => t.kind !== "welcome" && setRenaming(t.id)}
          onContextMenu={(e) => {
            e.preventDefault();
            setMenu({ x: e.clientX, y: e.clientY, tab: t });
          }}
          onAuxClick={(e) => {
            if (e.button === 1) close(t.id);
          }}
        >
          <span className="text-[11px]">{KIND_ICONS[t.kind] ?? "•"}</span>
          {renaming === t.id ? (
            <input
              className="w-36 rounded border border-sky-600 bg-zinc-950 px-1 text-xs text-zinc-100 outline-none"
              autoFocus
              aria-label="Tab name"
              defaultValue={t.title}
              onFocus={(e) => e.target.select()}
              onDoubleClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
                if (e.key === "Escape") {
                  e.currentTarget.value = t.title;
                  e.currentTarget.blur();
                }
              }}
              onBlur={(e) => {
                const title = e.target.value.trim();
                if (title && title !== t.title) rename(t.id, title);
                setRenaming(null);
              }}
            />
          ) : (
            <span className="truncate">{t.title}</span>
          )}
          <TabMarks tab={t} />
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
        title={`New SQL query tab${newKeys}`}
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
      {menu && (
        <>
          <div
            className="fixed inset-0 z-40"
            onMouseDown={() => setMenu(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenu(null);
            }}
          />
          <div
            className="fixed z-50 min-w-40 rounded border border-zinc-700 bg-zinc-900 py-1 shadow-xl"
            style={{ left: Math.min(menu.x, window.innerWidth - 180), top: menu.y }}
          >
            {items.map((it) => (
              <button
                key={it.label}
                disabled={it.off}
                className="block w-full px-3 py-1 text-left text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
                onClick={() => {
                  setMenu(null);
                  it.run();
                }}
              >
                {it.label}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
