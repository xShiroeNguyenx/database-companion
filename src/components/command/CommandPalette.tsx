import { useEffect, useMemo, useRef, useState } from "react";
import { useConnections } from "../../stores/connections";
import { favKey, useFavorites, type FavTable } from "../../stores/favorites";
import { useSchedules } from "../../stores/schedules";
import { useSettings } from "../../stores/settings";
import { useSqlLog } from "../../stores/sqlLog";
import { useTabs } from "../../stores/tabs";
import { useTree } from "../../stores/tree";
import type { NamespacePath } from "../../types/db";

interface Cmd {
  id: string;
  label: string;
  hint?: string;
  icon: string;
  /** When set, the row is a table and can be pinned/unpinned. */
  fav?: FavTable;
  run: () => void;
}

/** Ctrl+K launcher: jump to a table, tab, connection, or global action. */
export function CommandPalette({ onClose }: { onClose: () => void }) {
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const profiles = useConnections((s) => s.profiles);
  const states = useConnections((s) => s.states);
  const openDialog = useConnections((s) => s.openDialog);
  const tabs = useTabs((s) => s.tabs);
  const openTab = useTabs((s) => s.open);
  const setActive = useTabs((s) => s.setActive);
  const entities = useTree((s) => s.entities);
  const theme = useSettings((s) => s.theme);
  const updateSettings = useSettings((s) => s.update);
  const setSettingsOpen = useSettings((s) => s.setDialogOpen);
  const favorites = useFavorites((s) => s.items);
  const toggleFav = useFavorites((s) => s.toggle);
  const setSchedulesOpen = useSchedules((s) => s.setDialogOpen);

  useEffect(() => inputRef.current?.focus(), []);

  const openEntity = (profileId: string, ns: NamespacePath, name: string, kind: string) => {
    if (kind === "collection") {
      openTab({ kind: "mongo", title: name, profileId, payload: { entity: { namespace: ns, name } } });
    } else if (kind === "table" || kind === "view") {
      openTab({ kind: "table", title: name, profileId, payload: { entity: { namespace: ns, name } } });
    } else {
      openTab({
        kind: "definition",
        title: `DDL · ${name}`,
        profileId,
        payload: { entity: { namespace: ns, name }, objectKind: kind },
      });
    }
    onClose();
  };

  const iconFor = (kind: string) =>
    kind === "collection" ? "🍃" : kind === "view" ? "◫" : "▦";

  const commands = useMemo<Cmd[]>(() => {
    const favSet = new Set(favorites.map(favKey));

    // Pinned tables first (openable even if not currently cached).
    const favCmds: Cmd[] = favorites.map((f) => {
      const profile = profiles.find((p) => p.id === f.profileId);
      return {
        id: `fav:${favKey(f)}`,
        label: f.name,
        hint: `★ ${profile?.name ?? "(missing connection)"}`,
        icon: iconFor(f.kind),
        fav: f,
        run: () => openEntity(f.profileId, { database: f.db, schema: f.schema }, f.name, f.kind),
      };
    });

    // All cached tables/collections (deduped against favorites).
    const tableCmds: Cmd[] = [];
    for (const [key, list] of Object.entries(entities)) {
      const [profileId, db, schema] = key.split("|");
      const profile = profiles.find((p) => p.id === profileId);
      if (!profile) continue;
      const ns: NamespacePath = { database: db || null, schema: schema || null };
      for (const e of list) {
        const fav: FavTable = { profileId, db: db || null, schema: schema || null, name: e.name, kind: e.kind };
        if (favSet.has(favKey(fav))) continue;
        tableCmds.push({
          id: `tbl:${favKey(fav)}`,
          label: e.name,
          hint: [profile.name, db, schema].filter(Boolean).join(" · "),
          icon: iconFor(e.kind),
          fav,
          run: () => openEntity(profileId, ns, e.name, e.kind),
        });
      }
    }

    const tabCmds: Cmd[] = tabs.map((t) => ({
      id: `tab:${t.id}`,
      label: t.title,
      hint: "open tab",
      icon: "▤",
      run: () => {
        setActive(t.id);
        onClose();
      },
    }));

    const queryCmds: Cmd[] = profiles
      .filter((p) => states[p.id]?.connected)
      .map((p) => ({
        id: `nq:${p.id}`,
        label: "New query",
        hint: p.name,
        icon: "⌗",
        run: () => {
          openTab({ kind: "query", title: `Query · ${p.name}`, profileId: p.id, payload: { sql: "" } });
          onClose();
        },
      }));

    const actionCmds: Cmd[] = [
      {
        id: "act:settings",
        label: "Settings",
        hint: "preferences",
        icon: "⚙",
        run: () => {
          setSettingsOpen(true);
          onClose();
        },
      },
      {
        id: "act:newconn",
        label: "New connection",
        hint: "add a database",
        icon: "＋",
        run: () => {
          openDialog(null);
          onClose();
        },
      },
      {
        id: "act:sync",
        label: "Structure Sync",
        hint: "compare & sync schema",
        icon: "⇄",
        run: () => {
          openTab({ kind: "sync", title: "Structure Sync", profileId: null, payload: {} });
          onClose();
        },
      },
      {
        id: "act:sqllog",
        label: "Toggle SQL log",
        hint: "statements sent to servers",
        icon: "≡",
        run: () => {
          useSqlLog.getState().setOpen(!useSqlLog.getState().open);
          onClose();
        },
      },
      {
        id: "act:backups",
        label: "Scheduled backups",
        hint: "recurring dumps",
        icon: "⏱",
        run: () => {
          setSchedulesOpen(true);
          onClose();
        },
      },
      {
        id: "act:theme",
        label: `Switch to ${theme === "dark" ? "light" : "dark"} theme`,
        hint: "appearance",
        icon: "◐",
        run: () => {
          updateSettings({ theme: theme === "dark" ? "light" : "dark" });
          onClose();
        },
      },
    ];

    return [...favCmds, ...tableCmds, ...tabCmds, ...queryCmds, ...actionCmds];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [favorites, entities, profiles, states, tabs, theme]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      // No query: hide the (potentially huge) full table list; keep favorites + navigation.
      return commands.filter((c) => !c.id.startsWith("tbl:"));
    }
    return commands.filter(
      (c) => c.label.toLowerCase().includes(q) || (c.hint ?? "").toLowerCase().includes(q),
    );
  }, [commands, query]);

  useEffect(() => setSel(0), [query]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-idx="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSel((s) => Math.min(s + 1, filtered.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSel((s) => Math.max(s - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      filtered[sel]?.run();
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-start justify-center bg-black/50 pt-[12vh]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-[560px] max-w-[92vw] overflow-hidden rounded-lg border border-zinc-700 bg-zinc-900 shadow-2xl">
        <input
          ref={inputRef}
          className="w-full border-b border-zinc-800 bg-transparent px-4 py-3 text-sm text-zinc-100 outline-none placeholder:text-zinc-600"
          placeholder="Jump to a table, tab, connection, or action…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <div ref={listRef} className="max-h-[50vh] overflow-auto py-1">
          {filtered.length === 0 && (
            <div className="px-4 py-6 text-center text-xs text-zinc-600">No matches</div>
          )}
          {filtered.map((c, i) => (
            <div
              key={c.id}
              data-idx={i}
              className={`flex cursor-pointer items-center gap-3 px-4 py-1.5 text-sm ${
                i === sel ? "bg-sky-700 text-white" : "text-zinc-200"
              }`}
              onMouseEnter={() => setSel(i)}
              onMouseDown={(e) => {
                e.preventDefault();
                c.run();
              }}
            >
              <span className="w-4 shrink-0 text-center text-xs opacity-80">{c.icon}</span>
              <span className="min-w-0 flex-1 truncate">{c.label}</span>
              {c.hint && (
                <span className={`shrink-0 truncate text-[11px] ${i === sel ? "text-sky-100" : "text-zinc-500"}`}>
                  {c.hint}
                </span>
              )}
              {c.fav && (
                <button
                  className={`shrink-0 px-1 text-xs ${i === sel ? "text-sky-100 hover:text-white" : "text-zinc-600 hover:text-amber-400"}`}
                  title="Pin / unpin"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    toggleFav(c.fav!);
                  }}
                >
                  {c.hint?.startsWith("★") ? "★" : "☆"}
                </button>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
