// Accounts and privileges for MySQL/MariaDB and PostgreSQL: read what the
// server reports into one model, and turn an edited model back into
// GRANT / REVOKE statements. Statements here never contain a password.

import { quoteIdent, stringLiteral } from "./sqlLiteral";

/** MariaDB is told apart from MySQL by its version, not by the profile's setting. */
export type GrantDialect = "mysql" | "mariadb" | "postgres";

export type ScopeKind =
  | "global"
  | "database"
  | "schema"
  | "table"
  | "sequence"
  | "function"
  | "procedure";

export interface Scope {
  kind: ScopeKind;
  /** MySQL: database (for kind "database" a LIKE pattern, kept verbatim). PostgreSQL: schema, or the database itself. */
  db: string;
  /** Object name; PostgreSQL routines carry their argument types: `f(integer)`. */
  name: string;
}

export interface ScopeGrant {
  scope: Scope;
  /** Upper-case names; column privileges look like `SELECT (a, b)`. */
  privs: string[];
  grantOption: boolean;
}

export interface RoleGrant {
  /** SQL text of the role: `reader`, `r`@`%`. */
  ref: string;
  label: string;
  admin: boolean;
}

export interface AccountGrants {
  scopes: ScopeGrant[];
  roles: RoleGrant[];
  /** Lines the editor cannot represent; shown as they are and never changed. */
  other: string[];
}

const isMysql = (d: GrantDialect) => d !== "postgres";
const bt = (s: string) => quoteIdent("mysql", s);
const pg = (s: string) => quoteIdent("postgres", s);

export const scopeKey = (s: Scope) => `${s.kind}|${s.db}|${s.name}`;

export function scopeLabel(s: Scope): string {
  switch (s.kind) {
    case "global":
      return "Everything (*.*)";
    case "database":
    case "schema":
      return s.db.replace(/\\([_%])/g, "$1");
    default:
      return `${s.db}.${s.name}`;
  }
}

/** `'user'@'host'`; a MariaDB role has no host. */
export function mysqlAccount(user: string, host: string, isRole = false): string {
  const u = stringLiteral("mysql", user);
  return isRole ? u : `${u}@${stringLiteral("mysql", host || "%")}`;
}

/** `_` and `%` are wildcards in a database-level grant; this names one database. */
export const databasePattern = (db: string) => db.replace(/([\\_%])/g, "\\$1");

/** Password hashes appear in SHOW GRANTS on MariaDB and older MySQL. */
export const hideHashes = (line: string) =>
  line.replace(/(\bIDENTIFIED\b[^']*'[^']*'(\s+(?:AS|USING)\s+'[^']*')?)/gi, (m) => m.replace(/'[^']*'/g, "'***'"));

// ---- Reading MySQL's SHOW GRANTS ----------------------------------------------

/** Split at top level (outside quotes and parentheses) on a word or a character. */
function splitTop(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = "";
      continue;
    }
    if (c === "`" || c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (depth === 0 && text.startsWith(sep, i)) {
      out.push(text.slice(start, i));
      start = i + sep.length;
      i = start - 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

function unquote(s: string): string {
  const t = s.trim();
  const q = t[0];
  if ((q === "`" || q === "'" || q === '"') && t.endsWith(q)) return t.slice(1, -1).split(q + q).join(q);
  return t;
}

const PRIV_ALIAS: Record<string, string> = { "DELETE VERSIONING ROWS": "DELETE HISTORY", "ALL": "ALL PRIVILEGES" };

function normalPriv(raw: string): string {
  const m = /^([^(]+?)\s*(\(.*\))?$/.exec(raw.trim());
  if (!m) return raw.trim();
  const name = m[1].toUpperCase();
  return (PRIV_ALIAS[name] ?? name) + (m[2] ? ` ${m[2]}` : "");
}

function mysqlScope(text: string): Scope | null {
  let t = text.trim();
  let kind: ScopeKind = "table";
  const m = /^(TABLE|FUNCTION|PROCEDURE)\s+/i.exec(t);
  if (m) {
    kind = m[1].toLowerCase() as ScopeKind;
    t = t.slice(m[0].length);
  }
  const parts = splitTop(t, ".");
  if (parts.length !== 2) return null;
  if (parts[1].trim() !== "*") return { kind, db: unquote(parts[0]), name: unquote(parts[1]) };
  if (parts[0].trim() === "*") return { kind: "global", db: "", name: "" };
  return { kind: "database", db: unquote(parts[0]), name: "" };
}

/** `known` expands ALL PRIVILEGES into the names the server has for that scope. */
export function parseMysqlGrants(lines: string[], known: (k: ScopeKind) => string[]): AccountGrants {
  const out: AccountGrants = { scopes: [], roles: [], other: [] };
  for (const line of lines) {
    // MariaDB adds the default role here; it is read and edited with the limits.
    if (/^SET DEFAULT ROLE\b/i.test(line.trim())) continue;
    const body = /^GRANT\s+(.*)$/is.exec(line.trim())?.[1];
    const [head, ...tail] = splitTop(body ?? "", " TO ");
    if (!body || tail.length === 0) {
      out.other.push(hideHashes(line));
      continue;
    }
    const rest = tail.join(" TO ");
    const [list, on] = splitTop(head, " ON ");
    if (on === undefined) {
      for (const r of splitTop(list, ",")) {
        out.roles.push({
          ref: r.trim(),
          label: splitTop(r, "@").map(unquote).join("@").replace(/@%$/, ""),
          admin: /\sWITH ADMIN OPTION/i.test(rest),
        });
      }
      continue;
    }
    const scope = mysqlScope(on);
    const privs = splitTop(list, ",").map(normalPriv);
    if (!scope || privs.includes("PROXY")) {
      out.other.push(hideHashes(line));
      continue;
    }
    // MySQL 8 reports static and dynamic global privileges on separate lines.
    let g = out.scopes.find((s) => scopeKey(s.scope) === scopeKey(scope));
    if (!g) {
      g = { scope, privs: [], grantOption: false };
      out.scopes.push(g);
    }
    for (const p of privs) {
      const names = p === "ALL PRIVILEGES" ? known(scope.kind) : p === "USAGE" ? [] : [p];
      for (const n of names) if (!g.privs.includes(n)) g.privs.push(n);
    }
    // Dynamic privileges have their own grant option; the scope's is the static one.
    if (/\sWITH\b.*\bGRANT OPTION/i.test(rest)) g.grantOption = true;
  }
  return out;
}

// ---- Which privileges a scope can have ------------------------------------------

const TABLE_PRIVS = [
  "SELECT", "INSERT", "UPDATE", "DELETE", "CREATE", "ALTER", "DROP", "INDEX", "REFERENCES", "TRIGGER",
  "CREATE VIEW", "SHOW VIEW", "DELETE HISTORY",
];
const DATABASE_PRIVS = [
  ...TABLE_PRIVS, "CREATE TEMPORARY TABLES", "LOCK TABLES", "EXECUTE", "CREATE ROUTINE", "ALTER ROUTINE",
  "SHOW CREATE ROUTINE", "EVENT",
];

/** From `SHOW PRIVILEGES`, so the list fits the server's own version. */
export function mysqlPrivileges(serverNames: string[]): (k: ScopeKind) => string[] {
  const names = serverNames.map(normalPriv);
  const has = new Set(names);
  const pick = (list: string[]) => list.filter((p) => has.has(p));
  return (k) => {
    switch (k) {
      case "global":
        return names.filter((p) => !["USAGE", "PROXY", "GRANT OPTION"].includes(p)).sort();
      case "database":
        return pick(DATABASE_PRIVS);
      case "table":
        return pick(TABLE_PRIVS);
      case "function":
      case "procedure":
        return pick(["EXECUTE", "ALTER ROUTINE"]);
      default:
        return [];
    }
  };
}

export function pgPrivileges(serverVersion: number): (k: ScopeKind) => string[] {
  return (k) => {
    switch (k) {
      case "database":
        return ["CONNECT", "CREATE", "TEMPORARY"];
      case "schema":
        return ["USAGE", "CREATE"];
      case "table":
        return [
          "SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER",
          ...(serverVersion >= 170000 ? ["MAINTAIN"] : []),
        ];
      case "sequence":
        return ["USAGE", "SELECT", "UPDATE"];
      case "function":
      case "procedure":
        return ["EXECUTE"];
      default:
        return [];
    }
  };
}

export const scopeKinds = (d: GrantDialect): ScopeKind[] =>
  isMysql(d)
    ? ["global", "database", "table", "function", "procedure"]
    : ["database", "schema", "table", "sequence", "function", "procedure"];

// ---- Reading PostgreSQL's catalogs ------------------------------------------------

/** Rows: kind, container, name, privilege, grantable. */
export function pgGrantsSql(role: string): string {
  const who = `(SELECT oid FROM pg_roles WHERE rolname = ${stringLiteral("postgres", role)})`;
  const pick = (kind: string, db: string, name: string, from: string, acl: string) =>
    `SELECT ${kind}, ${db}::text, ${name}::text, a.privilege_type::text, a.is_grantable::text ` +
    `FROM ${from}, LATERAL aclexplode(${acl}) a WHERE a.grantee = ${who}`;
  return [
    pick("'database'", "d.datname", "''", "pg_database d", "d.datacl"),
    pick("'schema'", "n.nspname", "''", "pg_namespace n", "n.nspacl"),
    pick(
      "CASE c.relkind WHEN 'S' THEN 'sequence' ELSE 'table' END",
      "n.nspname",
      "c.relname",
      "pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace",
      "c.relacl",
    ),
    pick(
      "CASE p.prokind WHEN 'p' THEN 'procedure' ELSE 'function' END",
      "n.nspname",
      "p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'",
      "pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace",
      "p.proacl",
    ),
    pick(
      "'column'",
      "n.nspname",
      "c.relname || '.' || t.attname",
      "pg_attribute t JOIN pg_class c ON c.oid = t.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace",
      "t.attacl",
    ),
  ].join("\nUNION ALL\n");
}

/** Rows: role, admin option. */
export const pgMembershipSql = (role: string) =>
  "SELECT r.rolname::text, bool_or(m.admin_option)::text FROM pg_auth_members m " +
  "JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member " +
  `WHERE u.rolname = ${stringLiteral("postgres", role)} GROUP BY 1 ORDER BY 1`;

const truthy = (s: string | null) => s === "true" || s === "t" || s === "1" || s === "Y";

export function parsePgGrants(rows: (string | null)[][], roles: (string | null)[][]): AccountGrants {
  const out: AccountGrants = { scopes: [], roles: [], other: [] };
  for (const [kind, db, name, priv, grantable] of rows) {
    if (!kind || !priv) continue;
    if (kind === "column") {
      out.other.push(`${priv} on column ${db}.${name}`);
      continue;
    }
    const scope: Scope = { kind: kind as ScopeKind, db: db ?? "", name: name ?? "" };
    const key = scopeKey(scope);
    let g = out.scopes.find((s) => scopeKey(s.scope) === key);
    if (!g) {
      g = { scope, privs: [], grantOption: true };
      out.scopes.push(g);
    }
    if (!g.privs.includes(priv)) g.privs.push(priv);
    if (!truthy(grantable)) {
      g.grantOption = false;
    }
  }
  for (const [role, admin] of roles) {
    if (role) out.roles.push({ ref: pg(role), label: role, admin: truthy(admin) });
  }
  return out;
}

// ---- Writing statements -------------------------------------------------------------

function scopeSql(d: GrantDialect, s: Scope): string {
  if (isMysql(d)) {
    switch (s.kind) {
      case "global":
        return "*.*";
      case "database":
        return `${bt(s.db)}.*`;
      case "function":
      case "procedure":
        return `${s.kind.toUpperCase()} ${bt(s.db)}.${bt(s.name)}`;
      default:
        return `${bt(s.db)}.${bt(s.name)}`;
    }
  }
  const word = s.kind.toUpperCase();
  if (s.kind === "database" || s.kind === "schema") return `${word} ${pg(s.db)}`;
  const args = /^([^(]*)(\(.*\))$/s.exec(s.name);
  if ((s.kind === "function" || s.kind === "procedure") && args) return `${word} ${pg(s.db)}.${pg(args[1])}${args[2]}`;
  return `${word} ${pg(s.db)}.${pg(s.name)}`;
}

/** SHOW GRANTS lists column names without quotes on some servers. */
function privSql(d: GrantDialect, p: string): string {
  const m = /^([^(]+?)\s*\((.*)\)$/s.exec(p);
  if (!m) return p;
  const q = isMysql(d) ? bt : pg;
  return `${m[1]} (${splitTop(m[2], ",").map((c) => q(unquote(c))).join(", ")})`;
}

/** GRANT / REVOKE statements that lead from one set of grants to the other. */
export function grantStatements(
  d: GrantDialect,
  account: string,
  before: ScopeGrant[],
  after: ScopeGrant[],
  known: (k: ScopeKind) => string[],
): string[] {
  const revokes: string[] = [];
  const grants: string[] = [];
  const keys = [...new Set([...before, ...after].map((g) => scopeKey(g.scope)))];
  for (const key of keys) {
    const b = before.find((g) => scopeKey(g.scope) === key);
    const a = after.find((g) => scopeKey(g.scope) === key);
    const scope = (a ?? b)!.scope;
    const on = scopeSql(d, scope);
    const had = b?.privs ?? [];
    const want = a?.privs ?? [];
    const all = known(scope.kind);
    const full = (xs: string[]) => all.length > 1 && all.every((p) => xs.includes(p));
    const list = (xs: string[]) => xs.map((p) => privSql(d, p)).join(", ");
    const removed = had.filter((p) => !want.includes(p));
    const added = want.filter((p) => !had.includes(p));
    const hadGo = !!b?.grantOption;
    const wantGo = !!a?.grantOption && (want.length > 0 || isMysql(d));

    if (removed.length) {
      const what = want.length === 0 && full(had) && had.length === all.length ? "ALL PRIVILEGES" : list(removed);
      revokes.push(`REVOKE ${what} ON ${on} FROM ${account}`);
    }
    if (isMysql(d)) {
      if (hadGo && !wantGo) revokes.push(`REVOKE GRANT OPTION ON ${on} FROM ${account}`);
      if (added.length || (wantGo && !hadGo)) {
        const extra = added.filter((p) => !all.includes(p));
        const what = !added.length
          ? "USAGE"
          : full(want) && !full(had) && extra.length === 0
            ? "ALL PRIVILEGES"
            : list(added);
        grants.push(`GRANT ${what} ON ${on} TO ${account}${wantGo && !hadGo ? " WITH GRANT OPTION" : ""}`);
      }
    } else {
      // Grantability belongs to each PostgreSQL privilege, not to the object.
      const kept = want.filter((p) => had.includes(p));
      if (hadGo && !wantGo && kept.length) {
        revokes.push(`REVOKE GRANT OPTION FOR ${list(kept)} ON ${on} FROM ${account}`);
      }
      const give = wantGo && !hadGo ? want : added;
      if (give.length) grants.push(`GRANT ${list(give)} ON ${on} TO ${account}${wantGo ? " WITH GRANT OPTION" : ""}`);
    }
  }
  return [...revokes, ...grants];
}

/** Role memberships. A role granted on MySQL 8 does nothing until it is a default role. */
export function roleStatements(
  d: GrantDialect,
  account: string,
  before: RoleGrant[],
  after: RoleGrant[],
): string[] {
  const out: string[] = [];
  for (const b of before) {
    if (!after.some((a) => a.ref === b.ref)) out.push(`REVOKE ${b.ref} FROM ${account}`);
  }
  let granted = false;
  for (const a of after) {
    const b = before.find((x) => x.ref === a.ref);
    if (!b || (a.admin && !b.admin)) {
      out.push(`GRANT ${a.ref} TO ${account}${a.admin ? " WITH ADMIN OPTION" : ""}`);
      granted ||= !b;
    } else if (b.admin && !a.admin) {
      if (d === "mysql") out.push(`REVOKE ${a.ref} FROM ${account}`, `GRANT ${a.ref} TO ${account}`);
      else out.push(`REVOKE ADMIN OPTION FOR ${a.ref} FROM ${account}`);
    }
  }
  if (granted && d === "mysql") out.push(`SET DEFAULT ROLE ALL TO ${account}`);
  return out;
}

// ---- Limits and attributes -----------------------------------------------------------

export interface MysqlLimits {
  /** "" none, ANY = SSL, X509, SPECIFIED = a particular certificate. */
  ssl: string;
  queries: number;
  updates: number;
  connections: number;
  userConnections: number;
  /** MariaDB only; null when the server has no such setting. */
  defaultRole: string | null;
}

export const mysqlLimitsSql = (user: string, host: string, mariadb: boolean) =>
  "SELECT ssl_type, max_questions, max_updates, max_connections, max_user_connections" +
  `${mariadb ? ", default_role" : ""} FROM mysql.user ` +
  `WHERE User = ${stringLiteral("mysql", user)} AND Host = ${stringLiteral("mysql", host)}`;

export function parseMysqlLimits(row: (string | null)[] | undefined): MysqlLimits | null {
  if (!row) return null;
  const n = (i: number) => Number(row[i] ?? 0) || 0;
  return {
    ssl: row[0] ?? "",
    queries: n(1),
    updates: n(2),
    connections: n(3),
    userConnections: n(4),
    defaultRole: row.length > 5 ? (row[5] ?? "") : null,
  };
}

export function mysqlLimitStatements(account: string, b: MysqlLimits, a: MysqlLimits): string[] {
  const out: string[] = [];
  const ssl = { "": "NONE", ANY: "SSL", X509: "X509" }[a.ssl];
  const parts = (
    [
      ["queries", "MAX_QUERIES_PER_HOUR"],
      ["updates", "MAX_UPDATES_PER_HOUR"],
      ["connections", "MAX_CONNECTIONS_PER_HOUR"],
      ["userConnections", "MAX_USER_CONNECTIONS"],
    ] as const
  ).flatMap(([k, word]) => (a[k] !== b[k] ? [`${word} ${Math.max(0, Math.trunc(a[k]))}`] : []));
  const require = a.ssl !== b.ssl && ssl ? ` REQUIRE ${ssl}` : "";
  if (require || parts.length) {
    out.push(`ALTER USER ${account}${require}${parts.length ? ` WITH ${parts.join(" ")}` : ""}`);
  }
  if (a.defaultRole !== null && a.defaultRole !== b.defaultRole) {
    out.push(`SET DEFAULT ROLE ${a.defaultRole ? stringLiteral("mysql", a.defaultRole) : "NONE"} FOR ${account}`);
  }
  return out;
}

export const PG_FLAGS = [
  ["login", "LOGIN", "Can log in"],
  ["superuser", "SUPERUSER", "Superuser (bypasses every check)"],
  ["createdb", "CREATEDB", "Can create databases"],
  ["createrole", "CREATEROLE", "Can create roles"],
  ["replication", "REPLICATION", "Can start replication"],
  ["bypassrls", "BYPASSRLS", "Bypasses row-level security"],
] as const;

export type PgFlag = (typeof PG_FLAGS)[number][0];

export interface PgAttributes {
  flags: Record<PgFlag, boolean>;
  /** -1 = no limit. */
  connectionLimit: number;
  /** "" = never expires. */
  validUntil: string;
}

export const pgAttributesSql = (role: string) =>
  "SELECT rolcanlogin::text, rolsuper::text, rolcreatedb::text, rolcreaterole::text, rolreplication::text, " +
  "rolbypassrls::text, rolconnlimit::text, rolvaliduntil::text " +
  `FROM pg_roles WHERE rolname = ${stringLiteral("postgres", role)}`;

export function parsePgAttributes(row: (string | null)[] | undefined): PgAttributes | null {
  if (!row) return null;
  return {
    flags: Object.fromEntries(PG_FLAGS.map(([id], i) => [id, truthy(row[i])])) as Record<PgFlag, boolean>,
    connectionLimit: Number(row[6] ?? -1),
    validUntil: row[7] && row[7] !== "infinity" ? row[7] : "",
  };
}

export function pgAttributeStatements(role: string, b: PgAttributes, a: PgAttributes): string[] {
  const parts: string[] = PG_FLAGS.flatMap(([id, word]) =>
    a.flags[id] !== b.flags[id] ? [a.flags[id] ? word : `NO${word}`] : [],
  );
  if (a.connectionLimit !== b.connectionLimit) parts.push(`CONNECTION LIMIT ${Math.max(-1, Math.trunc(a.connectionLimit))}`);
  if (a.validUntil.trim() !== b.validUntil.trim()) {
    parts.push(`VALID UNTIL ${stringLiteral("postgres", a.validUntil.trim() || "infinity")}`);
  }
  return parts.length ? [`ALTER ROLE ${pg(role)} ${parts.join(" ")}`] : [];
}

export const dropAccountSql = (d: GrantDialect, account: string, isRole: boolean) =>
  `DROP ${d === "postgres" || isRole ? "ROLE" : "USER"} ${account}`;

/** Privileges in the order and groups they are shown. */
export function groupPrivileges(privs: string[]): { label: string; privs: string[] }[] {
  const data = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "EXECUTE", "USAGE", "CONNECT"];
  const structure = [
    "CREATE", "ALTER", "DROP", "INDEX", "REFERENCES", "TRIGGER", "CREATE VIEW", "SHOW VIEW", "CREATE ROUTINE",
    "ALTER ROUTINE", "SHOW CREATE ROUTINE", "EVENT", "TEMPORARY", "CREATE TEMPORARY TABLES", "LOCK TABLES", "DELETE HISTORY",
    "MAINTAIN",
  ];
  const by = (order: string[]) => (a: string, b: string) => order.indexOf(a) - order.indexOf(b);
  const columns = privs.filter((p) => p.includes("("));
  const rest = privs.filter((p) => !p.includes("("));
  return [
    { label: "Data", privs: rest.filter((p) => data.includes(p)).sort(by(data)) },
    { label: "Structure", privs: rest.filter((p) => structure.includes(p)).sort(by(structure)) },
    { label: "Administration", privs: rest.filter((p) => !data.includes(p) && !structure.includes(p)).sort() },
    { label: "Single columns", privs: columns },
  ].filter((g) => g.privs.length > 0);
}
