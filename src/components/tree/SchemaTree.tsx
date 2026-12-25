import { useMemo, useState } from "react";
import { open as openFile } from "@tauri-apps/plugin-dialog";
import { attachAliasError, folderCount, folderTree, hiddenMatcher, hiddenPatterns, type FolderNode } from "../../lib/connAdmin";
import { ConnectionInfoDialog, FlushDialog } from "./AdminDialogs";
import { ipc } from "../../lib/ipc";
import { useConnections } from "../../stores/connections";
import { pluginCommands, renderCommandSql } from "../../stores/plugins";
import { confirmAction } from "../../stores/settings";
import { confirmDisconnect } from "../../stores/transactions";
import { EnvBadge } from "../EnvBadge";
import { useTabs } from "../../stores/tabs";
import { nsKey, useTree } from "../../stores/tree";
import type { ConnectionProfile, Entity, Namespace, NamespacePath } from "../../types/db";
import { errorMessage } from "../../types/db";
import { btn, btnDanger, btnPrimary, inputCls, Modal } from "../ui";
import { DumpDialog } from "../transfer/DumpDialog";
import { RestoreDialog } from "../transfer/RestoreDialog";
import { TransferDialog } from "../transfer/TransferDialog";
import { objectTemplate, templateKinds, type RoutineKind } from "../../lib/dbObjects";
import { CreateDatabaseDialog, RunRoutineDialog } from "./ObjectDialogs";
import { bulkOpsFor, formatBytes, maintenanceOps, statementTemplate, type StatementKind } from "../../lib/dbTools";
import { DROP_KINDS, droppableNamespace } from "../../lib/dropObjects";
import { CopyTableDialog } from "./CopyTableDialog";
import { DropNamespaceDialog, DropObjectDialog, DropTablesDialog } from "./DropDialogs";
import { MaintenanceDialog } from "./MaintenanceDialog";
import { BulkEditDialog } from "./BulkEditDialog";
import { GenerateDataDialog } from "./GenerateDataDialog";

interface MenuItem {
  label: string;
  danger?: boolean;
  action?: () => void;
  /** A group: opens in place instead of running something. */
  items?: MenuItem[];
}

interface MenuState {
  x: number;
  y: number;
  items: MenuItem[];
}

interface PasswordPromptState {
  profile: ConnectionProfile;
}

interface OpDialog {
  title: string;
  statements: string[];
  run: () => Promise<void>;
}

interface NamePrompt {
  title: string;
  initial: string;
  submit: (name: string) => void;
}

/** Folder grouping by entity kind, in display order. */
const KIND_GROUPS: { kind: string; label: string; icon: string }[] = [
  { kind: "table", label: "Tables", icon: "▦" },
  { kind: "view", label: "Views", icon: "👁" },
  { kind: "collection", label: "Collections", icon: "📄" },
  { kind: "procedure", label: "Procedures", icon: "⚙" },
  { kind: "function", label: "Functions", icon: "ƒ" },
  { kind: "trigger", label: "Triggers", icon: "⚡" },
  { kind: "event", label: "Events", icon: "⏱" },
];

const kindIcon = (kind: string) =>
  KIND_GROUPS.find((g) => g.kind === kind)?.icon ?? "•";

export function SchemaTree() {
  const { profiles, states, connect, disconnect, openDialog, remove, refresh, save } = useConnections();
  const tree = useTree();
  const tabs = useTabs();
  const [menu, setMenuState] = useState<MenuState | null>(null);
  const [menuGroup, setMenuGroup] = useState<string | null>(null);
  const setMenu = (m: MenuState | null) => {
    setMenuState(m);
    setMenuGroup(null);
  };
  const [pwPrompt, setPwPrompt] = useState<PasswordPromptState | null>(null);
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [opDialog, setOpDialog] = useState<OpDialog | null>(null);
  const [namePrompt, setNamePrompt] = useState<NamePrompt | null>(null);
  const [nameValue, setNameValue] = useState("");
  const [info, setInfo] = useState<{ name: string; data: Record<string, unknown> } | null>(null);
  const [dumpFor, setDumpFor] = useState<{ profileId: string; namespace: NamespacePath; label: string } | null>(null);
  const [restoreFor, setRestoreFor] = useState<{ profileId: string; label: string } | null>(null);
  const [transferFor, setTransferFor] = useState<{
    init: { profileId: string; namespace: NamespacePath } | null;
  } | null>(null);
  const [routineFor, setRoutineFor] = useState<{
    profile: ConnectionProfile;
    namespace: NamespacePath;
    name: string;
    kind: RoutineKind;
  } | null>(null);
  const [createDbFor, setCreateDbFor] = useState<ConnectionProfile | null>(null);
  const [genFor, setGenFor] = useState<{ profile: ConnectionProfile; namespace: NamespacePath; table: string } | null>(
    null,
  );
  const [bulkFor, setBulkFor] = useState<{ profile: ConnectionProfile; namespace: NamespacePath } | null>(null);
  const [maintainFor, setMaintainFor] = useState<{ profile: ConnectionProfile; namespace: NamespacePath } | null>(null);
  const [copyFor, setCopyFor] = useState<{ profile: ConnectionProfile; namespace: NamespacePath; table: string } | null>(
    null,
  );
  const [dropFor, setDropFor] = useState<
    | { profile: ConnectionProfile; namespace: NamespacePath; what: "object"; entity: Entity }
    | { profile: ConnectionProfile; namespace: NamespacePath; what: "tables" }
    | { profile: ConnectionProfile; namespace: NamespacePath; what: "namespace"; name: string }
    | null
  >(null);
  const [flushFor, setFlushFor] = useState<ConnectionProfile | null>(null);
  const [infoFor, setInfoFor] = useState<ConnectionProfile | null>(null);
  /** Profiles whose hidden databases are shown anyway. */
  const [showHidden, setShowHidden] = useState<Set<string>>(new Set());
  const folders = useMemo(() => folderTree(profiles), [profiles]);

  const showError = (e: unknown) => {
    setToast(errorMessage(e));
    setTimeout(() => setToast(null), 6000);
  };

  const ensureConnected = async (p: ConnectionProfile, password?: string) => {
    if (states[p.id]?.connected) return true;
    setBusy(p.id);
    try {
      await connect(p.id, password);
      await tree.loadNamespaces(p.id);
      tree.toggle(`p:${p.id}`);
      return true;
    } catch (e) {
      const msg = errorMessage(e);
      if (p.engine !== "sqlite" && /password|auth|denied|SCRAM|NOAUTH/i.test(msg)) {
        setPwPrompt({ profile: p });
      } else {
        showError(e);
      }
      return false;
    } finally {
      setBusy(null);
    }
  };

  const toggleProfile = async (p: ConnectionProfile) => {
    const key = `p:${p.id}`;
    if (!states[p.id]?.connected) {
      await ensureConnected(p);
      return;
    }
    if (!tree.namespaces[p.id]) {
      try {
        await tree.loadNamespaces(p.id);
      } catch (e) {
        showError(e);
        return;
      }
    }
    tree.toggle(key);
  };

  const toggleNamespace = async (p: ConnectionProfile, ns: NamespacePath, key: string) => {
    if (p.engine === "redis") {
      tabs.open({
        kind: "redis",
        title: `${p.name} · db${ns.database}`,
        profileId: p.id,
        payload: { redisDb: Number(ns.database ?? 0) },
      });
      return;
    }
    if (!tree.entities[nsKey(p.id, ns)]) {
      try {
        await tree.loadEntities(p.id, ns);
      } catch (e) {
        showError(e);
        return;
      }
      void tree.loadSizes(p.id, p.engine, ns);
    }
    tree.toggle(key);
  };

  const openEntity = (p: ConnectionProfile, ns: NamespacePath, entity: Entity) => {
    if (entity.kind === "collection") {
      tabs.open({
        kind: "mongo",
        title: entity.name,
        profileId: p.id,
        payload: { entity: { namespace: ns, name: entity.name } },
      });
    } else if (entity.kind === "table" || entity.kind === "view") {
      tabs.open({
        kind: "table",
        title: entity.name,
        profileId: p.id,
        payload: { entity: { namespace: ns, name: entity.name } },
      });
    } else {
      // Routines / triggers / events have no rows — show their DDL.
      openDefinition(p, ns, entity);
    }
  };

  const openDefinition = (p: ConnectionProfile, ns: NamespacePath, entity: Entity) => {
    tabs.open({
      kind: "definition",
      title: `DDL · ${entity.name}`,
      profileId: p.id,
      payload: { entity: { namespace: ns, name: entity.name }, objectKind: entity.kind },
    });
  };

  const newQuery = (p: ConnectionProfile, ns?: NamespacePath) => {
    tabs.open({
      kind: "query",
      title: `Query · ${p.name}`,
      profileId: p.id,
      payload: { sql: "", namespace: ns },
    });
  };

  /** Save a changed profile and, when it is open, connect again so the change applies. */
  const saveAndReconnect = async (next: ConnectionProfile) => {
    if (!(await confirmDisconnect(next.id))) return;
    await save(next);
    if (!states[next.id]?.connected) return;
    setBusy(next.id);
    try {
      await disconnect(next.id);
      tree.clearProfile(next.id);
      await connect(next.id);
      await tree.loadNamespaces(next.id);
    } finally {
      setBusy(null);
    }
  };

  const attachDatabase = async (p: ConnectionProfile) => {
    const picked = await openFile({
      filters: [
        { name: "SQLite", extensions: ["db", "sqlite", "sqlite3", "db3"] },
        { name: "All files", extensions: ["*"] },
      ],
    });
    if (typeof picked !== "string") return;
    const others = (p.sqlite_attach ?? []).map((a) => a.alias);
    const base = (picked.split(/[\\/]/).pop() ?? "db").replace(/\.[^.]*$/, "").replace(/[^A-Za-z0-9_]/g, "_");
    let initial = /^[A-Za-z_]/.test(base) ? base : `db_${base}`;
    for (let n = 2; attachAliasError(initial, others); n++) initial = `${base.replace(/^[^A-Za-z_]/, "db_")}_${n}`;
    setNameValue("");
    setNamePrompt({
      title: "Alias for the attached database",
      initial,
      submit: (alias) => {
        const err = attachAliasError(alias, others);
        if (err) {
          showError(`Alias "${alias}": ${err}`);
          return;
        }
        const next = { ...p, sqlite_attach: [...(p.sqlite_attach ?? []), { alias, path: picked }] };
        saveAndReconnect(next).catch(showError);
      },
    });
  };

  const detachDatabase = async (p: ConnectionProfile, alias: string) => {
    if (!(await confirmAction(`Detach "${alias}" from ${p.name}? The file itself is not touched.`))) return;
    const next = {
      ...p,
      sqlite_attach: (p.sqlite_attach ?? []).filter((a) => a.alias.toLowerCase() !== alias.toLowerCase()),
    };
    saveAndReconnect(next).catch(showError);
  };

  // Run a table op via preview-then-confirm.
  const tableOp = async (
    p: ConnectionProfile,
    ns: NamespacePath,
    entity: Entity,
    op: string,
    arg: string,
  ) => {
    try {
      const entityPath = { namespace: ns, name: entity.name };
      const statements = await ipc.tableOpsPreview(p.id, entityPath, op, arg);
      setOpDialog({
        title: `${op} · ${entity.name}`,
        statements,
        run: async () => {
          await ipc.applyDdl(p.id, statements);
          await tree.loadEntities(p.id, ns);
        },
      });
    } catch (e) {
      showError(e);
    }
  };

  const showInfo = async (p: ConnectionProfile, ns: NamespacePath, entity: Entity) => {
    try {
      const data = await ipc.tableInfo(p.id, { namespace: ns, name: entity.name });
      setInfo({ name: entity.name, data });
    } catch (e) {
      showError(e);
    }
  };

  const openMonitor = (p: ConnectionProfile) =>
    tabs.open({
      kind: "monitor",
      title: `Monitor · ${p.name}`,
      profileId: p.id,
      payload: {},
    });

  const openUsers = (p: ConnectionProfile) =>
    tabs.open({
      kind: "users",
      title: `Users · ${p.name}`,
      profileId: p.id,
      payload: {},
    });

  const profileMenu = (e: React.MouseEvent, p: ConnectionProfile) => {
    e.preventDefault();
    const connected = states[p.id]?.connected;
    const sqlServer = p.engine === "mysql" || p.engine === "mariadb" || p.engine === "postgres";
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        ...(connected
          ? [
              { label: "New query", action: () => newQuery(p) },
              ...(sqlServer
                ? [
                    { label: "Server monitor", action: () => openMonitor(p) },
                    { label: "User management", action: () => openUsers(p) },
                    { label: "Create database…", action: () => setCreateDbFor(p) },
                  ]
                : []),
              ...(p.engine === "mysql" || p.engine === "mariadb"
                ? [{ label: "Flush…", action: () => setFlushFor(p) }]
                : []),
              ...(p.engine !== "mongodb" && p.engine !== "redis"
                ? [{ label: "Connection info…", action: () => setInfoFor(p) }]
                : []),
              ...(p.engine === "sqlite"
                ? [{ label: "Attach database…", action: () => void attachDatabase(p).catch(showError) }]
                : []),
              ...(hiddenPatterns(p.hidden_databases).length
                ? [
                    {
                      label: showHidden.has(p.id) ? "Hide hidden databases" : "Show hidden databases",
                      action: () =>
                        setShowHidden((s) => {
                          const n = new Set(s);
                          if (n.has(p.id)) n.delete(p.id);
                          else n.add(p.id);
                          return n;
                        }),
                    },
                  ]
                : []),
              ...(p.engine !== "mongodb" && p.engine !== "redis"
                ? [
                    {
                      label: "Run SQL file…",
                      action: () => setRestoreFor({ profileId: p.id, label: p.name }),
                    },
                    { label: "Data transfer…", action: () => setTransferFor({ init: null }) },
                  ]
                : []),
              {
                label: "Refresh",
                action: () => {
                  tree.clearProfile(p.id);
                  void tree.loadNamespaces(p.id);
                },
              },
              { label: "Disconnect", action: async () => {
                if (await confirmDisconnect(p.id)) await disconnect(p.id);
              } },
              ...pluginItems("connection", p),
            ]
          : [{ label: "Connect", action: () => void ensureConnected(p) }]),
        { label: "Edit connection", action: () => openDialog(p) },
        {
          label: "Delete connection",
          danger: true,
          action: async () => {
            if ((await confirmDisconnect(p.id)) && (await confirmAction(`Delete connection "${p.name}"?`))) void remove(p.id);
          },
        },
      ],
    });
  };

  const namespaceMenu = (e: React.MouseEvent, p: ConnectionProfile, ns: NamespacePath) => {
    e.preventDefault();
    const caps = states[p.id]?.caps;
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        ...(caps?.sql ? [{ label: "New query", action: () => newQuery(p, ns) }] : []),
        ...(caps?.ddl
          ? [
              {
                label: "New table (designer)",
                action: () =>
                  tabs.open({
                    kind: "designer",
                    title: "New table",
                    profileId: p.id,
                    payload: { namespace: ns, tableDef: null },
                  }),
              },
            ]
          : []),
        // Starting points for other objects, opened in a query tab to edit and run.
        ...(caps?.sql && templateKinds(p.engine).length > 0
          ? [
              {
                label: "New object",
                items: templateKinds(p.engine).map((kind) => ({
                  label: `New ${kind}…`,
                  action: () =>
                    // MySQL and MariaDB have a form, the others start from a template.
                    p.engine === "mysql" || p.engine === "mariadb"
                      ? tabs.open({
                          kind: "definition",
                          title: `New ${kind}`,
                          profileId: p.id,
                          payload: { entity: { namespace: ns, name: "" }, objectKind: kind },
                        })
                      : tabs.open({
                          kind: "query",
                          title: `New ${kind} · ${ns.schema ?? ns.database ?? p.name}`,
                          profileId: p.id,
                          payload: { sql: objectTemplate(p.engine, kind, ns), namespace: ns },
                        }),
                })),
              },
            ]
          : []),
        ...(caps?.erd
          ? [
              {
                label: "View ERD",
                action: () =>
                  tabs.open({
                    kind: "erd",
                    title: `ERD · ${ns.schema ?? ns.database ?? ""}`,
                    profileId: p.id,
                    payload: { namespace: ns },
                  }),
              },
            ]
          : []),
        ...(caps?.sql
          ? [
              {
                label: "Dump database…",
                action: () =>
                  setDumpFor({
                    profileId: p.id,
                    namespace: ns,
                    label: ns.database ?? ns.schema ?? p.name,
                  }),
              },
              {
                label: "Data transfer (from here)…",
                action: () => setTransferFor({ init: { profileId: p.id, namespace: ns } }),
              },
            ]
          : []),
        ...(caps?.sql && sqlEngine(p)
          ? [
              {
                label: "Find text…",
                action: () =>
                  tabs.open({
                    kind: "search",
                    title: `Find · ${ns.schema ?? ns.database ?? p.name}`,
                    profileId: p.id,
                    payload: { namespace: ns },
                  }),
              },
              {
                label: "Overview & sizes",
                action: () =>
                  tabs.open({
                    kind: "overview",
                    title: `Overview · ${ns.schema ?? ns.database ?? p.name}`,
                    profileId: p.id,
                    payload: { namespace: ns },
                  }),
              },
            ]
          : []),
        ...(caps?.ddl && bulkOpsFor(p.engine).length > 0
          ? [{ label: "Bulk table edit…", action: () =>
                  void tree
                    .loadEntities(p.id, ns)
                    .then(() => setBulkFor({ profile: p, namespace: ns }))
                    .catch(showError),
              }]
          : []),
        ...(caps?.sql && sqlEngine(p)
          ? [
              {
                label: "Maintain tables…",
                action: () =>
                  void tree
                    .loadEntities(p.id, ns)
                    .then(() => setMaintainFor({ profile: p, namespace: ns }))
                    .catch(showError),
              },
            ]
          : []),
        ...(caps?.ddl && sqlEngine(p)
          ? [
              {
                label: "Drop or empty tables…",
                danger: true,
                action: () =>
                  void tree
                    .loadEntities(p.id, ns)
                    .then(() => setDropFor({ profile: p, namespace: ns, what: "tables" }))
                    .catch(showError),
              },
            ]
          : []),
        ...(caps?.ddl && droppableNamespace(p.engine, ns)
          ? [
              {
                label: p.engine === "postgres" ? "Drop schema…" : "Drop database…",
                danger: true,
                action: () =>
                  setDropFor({ profile: p, namespace: ns, what: "namespace", name: droppableNamespace(p.engine, ns)! }),
              },
            ]
          : []),
        ...pluginItems("namespace", p, ns),
        ...(p.engine === "sqlite" &&
        ns.database &&
        (p.sqlite_attach ?? []).some((a) => a.alias.toLowerCase() === ns.database!.toLowerCase())
          ? [{ label: "Detach database", danger: true, action: () => detachDatabase(p, ns.database!) }]
          : []),
        {
          label: "Refresh",
          action: () => {
            void tree.loadEntities(p.id, ns);
            void tree.loadSizes(p.id, p.engine, ns);
          },
        },
      ],
    });
  };

  const openMaintenance = (p: ConnectionProfile, ns: NamespacePath, sql: string) =>
    tabs.open({
      kind: "query",
      title: `Maintain · ${p.name}`,
      profileId: p.id,
      payload: { sql, namespace: ns },
    });

  /**
   * Menu items contributed by installed plugins. The SQL is substituted with
   * the clicked object and opened in a query tab — never run automatically.
   */
  const pluginItems = (
    scope: "table" | "namespace" | "connection",
    p: ConnectionProfile,
    ns?: NamespacePath,
    table?: string,
  ) =>
    pluginCommands(scope, p.engine).map((c) => ({
      label: `🧩 ${c.label}`,
      action: () =>
        tabs.open({
          kind: "query" as const,
          title: `${c.label} · ${table ?? p.name}`,
          profileId: p.id,
          payload: {
            sql: renderCommandSql(c.sql, {
              engine: p.engine,
              database: ns?.database ?? null,
              schema: ns?.schema ?? null,
              table,
            }),
            namespace: ns,
          },
        }),
    }));

  /** A new query tab with a statement for the table, never run by itself. */
  const openTemplate = async (p: ConnectionProfile, ns: NamespacePath, entity: Entity, kind: StatementKind) => {
    try {
      const { columns } = await ipc.describeEntity(p.id, { namespace: ns, name: entity.name });
      tabs.open({
        kind: "query",
        title: `${kind} · ${entity.name}`,
        profileId: p.id,
        payload: { sql: statementTemplate(p.engine, ns, entity.name, columns, kind), namespace: ns },
      });
    } catch (e) {
      showError(e);
    }
  };

  const entityMenu = (
    e: React.MouseEvent,
    p: ConnectionProfile,
    ns: NamespacePath,
    entity: Entity,
  ) => {
    e.preventDefault();
    const caps = states[p.id]?.caps;
    const isSqlObject = entity.kind !== "collection";
    const isTable = entity.kind === "table";
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: "Open", action: () => openEntity(p, ns, entity) },
        ...(caps?.sql && isSqlObject
          ? [
              {
                label: isTable ? "View DDL" : `Edit ${entity.kind}…`,
                action: () => openDefinition(p, ns, entity),
              },
            ]
          : []),
        ...(caps?.sql && sqlEngine(p) && (isTable || entity.kind === "view")
          ? [
              {
                label: "Generate SQL",
                items: (isTable
                  ? (["SELECT", "INSERT", "UPDATE", "DELETE"] as const)
                  : (["SELECT"] as const)
                ).map((k) => ({ label: k, action: () => void openTemplate(p, ns, entity, k) })),
              },
            ]
          : []),
        ...(caps?.sql &&
        (entity.kind === "procedure" || entity.kind === "function") &&
        (p.engine === "mysql" || p.engine === "mariadb" || p.engine === "postgres")
          ? [
              {
                label: `Run ${entity.kind}…`,
                action: () =>
                  setRoutineFor({ profile: p, namespace: ns, name: entity.name, kind: entity.kind as RoutineKind }),
              },
            ]
          : []),
        ...(caps?.ddl && isTable
          ? [
              {
                label: "Design table",
                action: () =>
                  tabs.open({
                    kind: "designer",
                    title: `Design · ${entity.name}`,
                    profileId: p.id,
                    payload: { namespace: ns, entity: { namespace: ns, name: entity.name } },
                  }),
              },
              { label: "Table info", action: () => void showInfo(p, ns, entity) },
              ...(caps?.sql && sqlEngine(p)
                ? [{ label: "Generate data…", action: () => setGenFor({ profile: p, namespace: ns, table: entity.name }) }]
                : []),
              {
                label: "Compare data…",
                action: () =>
                  tabs.open({
                    kind: "compare",
                    title: `Compare · ${entity.name}`,
                    profileId: p.id,
                    payload: { entity: { namespace: ns, name: entity.name } },
                  }),
              },
              {
                label: "Rename…",
                action: () =>
                  setNamePrompt({
                    title: `Rename "${entity.name}" to`,
                    initial: entity.name,
                    submit: (name) => void tableOp(p, ns, entity, "rename", name),
                  }),
              },
              {
                label: "Copy table…",
                action: () => setCopyFor({ profile: p, namespace: ns, table: entity.name }),
              },
              { label: "Truncate", action: () => void tableOp(p, ns, entity, "truncate", "") },
              {
                label: "Drop",
                danger: true,
                action: () => void tableOp(p, ns, entity, "drop", ""),
              },
              {
                label: "Maintain",
                items: maintenanceOps(p.engine, ns, entity.name).map((op) => ({
                  label: op.label,
                  action: () => openMaintenance(p, ns, op.sql),
                })),
              },
            ]
          : []),
        ...(caps?.ddl && DROP_KINDS.includes(entity.kind)
          ? [
              {
                label: `Drop ${entity.kind}…`,
                danger: true,
                action: () => setDropFor({ profile: p, namespace: ns, what: "object", entity }),
              },
            ]
          : []),
        ...(isSqlObject ? pluginItems("table", p, ns, entity.name) : []),
      ],
    });
  };

  const sqlEngine = (p: ConnectionProfile) =>
    p.engine === "mysql" || p.engine === "mariadb" || p.engine === "postgres" || p.engine === "sqlite";

  const nsPathOf = (n: Namespace): NamespacePath =>
    n.kind === "schema" ? { schema: n.name } : { database: n.name };

  const fl = filter.trim().toLowerCase();

  const renderProfile = (p: ConnectionProfile) => {
    const pKey = `p:${p.id}`;
    const connected = states[p.id]?.connected;
    const expanded = tree.expanded.has(pKey) && connected;
    const allNs = tree.namespaces[p.id] ?? [];
    const isHidden = hiddenMatcher(p.hidden_databases);
    const visibleNs = showHidden.has(p.id) ? allNs : allNs.filter((n) => !isHidden(n.name));
    const hiddenCount = allNs.length - visibleNs.length;
    return (
      <div key={p.id}>
        <div
          className="flex cursor-pointer items-center gap-1.5 px-2 hover:bg-zinc-800/70"
          onClick={() => void toggleProfile(p)}
          onContextMenu={(e) => profileMenu(e, p)}
        >
          <span className="w-3 text-zinc-600">{expanded ? "▾" : "▸"}</span>
          <span
            className={`size-2 rounded-full ${connected ? "" : "opacity-30"}`}
            style={{ backgroundColor: p.color || "#64748b" }}
          />
          <span className={`truncate ${connected ? "text-zinc-200" : "text-zinc-500"}`} title={p.name}>
            {p.name || p.engine}
          </span>
          <EnvBadge profile={p} />
          {busy === p.id && <span className="text-[10px] text-zinc-500">connecting…</span>}
          <span className="ml-auto text-[10px] uppercase text-zinc-600">{p.engine}</span>
        </div>

        {expanded &&
          visibleNs.map((n) => {
            const ns = nsPathOf(n);
            const nKey = `n:${p.id}:${n.name}`;
            const nsExpanded = tree.expanded.has(nKey);
            const ents = tree.entities[nsKey(p.id, ns)];
            const sizes = tree.sizes[nsKey(p.id, ns)];
            const nsBytes = sizes ? Object.values(sizes).reduce((a, b) => a + b, 0) : null;
            return (
              <div key={n.name}>
                <div
                  className="flex cursor-pointer items-center gap-1.5 py-0 pl-6 pr-2 hover:bg-zinc-800/70"
                  onClick={() => void toggleNamespace(p, ns, nKey)}
                  onContextMenu={(e) => namespaceMenu(e, p, ns)}
                >
                  <span className="w-3 text-zinc-600">
                    {p.engine === "redis" ? "•" : nsExpanded ? "▾" : "▸"}
                  </span>
                  <span className="text-amber-500/80">🗁</span>
                  <span className="text-zinc-300">{n.name}</span>
                  {nsBytes !== null && nsBytes > 0 && (
                    <span className="ml-auto pl-2 text-[10px] tabular-nums text-zinc-600">{formatBytes(nsBytes)}</span>
                  )}
                </div>

                {nsExpanded &&
                  ents &&
                  KIND_GROUPS.map((g) => {
                    const items = ents.filter(
                      (e) => e.kind === g.kind && (!fl || e.name.toLowerCase().includes(fl)),
                    );
                    if (items.length === 0) return null;
                    const gKey = `g:${p.id}:${n.name}:${g.kind}`;
                    const gExpanded = tree.expanded.has(gKey) || fl.length > 0;
                    return (
                      <div key={g.kind}>
                        <div
                          className="flex cursor-pointer items-center gap-1.5 py-0 pl-10 pr-2 text-zinc-500 hover:bg-zinc-800/70"
                          onClick={() => tree.toggle(gKey)}
                        >
                          <span className="w-3">{gExpanded ? "▾" : "▸"}</span>
                          <span className="text-[11px] uppercase tracking-wide">
                            {g.label}
                          </span>
                          <span className="text-[10px] text-zinc-600">({items.length})</span>
                        </div>
                        {gExpanded &&
                          items.map((ent) => (
                            <div
                              key={ent.name}
                              className="flex cursor-pointer items-center gap-1.5 pl-16 pr-2 text-zinc-400 hover:bg-zinc-800/70 hover:text-zinc-200"
                              onDoubleClick={() => openEntity(p, ns, ent)}
                              onContextMenu={(e) => entityMenu(e, p, ns, ent)}
                            >
                              <span className="text-[11px]">{kindIcon(ent.kind)}</span>
                              <span className="truncate">{ent.name}</span>
                              {sizes?.[ent.name] !== undefined && (
                                <span className="ml-auto shrink-0 pl-2 text-[10px] tabular-nums text-zinc-600">
                                  {formatBytes(sizes[ent.name])}
                                </span>
                              )}
                            </div>
                          ))}
                      </div>
                    );
                  })}
                {nsExpanded && ents && ents.length === 0 && (
                  <div className="pl-12 text-xs text-zinc-600">(empty)</div>
                )}
              </div>
            );
          })}
        {expanded && hiddenCount > 0 && (
          <div
            className="cursor-pointer pl-10 text-[11px] text-zinc-600 hover:text-zinc-400"
            onClick={() => setShowHidden((s) => new Set(s).add(p.id))}
          >
            {hiddenCount} hidden database{hiddenCount === 1 ? "" : "s"} — show
          </div>
        )}
      </div>
    );
  };

  const renderFolder = (node: FolderNode): React.ReactNode => (
    <>
      {node.folders.map((f) => {
        // Folders start open; the key records the collapsed ones.
        const key = `fc:${f.path}`;
        const open = !tree.expanded.has(key);
        return (
          <div key={key}>
            <div
              className="flex cursor-pointer items-center gap-1.5 px-2 text-zinc-400 hover:bg-zinc-800/70"
              onClick={() => tree.toggle(key)}
            >
              <span className="w-3 text-zinc-600">{open ? "▾" : "▸"}</span>
              <span className="text-sky-500/70">📁</span>
              <span>{f.name}</span>
              <span className="text-[10px] text-zinc-600">({folderCount(f)})</span>
            </div>
            {open && <div style={{ marginLeft: 12 }}>{renderFolder(f)}</div>}
          </div>
        );
      })}
      {node.profiles.map(renderProfile)}
    </>
  );


  return (
    <div className="flex h-full flex-col" onClick={() => setMenu(null)}>
      <div className="flex items-center justify-between border-b border-zinc-800 px-2 py-1.5">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">
          Connections
        </span>
        <button
          title="New connection"
          className="rounded px-1.5 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          onClick={() => openDialog(null)}
        >
          +
        </button>
      </div>

      <div className="border-b border-zinc-800 px-2 py-1">
        <input
          className="w-full rounded border border-zinc-800 bg-zinc-950 px-2 py-0.5 text-xs text-zinc-200 outline-none focus:border-sky-600"
          placeholder="Filter loaded objects…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>

      <div className="min-h-0 flex-1 select-none overflow-auto py-1 text-[13px] leading-6">
        {profiles.length === 0 && (
          <div className="px-3 py-4 text-xs text-zinc-600">
            No connections yet.
            <button className="ml-1 text-sky-500 hover:underline" onClick={() => openDialog(null)}>
              Create one
            </button>
          </div>
        )}
        {renderFolder(folders)}
      </div>

      {toast && (
        <div className="m-2 max-h-32 overflow-auto rounded border border-red-900 bg-red-950/70 p-2 text-xs text-red-300">
          {toast}
        </div>
      )}

      {menu && (
        <div
          className="fixed z-50 max-h-[94vh] min-w-44 overflow-auto rounded border border-zinc-700 bg-zinc-900 py-1 shadow-xl"
          style={{
            left: menu.x,
            // 24px per row: keep the whole menu, with its open group, on screen.
            top: Math.max(
              8,
              Math.min(
                menu.y,
                window.innerHeight -
                  24 -
                  24 *
                    (menu.items.length + (menu.items.find((i) => i.label === menuGroup)?.items?.length ?? 0)),
              ),
            ),
          }}
        >
          {menu.items
            .flatMap((it) => [
              { it, nested: false },
              ...(it.items && it.label === menuGroup ? it.items.map((sub) => ({ it: sub, nested: true })) : []),
            ])
            .map(({ it, nested }) => (
              <button
                key={`${nested}${it.label}`}
                aria-expanded={it.items ? it.label === menuGroup : undefined}
                className={`flex w-full items-center py-1 pr-3 text-left text-xs hover:bg-zinc-800 ${
                  nested ? "pl-7" : "pl-3"
                } ${it.danger ? "text-red-400" : "text-zinc-200"}`}
                onClick={(e) => {
                  if (it.items) {
                    e.stopPropagation(); // a click that reaches the panel closes the menu
                    setMenuGroup((g) => (g === it.label ? null : it.label));
                    return;
                  }
                  setMenu(null);
                  it.action?.();
                }}
              >
                <span className="flex-1">{it.label}</span>
                {it.items && <span className="text-zinc-500">{it.label === menuGroup ? "▾" : "▸"}</span>}
              </button>
            ))}
        </div>
      )}

      {pwPrompt && (
        <Modal
          title={`Password for ${pwPrompt.profile.name}`}
          onClose={() => {
            setPwPrompt(null);
            setPw("");
          }}
        >
          <input
            className={inputCls}
            type="password"
            autoFocus
            value={pw}
            onChange={(e) => setPw(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                const p = pwPrompt.profile;
                setPwPrompt(null);
                setPw("");
                void ensureConnected(p, pw);
              }
            }}
          />
          <div className="mt-3 flex justify-end">
            <button
              className={btnPrimary}
              onClick={() => {
                const p = pwPrompt.profile;
                setPwPrompt(null);
                setPw("");
                void ensureConnected(p, pw);
              }}
            >
              Connect
            </button>
          </div>
        </Modal>
      )}

      {namePrompt && (
        <Modal
          title={namePrompt.title}
          onClose={() => setNamePrompt(null)}
        >
          <input
            className={inputCls}
            autoFocus
            defaultValue={namePrompt.initial}
            onChange={(e) => setNameValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                const name = (e.target as HTMLInputElement).value.trim();
                const sub = namePrompt.submit;
                setNamePrompt(null);
                if (name) sub(name);
              }
            }}
          />
          <div className="mt-3 flex justify-end gap-2">
            <button className={btn} onClick={() => setNamePrompt(null)}>
              Cancel
            </button>
            <button
              className={btnPrimary}
              onClick={() => {
                const name = (nameValue || namePrompt.initial).trim();
                const sub = namePrompt.submit;
                setNamePrompt(null);
                if (name) sub(name);
              }}
            >
              OK
            </button>
          </div>
        </Modal>
      )}

      {opDialog && (
        <Modal title={opDialog.title} wide onClose={() => setOpDialog(null)}>
          <p className="mb-2 text-xs text-zinc-400">These statements will run in order:</p>
          <pre className="max-h-[50vh] overflow-auto rounded bg-zinc-950 p-3 font-mono text-xs text-zinc-300">
            {opDialog.statements.join(";\n\n")}
          </pre>
          <div className="mt-3 flex justify-end gap-2">
            <button className={btn} onClick={() => setOpDialog(null)}>
              Cancel
            </button>
            <button
              className={btnDanger}
              onClick={() => {
                const run = opDialog.run;
                setOpDialog(null);
                run().catch(showError);
              }}
            >
              Execute
            </button>
          </div>
        </Modal>
      )}

      {info && (
        <Modal title={`Table info · ${info.name}`} onClose={() => setInfo(null)}>
          <table className="w-full text-xs">
            <tbody>
              {Object.entries(info.data).map(([k, v]) => (
                <tr key={k} className="border-b border-zinc-800/60">
                  <td className="py-1 pr-3 text-zinc-500">{k}</td>
                  <td className="py-1 font-mono text-zinc-200">
                    {v === null || v === undefined ? "—" : String(v)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Modal>
      )}

      {dumpFor && (
        <DumpDialog
          profileId={dumpFor.profileId}
          namespace={dumpFor.namespace}
          label={dumpFor.label}
          onClose={() => setDumpFor(null)}
        />
      )}
      {restoreFor && (
        <RestoreDialog
          profileId={restoreFor.profileId}
          label={restoreFor.label}
          onClose={() => setRestoreFor(null)}
        />
      )}
      {transferFor && (
        <TransferDialog initial={transferFor.init ?? undefined} onClose={() => setTransferFor(null)} />
      )}
      {routineFor && (
        <RunRoutineDialog
          profileId={routineFor.profile.id}
          engine={routineFor.profile.engine}
          namespace={routineFor.namespace}
          name={routineFor.name}
          kind={routineFor.kind}
          onClose={() => setRoutineFor(null)}
          onOpen={(sql) => {
            const r = routineFor;
            setRoutineFor(null);
            tabs.open({
              kind: "query",
              title: `Run · ${r.name}`,
              profileId: r.profile.id,
              payload: { sql, namespace: r.namespace },
            });
          }}
        />
      )}
      {genFor && (
        <GenerateDataDialog
          profileId={genFor.profile.id}
          engine={genFor.profile.engine}
          namespace={genFor.namespace}
          table={genFor.table}
          onClose={() => {
            const g = genFor;
            setGenFor(null);
            void tree.loadSizes(g.profile.id, g.profile.engine, g.namespace);
          }}
        />
      )}
      {copyFor && (
        <CopyTableDialog
          profileId={copyFor.profile.id}
          engine={copyFor.profile.engine}
          namespace={copyFor.namespace}
          table={copyFor.table}
          targets={(tree.namespaces[copyFor.profile.id] ?? []).map((n) => n.name)}
          onClose={() => setCopyFor(null)}
          onDone={(target) => {
            const { profile } = copyFor;
            if (tree.entities[nsKey(profile.id, target)]) {
              void tree.loadEntities(profile.id, target).catch(showError);
              void tree.loadSizes(profile.id, profile.engine, target);
            }
          }}
        />
      )}
      {maintainFor && (
        <MaintenanceDialog
          profileId={maintainFor.profile.id}
          engine={maintainFor.profile.engine}
          namespace={maintainFor.namespace}
          tables={(tree.entities[nsKey(maintainFor.profile.id, maintainFor.namespace)] ?? [])
            .filter((e) => e.kind === "table")
            .map((e) => e.name)}
          onClose={() => {
            const m = maintainFor;
            setMaintainFor(null);
            void tree.loadSizes(m.profile.id, m.profile.engine, m.namespace);
          }}
        />
      )}
      {bulkFor && (
        <BulkEditDialog
          profileId={bulkFor.profile.id}
          engine={bulkFor.profile.engine}
          namespace={bulkFor.namespace}
          tables={(tree.entities[nsKey(bulkFor.profile.id, bulkFor.namespace)] ?? [])
            .filter((e) => e.kind === "table")
            .map((e) => e.name)}
          targets={(tree.namespaces[bulkFor.profile.id] ?? []).map((n) => n.name)}
          onClose={() => setBulkFor(null)}
          onDone={(movedTo) => {
            const { profile, namespace } = bulkFor;
            void tree.loadEntities(profile.id, namespace);
            void tree.loadSizes(profile.id, profile.engine, namespace);
            if (movedTo) {
              const to: NamespacePath = namespace.schema ? { schema: movedTo } : { database: movedTo };
              if (tree.entities[nsKey(profile.id, to)]) {
                void tree.loadEntities(profile.id, to);
                void tree.loadSizes(profile.id, profile.engine, to);
              }
            }
          }}
        />
      )}
      {dropFor &&
        (() => {
          const { profile, namespace } = dropFor;
          const onClose = () => setDropFor(null);
          const reload = () => {
            void tree.loadEntities(profile.id, namespace).catch(showError);
            void tree.loadSizes(profile.id, profile.engine, namespace);
          };
          if (dropFor.what === "object") {
            return (
              <DropObjectDialog
                profile={profile}
                namespace={namespace}
                kind={dropFor.entity.kind}
                name={dropFor.entity.name}
                onChanged={reload}
                onClose={onClose}
              />
            );
          }
          if (dropFor.what === "tables") {
            return (
              <DropTablesDialog
                profile={profile}
                namespace={namespace}
                tables={(tree.entities[nsKey(profile.id, namespace)] ?? [])
                  .filter((e) => e.kind === "table")
                  .map((e) => e.name)}
                onChanged={reload}
                onClose={onClose}
              />
            );
          }
          return (
            <DropNamespaceDialog
              profile={profile}
              name={dropFor.name}
              onChanged={() => {
                tree.clearProfile(profile.id);
                void tree.loadNamespaces(profile.id).catch(showError);
              }}
              onClose={onClose}
            />
          );
        })()}
      {flushFor && <FlushDialog profile={flushFor} onClose={() => setFlushFor(null)} />}
      {infoFor && <ConnectionInfoDialog profile={infoFor} onClose={() => setInfoFor(null)} />}
      {createDbFor && (
        <CreateDatabaseDialog
          profileId={createDbFor.id}
          engine={createDbFor.engine}
          onClose={() => setCreateDbFor(null)}
          onCreated={() => {
            tree.clearProfile(createDbFor.id);
            void tree.loadNamespaces(createDbFor.id);
          }}
        />
      )}

      <button className="hidden" onClick={() => void refresh()} />
    </div>
  );
}
