// Connection organisation and server administration: the pure parts.
// Folders and hidden-database patterns shape the connection tree; the SQL
// builders back the "edit variable" and "flush" dialogs, which always show the
// statement before it runs.

import type { ConnectionProfile, Engine } from "../types/db";
import type { SqlLogEntry } from "./sqlLog";

// ---------------------------------------------------------------- folders

export interface FolderNode {
  /** Last segment ("EU" for "Prod/EU"). */
  name: string;
  /** Full `/`-joined path, the key for expand state. */
  path: string;
  folders: FolderNode[];
  profiles: ConnectionProfile[];
}

/** "  Prod / EU/ " → ["Prod", "EU"]; empty segments dropped. */
export function folderSegments(folder: string | undefined): string[] {
  return (folder ?? "")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Profiles grouped by their folder path. Folders sort by name (case
 * insensitive) and come before the profiles of the same level, which keep the
 * order they were given in.
 */
export function folderTree(profiles: ConnectionProfile[]): FolderNode {
  const root: FolderNode = { name: "", path: "", folders: [], profiles: [] };
  for (const p of profiles) {
    let node = root;
    for (const seg of folderSegments(p.folder)) {
      const path = node.path ? `${node.path}/${seg}` : seg;
      let child = node.folders.find((f) => f.name.toLowerCase() === seg.toLowerCase());
      if (!child) {
        child = { name: seg, path, folders: [], profiles: [] };
        node.folders.push(child);
      }
      node = child;
    }
    node.profiles.push(p);
  }
  const sort = (n: FolderNode) => {
    n.folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    n.folders.forEach(sort);
  };
  sort(root);
  return root;
}

/** Every folder path in use, for the folder field's suggestions. */
export function allFolderPaths(profiles: ConnectionProfile[]): string[] {
  const out = new Set<string>();
  for (const p of profiles) {
    const segs = folderSegments(p.folder);
    for (let i = 1; i <= segs.length; i++) out.add(segs.slice(0, i).join("/"));
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

/** Number of profiles in a folder, sub-folders included. */
export function folderCount(n: FolderNode): number {
  return n.profiles.length + n.folders.reduce((s, f) => s + folderCount(f), 0);
}

// -------------------------------------------------------- hidden databases

/** Patterns separated by commas or new lines; blanks dropped. */
export function hiddenPatterns(text: string | undefined): string[] {
  return (text ?? "")
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** `*` any run, `?` one character; everything else literal; case-insensitive, whole name. */
export function globToRegExp(pattern: string): RegExp {
  const body = pattern
    .split("")
    .map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${body}$`, "i");
}

/** A predicate that says whether a database name matches any of the patterns. */
export function hiddenMatcher(text: string | undefined): (name: string) => boolean {
  const res = hiddenPatterns(text).map(globToRegExp);
  if (res.length === 0) return () => false;
  return (name) => res.some((r) => r.test(name));
}

// ------------------------------------------------------- server variables

export type VariableScope = "global" | "persist" | "system" | "database" | "role";

export const VARIABLE_SCOPES: Partial<Record<Engine, { value: VariableScope; label: string }[]>> = {
  mysql: [
    { value: "global", label: "GLOBAL (until the server restarts)" },
    { value: "persist", label: "PERSIST (also written to mysqld-auto.cnf, MySQL 8+)" },
  ],
  mariadb: [{ value: "global", label: "GLOBAL (until the server restarts)" }],
  postgres: [
    { value: "system", label: "ALTER SYSTEM (postgresql.auto.conf; needs a reload)" },
    { value: "database", label: "ALTER DATABASE … SET (new sessions of one database)" },
    { value: "role", label: "ALTER ROLE … SET (new sessions of one role)" },
  ],
};

const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Numbers, ON/OFF/TRUE/FALSE and DEFAULT stay bare (DEFAULT resets the
 * variable); anything else becomes a quoted string literal.
 */
export function variableValueLiteral(engine: Engine, value: string): string {
  const v = value.trim();
  if (/^-?\d+(\.\d+)?$/.test(v)) return v;
  if (/^(on|off|true|false|default)$/i.test(v)) return v.toUpperCase();
  const body = engine === "postgres" ? v.replace(/'/g, "''") : v.replace(/\\/g, "\\\\").replace(/'/g, "''");
  return `'${body}'`;
}

/**
 * The statement that changes a server variable. SESSION scope is left out on
 * purpose: the app runs queries over a pool of connections, so a session
 * value would hold on one of them only. The startup script of the connection
 * is the way to set session values.
 */
export function setVariableSql(
  engine: Engine,
  scope: VariableScope,
  name: string,
  value: string,
  target = "",
): string {
  if (!VAR_NAME.test(name)) throw new Error(`"${name}" is not a valid variable name`);
  const lit = variableValueLiteral(engine, value);
  const pgTarget = () => {
    if (!target.trim()) throw new Error(`choose the ${scope} to set it for`);
    return `"${target.trim().replace(/"/g, '""')}"`;
  };
  if (engine === "mysql" || engine === "mariadb") {
    if (scope === "global") return `SET GLOBAL ${name} = ${lit}`;
    if (scope === "persist" && engine === "mysql") return `SET PERSIST ${name} = ${lit}`;
  } else if (engine === "postgres") {
    const reset = lit === "DEFAULT";
    if (scope === "system") return reset ? `ALTER SYSTEM RESET ${name}` : `ALTER SYSTEM SET ${name} = ${lit}`;
    if (scope === "database" || scope === "role") {
      const head = `ALTER ${scope === "database" ? "DATABASE" : "ROLE"} ${pgTarget()}`;
      return reset ? `${head} RESET ${name}` : `${head} SET ${name} = ${lit}`;
    }
  }
  throw new Error(`${engine} cannot set a variable with scope ${scope}`);
}

/** Statement that makes ALTER SYSTEM take effect, when there is one. */
export function variableFollowUp(engine: Engine, scope: VariableScope): string | null {
  return engine === "postgres" && scope === "system" ? "SELECT pg_reload_conf()" : null;
}

// ------------------------------------------------------------------ flush

export interface FlushOption {
  key: string;
  label: string;
  note?: string;
}

/** MySQL/MariaDB FLUSH targets offered by the dialog. */
export const FLUSH_OPTIONS: FlushOption[] = [
  { key: "PRIVILEGES", label: "Privileges", note: "reload the grant tables" },
  { key: "HOSTS", label: "Hosts", note: "clear the host cache (blocked hosts)" },
  { key: "LOGS", label: "Logs", note: "close and reopen every log file" },
  { key: "BINARY LOGS", label: "Binary logs", note: "start a new binary log file" },
  { key: "STATUS", label: "Status", note: "reset session status counters" },
  { key: "TABLES", label: "Tables", note: "close open tables, empty the table cache" },
  { key: "USER_RESOURCES", label: "User resources", note: "reset per-hour user limits" },
  { key: "QUERY CACHE", label: "Query cache", note: "MariaDB / MySQL 5.7 and older" },
];

/** One `FLUSH x` per chosen option, in the order of FLUSH_OPTIONS. */
export function flushStatements(keys: string[]): string[] {
  const chosen = new Set(keys);
  return FLUSH_OPTIONS.filter((o) => chosen.has(o.key)).map((o) => `FLUSH ${o.key}`);
}

// -------------------------------------------------------- connection info

export interface InfoQuery {
  label: string;
  /** One row; the last cell of the first row is shown. */
  sql: string;
  /** "seconds" values are shown as a duration. */
  format?: "seconds";
}

export function connectionInfoQueries(engine: Engine): InfoQuery[] {
  switch (engine) {
    case "mysql":
    case "mariadb":
      return [
        { label: "Server version", sql: "SELECT VERSION()" },
        { label: "Server uptime", sql: "SHOW GLOBAL STATUS LIKE 'Uptime'", format: "seconds" },
        { label: "Connection id", sql: "SELECT CONNECTION_ID()" },
        { label: "Character set", sql: "SELECT @@character_set_server" },
      ];
    case "postgres":
      return [
        { label: "Server version", sql: "SHOW server_version" },
        {
          label: "Server uptime",
          sql: "SELECT floor(extract(epoch FROM now() - pg_postmaster_start_time()))::bigint",
          format: "seconds",
        },
        { label: "Encoding", sql: "SHOW server_encoding" },
      ];
    case "sqlite":
      return [
        { label: "SQLite version", sql: "SELECT sqlite_version()" },
        { label: "Journal mode", sql: "PRAGMA journal_mode" },
        { label: "Page count", sql: "PRAGMA page_count" },
      ];
    default:
      return [];
  }
}

/** 93784 → "1d 2h 3m 4s". */
export function formatDuration(totalSecs: number): string {
  if (!Number.isFinite(totalSecs) || totalSecs < 0) return "?";
  let s = Math.floor(totalSecs);
  const parts: string[] = [];
  for (const [unit, size] of [
    ["d", 86400],
    ["h", 3600],
    ["m", 60],
  ] as const) {
    if (s >= size) {
      parts.push(`${Math.floor(s / size)}${unit}`);
      s %= size;
    }
  }
  if (s || parts.length === 0) parts.push(`${s}s`);
  return parts.join(" ");
}

export interface LogStats {
  statements: number;
  errors: number;
  totalMs: number;
  slowestMs: number;
}

/** Statement counters of one profile, from the in-memory SQL log. */
export function logStats(entries: SqlLogEntry[], profileId: string, since = 0): LogStats {
  const out: LogStats = { statements: 0, errors: 0, totalMs: 0, slowestMs: 0 };
  for (const e of entries) {
    if (e.profileId !== profileId || e.at < since) continue;
    out.statements++;
    if (!e.ok) out.errors++;
    out.totalMs += e.durationMs;
    out.slowestMs = Math.max(out.slowestMs, e.durationMs);
  }
  return out;
}

// ------------------------------------------------------------------- ping

/** Ping interval of a profile in ms; 0 = never. Old profiles without the field get 30 s. */
export function pingIntervalMs(p: Pick<ConnectionProfile, "ping_secs"> | undefined): number {
  const s = p?.ping_secs ?? 30;
  return s > 0 ? s * 1000 : 0;
}

export function pingDue(lastPingAt: number | undefined, now: number, intervalMs: number): boolean {
  if (intervalMs <= 0) return false;
  return lastPingAt === undefined || now - lastPingAt >= intervalMs;
}

/** Engines whose server takes a query timeout. */
export function supportsQueryTimeout(engine: Engine): boolean {
  return engine === "mysql" || engine === "mariadb" || engine === "postgres";
}

/** A SQLite ATTACH alias the backend will accept (mirrors core::admin). */
export function attachAliasError(alias: string, others: string[]): string | null {
  const a = alias.trim();
  if (!IDENT.test(a)) return "letters, digits and _ only, not starting with a digit";
  if (/^(main|temp)$/i.test(a)) return `"${a}" is reserved`;
  if (others.some((o) => o.trim().toLowerCase() === a.toLowerCase())) return "alias used twice";
  return null;
}
