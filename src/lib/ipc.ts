import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  AppliedChanges,
  Capabilities,
  CompareResult,
  ConnectionProfile,
  CsvPreview,
  DbValue,
  DdlPlan,
  Entity,
  EntityMeta,
  EntityPath,
  ErdTable,
  ExecOpts,
  HistoryEntry,
  KeyScanPage,
  Namespace,
  NamespacePath,
  Page,
  PluginManifest,
  ProgressEvent,
  QueryInput,
  QueryResult,
  Risk,
  RowChange,
  TableDef,
  TxState,
} from "../types/db";
import { guardStatements } from "../stores/guard";
import { logged } from "../stores/sqlLog";
import { describeInput } from "./sqlLog";
import type { DumpOptions, ExportFormat, ExportOptions } from "./transferOptions";

export interface AppInfo {
  name: string;
  version: string;
}

/** Which AI providers have a saved key. */
export interface AiKeys {
  claude: boolean;
  gemini: boolean;
}

/**
 * Typed wrappers for Tauri commands — one function per `#[tauri::command]`.
 * Keep this file in lockstep with `src-tauri/src/commands/`.
 */
export const ipc = {
  appInfo: () => invoke<AppInfo>("app_info"),
  readTextFile: (path: string) => invoke<string>("read_text_file", { path }),
  saveTextFile: (path: string, content: string) =>
    invoke<void>("save_text_file", { path, content }),
  /** Folder of the on-disk SQL log (created with the first entry). */
  sqlLogDir: () => invoke<string>("append_sql_log", { text: "", keepDays: 0 }),
  saveBinaryFile: (path: string, base64Data: string) =>
    invoke<void>("save_binary_file", { path, base64Data }),
  /** A file as a complete binary cell value (max 16 MB). */
  readBinaryFile: (path: string) => invoke<DbValue>("read_binary_file", { path }),

  // AI providers: the key is added in the backend
  aiKeys: () => invoke<AiKeys>("ai_keys"),
  aiKeySet: (provider: "claude" | "gemini", key: string) => invoke<AiKeys>("ai_key_set", { provider, key }),
  aiRequest: (provider: "claude" | "gemini", model: string, body: unknown) =>
    invoke<{ status: number; body: string }>("ai_request", { provider, model, body }),

  // connections
  profilesList: () => invoke<ConnectionProfile[]>("profiles_list"),
  profileSave: (profile: ConnectionProfile, password?: string, sshSecret?: string) =>
    invoke<ConnectionProfile[]>("profile_save", {
      profile,
      password: password ?? null,
      sshSecret: sshSecret ?? null,
    }),
  profileDelete: (id: string) => invoke<ConnectionProfile[]>("profile_delete", { id }),
  connect: (profileId: string, password?: string, sshSecret?: string) =>
    invoke<Capabilities>("connect", {
      profileId,
      password: password ?? null,
      sshSecret: sshSecret ?? null,
    }),
  disconnect: (profileId: string) => invoke<void>("disconnect", { profileId }),
  testConnection: (profile: ConnectionProfile, password?: string, sshSecret?: string) =>
    invoke<void>("test_connection", {
      profile,
      password: password ?? null,
      sshSecret: sshSecret ?? null,
    }),
  connectedIds: () => invoke<string[]>("connected_ids"),
  pingConnection: (profileId: string) => invoke<boolean>("ping_connection", { profileId }),
  hasSavedPassword: (profileId: string) => invoke<boolean>("has_saved_password", { profileId }),
  profilesExport: (ids: string[]) => invoke<string>("profiles_export", { ids }),
  profilesImport: (json: string, mode: "merge" | "copy") =>
    invoke<ConnectionProfile[]>("profiles_import", { json, mode }),

  // schema
  listNamespaces: (profileId: string) => invoke<Namespace[]>("list_namespaces", { profileId }),
  listEntities: (profileId: string, namespace: NamespacePath) =>
    invoke<Entity[]>("list_entities", { profileId, namespace }),
  describeEntity: (profileId: string, entity: EntityPath) =>
    invoke<EntityMeta>("describe_entity", { profileId, entity }),
  objectDefinition: (profileId: string, entity: EntityPath, kind: string) =>
    invoke<string>("object_definition", { profileId, entity, kind }),
  tableInfo: (profileId: string, entity: EntityPath) =>
    invoke<Record<string, unknown>>("table_info", { profileId, entity }),
  tableOpsPreview: (profileId: string, entity: EntityPath, op: string, arg: string) =>
    invoke<string[]>("table_ops_preview", { profileId, entity, op, arg }),
  scanKeys: (profileId: string, db: number, pattern: string, cursor: string, count = 500) =>
    invoke<KeyScanPage>("scan_keys", { profileId, db, pattern, cursor, count }),

  // query
  executeQuery: (profileId: string, input: QueryInput, opts?: ExecOpts) =>
    logged(
      profileId,
      describeInput(input),
      () => invoke<QueryResult>("execute_query", { profileId, input, opts: opts ?? null }),
      {
        rowsOf: (r) => (r.columns.length > 0 ? r.rows.length : r.affected_rows),
        errorOf: (r) => r.errors?.map((e) => `statement ${e.index}: ${e.message}`).join("\n"),
      },
    ),
  /** Stop a query started with `opts.query_id`; false = it had already ended. */
  cancelQuery: (profileId: string, queryId: string) =>
    invoke<boolean>("cancel_query", { profileId, queryId }),
  /** What to ask about before running this. */
  queryRisks: (profileId: string, input: QueryInput) => invoke<Risk[]>("query_risks", { profileId, input }),
  statementRisks: (profileId: string, statements: string[]) =>
    invoke<Risk[]>("statement_risks", { profileId, statements }),
  /** The manual transaction started by `executeQuery` with `opts.tx_id`. */
  transaction: (profileId: string, txId: string, action: "state" | "commit" | "rollback" | "release") => {
    const send = () => invoke<TxState>("transaction", { profileId, txId, action });
    return action === "commit" || action === "rollback" ? logged(profileId, action.toUpperCase(), send) : send();
  },
  fetchMore: (sessionId: string, n = 500) => invoke<Page>("fetch_more", { sessionId, n }),
  closeSession: (sessionId: string) => invoke<void>("close_session", { sessionId }),

  // row editing
  previewRowChanges: (profileId: string, entity: EntityPath, changes: RowChange[]) =>
    invoke<AppliedChanges>("preview_row_changes", { profileId, entity, changes }),
  applyRowChanges: (profileId: string, entity: EntityPath, changes: RowChange[]) =>
    logged(
      profileId,
      `-- ${changes.length} row change(s) on ${entity.name}`,
      () => invoke<AppliedChanges>("apply_row_changes", { profileId, entity, changes }),
      { rowsOf: (r) => r.affected, sqlOf: (r) => r.statements.join(";\n") },
    ),
  readCell: (
    profileId: string,
    entity: EntityPath,
    column: string,
    pk: Record<string, DbValue>,
  ) => invoke<DbValue>("read_cell", { profileId, entity, column, pk }),

  // ddl
  generateDdl: (profileId: string, plan: DdlPlan) =>
    invoke<string[]>("generate_ddl", { profileId, plan }),
  applyDdl: async (profileId: string, statements: string[]) => {
    if (!(await guardStatements(profileId, statements))) {
      throw { kind: "cancelled", message: "Not confirmed: nothing was run." };
    }
    return logged(profileId, statements.join(";\n"), () =>
      invoke<void>("apply_ddl", { profileId, statements }),
    );
  },
  /** Create or replace a view, routine, trigger or event on MySQL/MariaDB. */
  saveObject: (
    profileId: string,
    namespace: NamespacePath,
    session: { sql_mode: string | null; time_zone: string | null },
    statements: string[],
    restore: string | null,
  ) =>
    logged(profileId, statements.join(";\n"), () =>
      invoke<void>("save_object", { profileId, namespace, session, statements, restore }),
    ),
  /** Everything the server reports about one table (designer, copy table). */
  tableDef: (profileId: string, entity: EntityPath) =>
    invoke<TableDef>("table_def", { profileId, entity }),
  erdSchema: (profileId: string, namespace: NamespacePath) =>
    invoke<ErdTable[]>("erd_schema", { profileId, namespace }),
  snapshotTableDefs: (profileId: string, namespace: NamespacePath) =>
    invoke<TableDef[]>("snapshot_table_defs", { profileId, namespace }),

  // transfer
  exportQuery: (
    profileId: string,
    input: QueryInput,
    format: ExportFormat,
    path: string,
    onProgress: (e: ProgressEvent) => void,
    tableName?: string,
    opts?: ExecOpts,
    exportOpts?: ExportOptions,
  ) => {
    const channel = new Channel<ProgressEvent>();
    channel.onmessage = onProgress;
    return logged(profileId, `-- export ${format} to ${path}\n${describeInput(input)}`, () =>
      invoke<string>("export_query", {
        profileId,
        input,
        opts: opts ?? null,
        format,
        tableName: tableName ?? null,
        path,
        exportOpts: exportOpts ?? null,
        onProgress: channel,
      }),
    );
  },
  exportQueryText: (
    profileId: string,
    input: QueryInput,
    format: ExportFormat,
    tableName?: string,
    opts?: ExecOpts,
    exportOpts?: ExportOptions,
  ) =>
    logged(profileId, `-- export ${format} to clipboard\n${describeInput(input)}`, () =>
      invoke<{ text: string; rows: number }>("export_query_text", {
        profileId,
        input,
        opts: opts ?? null,
        format,
        tableName: tableName ?? null,
        exportOpts: exportOpts ?? null,
      }),
    ),
  cancelJob: (jobId: string) => invoke<void>("cancel_job", { jobId }),
  importCsvPreview: (path: string, hasHeader: boolean, delimiter: string, encoding: string) =>
    invoke<CsvPreview>("import_csv_preview", { path, hasHeader, delimiter, encoding }),
  importCsv: (
    profileId: string,
    entity: EntityPath,
    spec: {
      path: string;
      has_header: boolean;
      mapping: (string | null)[];
      delimiter: string;
      encoding: string;
      empty_is_null: boolean;
      backslash_n_null: boolean;
      method: "rows" | "bulk";
      /** Empty the table first. */
      truncate: boolean;
      /** What to do with a row whose key already exists. */
      on_duplicate: "error" | "skip" | "update";
    },
    onProgress: (e: ProgressEvent) => void,
  ) => {
    const channel = new Channel<ProgressEvent>();
    channel.onmessage = onProgress;
    return logged(profileId, `-- import CSV ${spec.path} into ${entity.name}`, () =>
      invoke<string>("import_csv", { profileId, entity, spec, onProgress: channel }),
    );
  },
  runSqlFile: (profileId: string, path: string, opts?: ExecOpts) =>
    logged(profileId, `-- run SQL file ${path}`, () =>
      invoke<QueryResult>("run_sql_file", { profileId, path, opts: opts ?? null }),
    ),
  runSqlFileProgress: (
    profileId: string,
    path: string,
    stopOnError: boolean,
    onProgress: (e: ProgressEvent) => void,
  ) => {
    const channel = new Channel<ProgressEvent>();
    channel.onmessage = onProgress;
    return logged(profileId, `-- run SQL file ${path}`, () =>
      invoke<string>("run_sql_file_progress", {
        profileId,
        path,
        stopOnError,
        onProgress: channel,
      }),
    );
  },
  dumpDatabase: (
    profileId: string,
    namespace: NamespacePath,
    path: string,
    opts: DumpOptions,
    onProgress: (e: ProgressEvent) => void,
  ) => {
    const channel = new Channel<ProgressEvent>();
    channel.onmessage = onProgress;
    return logged(
      profileId,
      `-- dump ${namespace.database ?? namespace.schema ?? "database"} to ${path}`,
      () => invoke<string>("dump_database", { profileId, namespace, path, opts, onProgress: channel }),
    );
  },
  dataTransfer: (
    spec: {
      src_profile: string;
      src_namespace: NamespacePath;
      tables: string[];
      dest_profile: string;
      dest_namespace: NamespacePath;
      create_tables: boolean;
    },
    onProgress: (e: ProgressEvent) => void,
  ) => {
    const channel = new Channel<ProgressEvent>();
    channel.onmessage = onProgress;
    return logged(spec.dest_profile, `-- transfer ${spec.tables.length} table(s) into this connection`, () =>
      invoke<string>("data_transfer", { spec, onProgress: channel }),
    );
  },
  compareTables: (spec: {
    src_profile: string;
    src_entity: EntityPath;
    dst_profile: string;
    dst_entity: EntityPath;
  }) => invoke<CompareResult>("compare_tables", { spec }),

  // history
  historyList: (search?: string, limit?: number) =>
    invoke<HistoryEntry[]>("history_list", { search: search ?? null, limit: limit ?? null }),
  historyClear: () => invoke<void>("history_clear"),

  // monitoring
  processList: (profileId: string) => invoke<QueryResult>("process_list", { profileId }),
  killProcess: (profileId: string, id: string) =>
    logged(profileId, `-- kill process ${id}`, () => invoke<void>("kill_process", { profileId, id })),
  serverInfo: (profileId: string) => invoke<QueryResult>("server_info", { profileId }),

  // users
  listUsers: (profileId: string) => invoke<QueryResult>("list_users", { profileId }),
  userGrants: (profileId: string, user: string) =>
    invoke<string[]>("user_grants", { profileId, user }),
  /**
   * CREATE USER / change a password. The password goes to the backend only:
   * the SQL log (and history) see the masked statement the backend returns.
   */
  setUserPassword: (
    profileId: string,
    user: string,
    host: string | null,
    password: string,
    create: boolean,
  ) =>
    logged(
      profileId,
      `-- ${create ? "create user" : "change password of"} ${user}`,
      () => invoke<string>("set_user_password", { profileId, user, host, password, create }),
      { sqlOf: (masked) => masked },
    ),

  // plugins
  pluginsList: () => invoke<PluginManifest[]>("plugins_list"),
  pluginsDir: () => invoke<string>("plugins_dir"),
  pluginInstall: (path: string) => invoke<PluginManifest[]>("plugin_install", { path }),
  pluginRemove: (id: string) => invoke<PluginManifest[]>("plugin_remove", { id }),
};
