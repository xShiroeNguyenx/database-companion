// Mirrors of the Rust wire types (src-tauri/src/core/*). Keep in lockstep.

export type DbValue =
  | { t: "Null" }
  | { t: "Bool"; v: boolean }
  | { t: "Int"; v: number }
  | { t: "UInt"; v: number }
  | { t: "Float"; v: number }
  | { t: "Decimal"; v: string }
  | { t: "Text"; v: string }
  | { t: "TextPreview"; v: [string, number] }
  | { t: "Bytes"; v: { base64: string; len: number } }
  | { t: "DateTime"; v: string }
  | { t: "Json"; v: unknown }
  | { t: "ObjectId"; v: string };

export const NULL: DbValue = { t: "Null" };

/** Render a DbValue for display in grids/inspectors. */
export function displayValue(v: DbValue): string {
  switch (v.t) {
    case "Null":
      return "";
    case "Bool":
      return v.v ? "true" : "false";
    case "Int":
    case "UInt":
    case "Float":
      return String(v.v);
    case "Decimal":
    case "Text":
    case "DateTime":
    case "ObjectId":
      return v.v;
    case "TextPreview":
      return v.v[0];
    case "Bytes":
      return `<${v.v.len} bytes>`;
    case "Json":
      return JSON.stringify(v.v);
  }
}

export interface NamespacePath {
  database?: string | null;
  schema?: string | null;
}

export interface EntityPath {
  namespace: NamespacePath;
  name: string;
}

export interface Namespace {
  name: string;
  kind: string;
  children?: Namespace[];
}

export interface Entity {
  name: string;
  kind: string;
  info?: unknown;
}

export interface ColumnInfo {
  name: string;
  data_type: string;
  nullable: boolean;
  default: string | null;
  is_pk: boolean;
  extra?: string | null;
  /** ENUM/SET values in declaration order (MySQL enum/set, PostgreSQL enum types). */
  enum_values?: string[] | null;
}

export interface IndexInfo {
  name: string;
  columns: string[];
  unique: boolean;
}

export interface FkInfo {
  name: string;
  columns: string[];
  ref_table: string;
  ref_columns: string[];
  /** Database (MySQL) / schema (PostgreSQL) of `ref_table`; absent = same as the table. */
  ref_schema?: string | null;
}

export interface EntityMeta {
  columns: ColumnInfo[];
  indexes: IndexInfo[];
  foreign_keys: FkInfo[];
  info?: { row_key?: string; inferred?: boolean; type?: string; ttl?: number; encoding?: string | null } | null;
}

export type QueryInput =
  | { kind: "Sql"; text: string }
  | {
      kind: "MongoFind";
      collection: string;
      filter: string;
      projection?: string | null;
      sort?: string | null;
      limit: number;
      skip: number;
    }
  | { kind: "MongoAggregate"; collection: string; pipeline: string }
  | { kind: "RedisCmd"; parts: string[] };

export interface ExecOpts {
  namespace?: NamespacePath | null;
  batch_size?: number;
  /** Lets `cancelQuery` stop this query. */
  query_id?: string;
  /** Long texts and binaries come whole instead of as previews. */
  full_values?: boolean;
  /** Run in the manual transaction of this id (see `ipc.transaction`). */
  tx_id?: string;
  /** false: a script goes on after a failure and lists it in `errors`. */
  stop_on_error?: boolean;
}

export interface ColumnMeta {
  name: string;
  type_name: string;
}

export interface StaticResult {
  statement: string;
  columns: ColumnMeta[];
  rows: DbValue[][];
  affected: number;
  truncated: boolean;
}

export interface QueryResult {
  session_id: string | null;
  columns: ColumnMeta[];
  rows: DbValue[][];
  has_more: boolean;
  affected_rows: number;
  elapsed_ms: number;
  messages: string[];
  prior_results?: StaticResult[];
  /** Statements that failed while the script went on. */
  errors?: { index: number; statement: string; message: string }[];
}

export interface Page {
  rows: DbValue[][];
  has_more: boolean;
}

export interface RowChange {
  op: "update" | "insert" | "delete";
  pk: Record<string, DbValue>;
  values: Record<string, DbValue>;
}

export interface AppliedChanges {
  statements: string[];
  affected: number;
}

export interface ColumnDef {
  name: string;
  original_name?: string | null;
  data_type: string;
  nullable: boolean;
  default?: string | null;
  is_pk: boolean;
  /** AUTO_INCREMENT, AUTOINCREMENT, or a PostgreSQL identity column. */
  auto_increment: boolean;
  comment?: string | null;
  /** MySQL: only set when the column has a charset but no explicit collation. */
  charset?: string | null;
  collation?: string | null;
  /** MySQL `ON UPDATE CURRENT_TIMESTAMP`: the expression. */
  on_update?: string | null;
  /** Expression of a generated column. */
  generated?: string | null;
  /** STORED rather than VIRTUAL. */
  generated_stored?: boolean;
  /** Attributes without a field of their own, written back verbatim. */
  extra?: string | null;
}

export interface IndexDef {
  name: string;
  columns: string[];
  unique: boolean;
  /** MySQL FULLTEXT / SPATIAL; PostgreSQL access method of a new index. */
  kind?: string | null;
  /** MySQL prefix lengths by column. */
  prefix?: Record<string, number>;
  /** Backed by a UNIQUE constraint (PostgreSQL, SQLite). */
  constraint?: boolean;
  /** Set for an index a column list cannot describe: keep or drop it, never edit it. */
  definition?: string | null;
  extra?: string | null;
}

export interface FkDef {
  name: string;
  columns: string[];
  ref_table: string;
  ref_columns: string[];
  on_delete?: string | null;
  on_update?: string | null;
  /** Database/schema of `ref_table` when it is not the table's own. */
  ref_schema?: string | null;
  extra?: string | null;
}

export interface CheckDef {
  /** Empty = let the engine name it. */
  name: string;
  expr: string;
  extra?: string | null;
}

export interface TableOptions {
  engine?: string | null;
  charset?: string | null;
  collation?: string | null;
  comment?: string | null;
  auto_increment?: number | null;
  /** ROW_FORMAT=…, WITHOUT ROWID, STRICT… */
  extra?: string | null;
  /** `PARTITION BY …` clause. */
  partition?: string | null;
}

export interface TableDef {
  name: string;
  columns: ColumnDef[];
  indexes: IndexDef[];
  foreign_keys: FkDef[];
  checks: CheckDef[];
  pk_name?: string | null;
  /** Primary key columns in key order. */
  pk_columns: string[];
  options: TableOptions;
  triggers: string[];
  /** Parts of the table this model cannot hold. */
  warnings: string[];
}

export type DdlPlan =
  | { kind: "Create"; namespace: NamespacePath; table: TableDef }
  | { kind: "Alter"; namespace: NamespacePath; from: TableDef; to: TableDef }
  | { kind: "Drop"; namespace: NamespacePath; name: string };

export interface Capabilities {
  sql: boolean;
  schemas: boolean;
  edit_rows: boolean;
  ddl: boolean;
  erd: boolean;
  mongo: boolean;
  redis: boolean;
  read_only: boolean;
}

/** State of a query tab's manual transaction. */
export interface TxState {
  open: boolean;
  /** Statements since the last commit that may have changed something. */
  changes: number;
  /** Only a rollback is possible (PostgreSQL after an error). */
  failed: boolean;
  /** Something that happened to it unasked. */
  note: string | null;
}

/** A statement worth asking about before it runs. */
export interface Risk {
  kind: "no_where" | "destructive";
  statement: string;
}

export type Environment = "" | "production" | "staging" | "development";

export interface KeyEntry {
  key: string;
  kind: string;
  ttl: number;
}

export interface KeyScanPage {
  keys: KeyEntry[];
  cursor: string;
}

export type Engine = "sqlite" | "mysql" | "mariadb" | "postgres" | "mongodb" | "redis";

export type SslMode = "disabled" | "preferred" | "required" | "verify_ca";
export type SshAuth = "password" | "key";

export interface ConnectionProfile {
  id: string;
  name: string;
  engine: Engine;
  host: string;
  port: number;
  user: string;
  database: string;
  file_path: string;
  color: string;
  save_password: boolean;
  created_at: string;

  // SSH tunnel (optional)
  ssh_enabled: boolean;
  ssh_host: string;
  ssh_port: number;
  ssh_user: string;
  ssh_auth: SshAuth;
  ssh_key_path: string;
  ssh_fingerprint: string;

  // SSL/TLS (optional)
  ssl_mode: SslMode;
  ssl_ca_path: string;
  /** Client certificate + key (MySQL/PostgreSQL mutual TLS). */
  ssl_cert_path: string;
  ssl_key_path: string;

  /** "Prod/EU" style path; empty = top level of the connection tree. */
  folder: string;
  /** Runs on every new connection of the pool, after it opens. */
  startup_sql: string;
  /** 0 = no limit. MySQL/MariaDB/PostgreSQL only. */
  query_timeout_secs: number;
  /** Keep-alive ping interval; 0 = off. */
  ping_secs: number;
  /** Glob patterns (`*`, `?`), one per line: databases hidden in the tree. */
  hidden_databases: string;
  /** SQLite: databases ATTACHed on every connection. */
  sqlite_attach: SqliteAttach[];
  /** Refuse everything that writes. Applies from the next connect. */
  read_only: boolean;
  environment: Environment;
}

export interface SqliteAttach {
  alias: string;
  path: string;
}

export interface HistoryEntry {
  id: number;
  profile_id: string;
  profile_name: string;
  query: string;
  started_at: string;
  duration_ms: number;
  row_count: number;
  status: string;
  error: string | null;
}

export interface ErdTable {
  name: string;
  columns: ColumnInfo[];
  foreign_keys: FkInfo[];
}

export interface CsvPreview {
  headers: string[];
  rows: string[][];
  /** Separator actually used (detected when "auto"). */
  delimiter: string;
  /** Encoding actually used (detected when "auto"). */
  encoding: string;
}

export interface CompareResult {
  added: number;
  removed: number;
  changed: number;
  identical: number;
  statements: string[];
  truncated: boolean;
}

// --- Plugins (mirrors src-tauri/src/storage/plugins.rs) ---

export interface PluginSnippet {
  name: string;
  sql: string;
}

/** Scope decides which context menu the command appears in. */
export type PluginScope = "table" | "namespace" | "connection";

export interface PluginCommand {
  id: string;
  label: string;
  scope: PluginScope;
  sql: string;
  engines: string[];
}

export type FormatterKind =
  | "epoch_ms"
  | "epoch_s"
  | "json"
  | "bytes"
  | "duration_ms"
  | "bool"
  | "upper"
  | "lower";

export interface PluginFormatter {
  /** Regular expression matched case-insensitively against the column name. */
  column: string;
  kind: FormatterKind;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  engines: string[];
  snippets: PluginSnippet[];
  commands: PluginCommand[];
  formatters: PluginFormatter[];
  path: string;
}

export type ProgressEvent =
  | { kind: "progress"; rows: number }
  | { kind: "done"; rows: number; note?: string }
  | { kind: "error"; message: string };

export interface AppErrorPayload {
  kind: string;
  message: string;
}

/** The user stopped the query themselves: a state to report, not a failure. */
export const isCancelled = (e: unknown): boolean =>
  !!e && typeof e === "object" && (e as AppErrorPayload).kind === "cancelled";

export function errorMessage(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) {
    return String((e as AppErrorPayload).message);
  }
  return String(e);
}
