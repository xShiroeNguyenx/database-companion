import { useEffect, useState } from "react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ipc } from "../../lib/ipc";
import { comboOf, keysOf, type ShortcutId } from "../../lib/shortcuts";
import { pingDue, pingIntervalMs } from "../../lib/connAdmin";
import { DEFAULT_DUMP } from "../../lib/transferOptions";
import { useConnections } from "../../stores/connections";
import { usePlugins } from "../../stores/plugins";
import { useSchedules } from "../../stores/schedules";
import { useSettings } from "../../stores/settings";
import { openQueryTab, useTabs, type Tab } from "../../stores/tabs";
import { useTree } from "../../stores/tree";
import { errorMessage, type ConnectionProfile } from "../../types/db";
import { EnvBadge } from "../EnvBadge";
import { ErrorBoundary } from "../ErrorBoundary";
import { btnPrimary, inputCls } from "../ui";
import { CommandPalette } from "../command/CommandPalette";
import { SchedulesDialog } from "../settings/SchedulesDialog";
import { CompareTab } from "../tabs/CompareTab";
import { ConnectionDialog } from "../connections/ConnectionDialog";
import { SchemaTree } from "../tree/SchemaTree";
import { DataTab } from "../tabs/DataTab";
import { DefinitionTab } from "../tabs/DefinitionTab";
import { DesignerTab } from "../tabs/DesignerTab";
import { ErdTab } from "../tabs/ErdTab";
import { HistoryTab } from "../tabs/HistoryTab";
import { MonitorTab } from "../tabs/MonitorTab";
import { MongoTab } from "../tabs/MongoTab";
import { PlanTab } from "../tabs/PlanTab";
import { QueryTab } from "../tabs/QueryTab";
import { RedisTab } from "../tabs/RedisTab";
import { SyncTab } from "../tabs/SyncTab";
import { UsersTab } from "../tabs/UsersTab";
import { OverviewTab } from "../tabs/OverviewTab";
import { SearchTab } from "../tabs/SearchTab";
import { confirmQuit, useTransactions } from "../../stores/transactions";
import { ConfirmDialog } from "../ConfirmDialog";
import { GuardDialog } from "../GuardDialog";
import { useAiKeys } from "../../stores/aiKeys";
import { useSqlLog } from "../../stores/sqlLog";
import { SqlLogPanel } from "./SqlLogPanel";
import { StatusBar } from "./StatusBar";
import { TabBar } from "./TabBar";

const separatorCls =
  "bg-zinc-800 transition-colors data-[separator=hover]:bg-sky-600 data-[separator=active]:bg-sky-500";

/** A restored tab whose connection isn't live yet: offer an inline reconnect
 * instead of firing queries against a dead connection on startup. */
function ReconnectGate({ profile }: { profile: ConnectionProfile }) {
  const connect = useConnections((s) => s.connect);
  const loadNamespaces = useTree((s) => s.loadNamespaces);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needPw, setNeedPw] = useState(false);
  const [pw, setPw] = useState("");

  const doConnect = async (password?: string) => {
    setBusy(true);
    setError(null);
    try {
      await connect(profile.id, password || undefined);
      void loadNamespaces(profile.id).catch(() => {});
    } catch (e) {
      const msg = errorMessage(e);
      if (profile.engine !== "sqlite" && /password|auth|denied|SCRAM|NOAUTH/i.test(msg)) {
        setNeedPw(true);
      } else {
        setError(msg);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-zinc-400">
      <div className="text-2xl">🔌</div>
      <div className="flex items-center gap-2 text-sm text-zinc-300">
        <span className="size-2 rounded-full" style={{ backgroundColor: profile.color || "#64748b" }} />
        {profile.name} is not connected
        <EnvBadge profile={profile} />
      </div>
      {needPw ? (
        <div className="flex items-center gap-2">
          <input
            className={`${inputCls} w-56`}
            type="password"
            autoFocus
            placeholder="Password"
            value={pw}
            onChange={(e) => setPw(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void doConnect(pw)}
          />
          <button className={btnPrimary} disabled={busy} onClick={() => void doConnect(pw)}>
            {busy ? "Connecting…" : "Connect"}
          </button>
        </div>
      ) : (
        <button className={btnPrimary} disabled={busy} onClick={() => void doConnect()}>
          {busy ? "Connecting…" : "Reconnect"}
        </button>
      )}
      {error && (
        <div className="max-w-md whitespace-pre-wrap rounded border border-red-900 bg-red-950/50 px-3 py-2 text-center font-mono text-[11px] text-red-300">
          {error}
        </div>
      )}
    </div>
  );
}

function TabContent({ tab }: { tab: Tab }) {
  const needsConn = tab.profileId != null && tab.kind !== "welcome" && tab.kind !== "history";
  const profile = useConnections((s) => s.profiles.find((p) => p.id === tab.profileId));
  const connected = useConnections((s) =>
    tab.profileId ? (s.states[tab.profileId]?.connected ?? false) : false,
  );
  if (needsConn && profile && !connected) {
    return <ReconnectGate profile={profile} />;
  }
  switch (tab.kind) {
    case "query":
      return <QueryTab tab={tab} />;
    case "table":
      return <DataTab tab={tab} />;
    case "mongo":
      return <MongoTab tab={tab} />;
    case "redis":
      return <RedisTab tab={tab} />;
    case "designer":
      return <DesignerTab tab={tab} />;
    case "definition":
      return <DefinitionTab tab={tab} />;
    case "monitor":
      return <MonitorTab tab={tab} />;
    case "plan":
      return <PlanTab tab={tab} />;
    case "erd":
      return <ErdTab tab={tab} />;
    case "sync":
      return <SyncTab />;
    case "compare":
      return <CompareTab tab={tab} />;
    case "users":
      return <UsersTab tab={tab} />;
    case "history":
      return <HistoryTab />;
    case "search":
      return <SearchTab tab={tab} />;
    case "overview":
      return <OverviewTab tab={tab} />;
    default:
      return <Welcome />;
  }
}

function Welcome() {
  const openDialog = useConnections((s) => s.openDialog);
  const newKeys = useSettings((s) => keysOf(s.shortcuts, "newQuery"));
  const paletteKeys = useSettings((s) => keysOf(s.shortcuts, "palette"));
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 text-zinc-500">
      <div className="text-3xl">🗄️</div>
      <div className="text-lg font-medium text-zinc-300">Database Companion</div>
      <p className="max-w-sm text-center text-xs leading-5">
        Connect to MySQL/MariaDB, PostgreSQL, SQLite, MongoDB or Redis. Create a connection in the
        sidebar, then double-click a table to browse it, or open a SQL editor to write queries —
        right-click a connection for the designer, ERD, monitor and more.
      </p>
      <div className="mt-2 flex gap-2">
        <button
          className="rounded bg-sky-700 px-4 py-1.5 text-xs font-medium text-white hover:bg-sky-600"
          onClick={() => openDialog(null)}
        >
          + New connection
        </button>
        <button
          className="rounded bg-zinc-800 px-4 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700"
          onClick={() => openQueryTab()}
          title={newKeys}
        >
          ⌨ New query
        </button>
      </div>
      <p className="mt-1 text-[11px] text-zinc-600">
        {[newKeys && `${newKeys} new query`, paletteKeys && `${paletteKeys} command palette`]
          .filter(Boolean)
          .join(" · ")}
      </p>
    </div>
  );
}

export function AppShell() {
  const refresh = useConnections((s) => s.refresh);
  const editing = useConnections((s) => s.editing);
  const dialogOpen = useConnections((s) => s.dialogOpen);
  const { tabs, activeId } = useTabs();
  const theme = useSettings((s) => s.theme);
  const schedulesOpen = useSchedules((s) => s.dialogOpen);
  const setSchedulesOpen = useSchedules((s) => s.setDialogOpen);
  const [showPalette, setShowPalette] = useState(false);
  const logOpen = useSqlLog((s) => s.open);

  useEffect(() => {
    void refresh();
    // Plugins contribute snippets, menu commands and cell formatters.
    void usePlugins.getState().reload();
  }, [refresh]);

  // Reflect the active theme on <html> so CSS variables can switch.
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // App-wide shortcuts, read at press time so changed keys work at once.
  // Capturing lets them win over the editor's own bindings.
  useEffect(() => {
    const actions: Partial<Record<ShortcutId, () => void>> = {
      palette: () => setShowPalette((v) => !v),
      closeTab: () => {
        const { activeId: active, close } = useTabs.getState();
        if (active && active !== "welcome") close(active);
      },
      newQuery: () => openQueryTab(),
      nextTab: () => useTabs.getState().step(1),
      prevTab: () => useTabs.getState().step(-1),
      sqlLog: () => {
        const log = useSqlLog.getState();
        log.setOpen(!log.open);
      },
    };
    const handler = (e: KeyboardEvent) => {
      const combo = comboOf(e);
      // The settings page records key presses itself.
      if (!combo || (e.target as HTMLElement | null)?.closest?.("[data-records-keys]")) return;
      const custom = useSettings.getState().shortcuts;
      for (const [id, run] of Object.entries(actions)) {
        if (keysOf(custom, id as ShortcutId) !== combo) continue;
        e.preventDefault();
        e.stopPropagation();
        run();
        return;
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, []);

  // Scheduled backups: every minute, run any due dump whose connection is live.
  // Dumps run only while the app is open (documented in the dialog).
  useEffect(() => {
    const timer = setInterval(() => {
      const sched = useSchedules.getState();
      const cs = useConnections.getState();
      for (const s of sched.items) {
        if (!s.enabled) continue;
        const due = !s.lastRun || Date.now() - s.lastRun >= s.intervalMinutes * 60_000;
        if (!due || !cs.states[s.profileId]?.connected) continue;
        const at = Date.now();
        sched.markRun(s.id, "running…", at); // reserve the slot before awaiting
        const ts = new Date(at).toISOString().replace(/[:.]/g, "-");
        const safe = s.name.replace(/[^\w.-]/g, "_");
        // The command only starts the job: the outcome arrives on the
        // progress channel, so the schedule records it from there.
        ipc
          .dumpDatabase(
            s.profileId,
            s.namespace,
            `${s.dir}/${safe}-${ts}.sql`,
            { ...DEFAULT_DUMP, tables: null },
            (e) => {
              if (e.kind === "done") sched.markRun(s.id, e.note ? `ok (${e.note})` : "ok", at);
              if (e.kind === "error") sched.markRun(s.id, `error: ${e.message}`, at);
            },
          )
          .catch((e) => sched.markRun(s.id, `error: ${errorMessage(e)}`, at));
      }
    }, 60_000);
    return () => clearInterval(timer);
  }, []);

  // Health ping: each connected profile is pinged on its own interval
  // (ping_secs, 0 = off); this also keeps idle server connections alive. A
  // dropped server flips the tree dot to disconnected with an error.
  useEffect(() => {
    const lastPing = new Map<string, number>();
    const inFlight = new Set<string>();
    const timer = setInterval(() => {
      const cs = useConnections.getState();
      const now = Date.now();
      for (const [id, st] of Object.entries(cs.states)) {
        if (!st.connected) {
          lastPing.delete(id);
          continue;
        }
        const interval = pingIntervalMs(cs.profiles.find((p) => p.id === id));
        // The first tick after connecting starts the clock instead of pinging.
        if (!lastPing.has(id)) lastPing.set(id, now);
        if (inFlight.has(id) || !pingDue(lastPing.get(id), now, interval)) continue;
        lastPing.set(id, now);
        inFlight.add(id);
        ipc
          .pingConnection(id)
          .then((ok) => {
            if (!ok) useConnections.getState().markDisconnected(id, "connection lost (ping failed)");
          })
          .catch((e) => useConnections.getState().markDisconnected(id, `connection lost: ${errorMessage(e)}`))
          .finally(() => inFlight.delete(id));
      }
    }, 5_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => void useAiKeys.getState().init(), []);

  // Only while something would be lost: a listener makes closing wait for it.
  const uncommitted = useTransactions((s) => Object.values(s.byTab).some((t) => t.open && t.changes > 0));
  useEffect(() => {
    if (!uncommitted) return;
    const listening = getCurrentWindow().onCloseRequested(async (e) => {
      if (!(await confirmQuit())) e.preventDefault();
    });
    return () => void listening.then((stop) => stop());
  }, [uncommitted]);

  return (
    <div className="flex h-full flex-col bg-zinc-900 text-zinc-200">
      <TabBar />
      <Group orientation="vertical" className="min-h-0 flex-1">
        <Panel id="workspace" minSize="30%">
          <Group orientation="horizontal" className="h-full">
            <Panel id="sidebar" defaultSize="20%" minSize="170px" className="bg-zinc-950/60">
              <SchemaTree />
            </Panel>
            <Separator className={`w-px ${separatorCls}`} />
            <Panel id="main" minSize="40%">
              {tabs.map((t) => (
                <div key={t.id} className={`h-full ${t.id === activeId ? "" : "hidden"}`}>
                  <ErrorBoundary label={t.title}>
                    <TabContent tab={t} />
                  </ErrorBoundary>
                </div>
              ))}
            </Panel>
          </Group>
        </Panel>
        {logOpen && (
          <>
            <Separator className={`h-px ${separatorCls}`} />
            <Panel id="sql-log" defaultSize="28%" minSize="90px">
              <ErrorBoundary label="SQL log">
                <SqlLogPanel />
              </ErrorBoundary>
            </Panel>
          </>
        )}
      </Group>
      <StatusBar />
      <ConnectionDialog key={`${dialogOpen}-${editing?.id ?? "new"}`} />
      {showPalette && <CommandPalette onClose={() => setShowPalette(false)} />}
      {schedulesOpen && <SchedulesDialog onClose={() => setSchedulesOpen(false)} />}
      <GuardDialog />
      <ConfirmDialog />
    </div>
  );
}
