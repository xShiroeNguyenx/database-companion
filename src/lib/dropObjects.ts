// DROP and TRUNCATE statements for the tree. Only text is built here: the
// dialog shows it and runs it once the user agrees.

import type { Engine, NamespacePath } from "../types/db";
import { qualifiedName, quoteIdent, stringLiteral } from "./sqlLiteral";

const isMysql = (e: Engine) => e === "mysql" || e === "mariadb";

export const DROP_KINDS = ["view", "procedure", "function", "trigger", "event"];

/**
 * PostgreSQL needs more than a name: routines can share one (the arguments
 * tell them apart) and a trigger belongs to a table. One row per object, with
 * the text that follows `DROP <kind>`.
 */
export function dropTargetsSql(engine: Engine, ns: NamespacePath, kind: string, name: string): string | null {
  if (engine !== "postgres") return null;
  const where = `n.nspname = ${stringLiteral(engine, ns.schema ?? "public")}`;
  const lit = stringLiteral(engine, name);
  if (kind === "function" || kind === "procedure") {
    return (
      "SELECT format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) " +
      "FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace " +
      `WHERE ${where} AND p.proname = ${lit} AND p.prokind = '${kind === "function" ? "f" : "p"}' ORDER BY 1`
    );
  }
  if (kind === "trigger") {
    return (
      "SELECT format('%I ON %I.%I', t.tgname, n.nspname, c.relname) " +
      "FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace " +
      `WHERE ${where} AND t.tgname = ${lit} AND NOT t.tgisinternal ORDER BY 1`
    );
  }
  return null;
}

/** `targets` come from `dropTargetsSql`; without them the qualified name is used. */
export function dropObjectSql(
  engine: Engine,
  ns: NamespacePath,
  kind: string,
  name: string,
  targets: string[] | null,
  cascade: boolean,
): string[] {
  if (!DROP_KINDS.includes(kind)) return [];
  const tail = cascade && engine === "postgres" ? " CASCADE" : "";
  return (targets ?? [qualifiedName(engine, ns, name)]).map((t) => `DROP ${kind.toUpperCase()} ${t}${tail}`);
}

export interface TablesOp {
  op: "drop" | "empty";
  /** MySQL, SQLite: do not check foreign keys meanwhile. */
  ignoreKeys: boolean;
  /** PostgreSQL. */
  cascade: boolean;
}

export function tablesSql(engine: Engine, ns: NamespacePath, tables: string[], o: TablesOp): string[] {
  if (tables.length === 0) return [];
  const names = tables.map((t) => qualifiedName(engine, ns, t));
  if (engine === "postgres") {
    const tail = o.cascade ? " CASCADE" : "";
    return [`${o.op === "drop" ? "DROP" : "TRUNCATE"} TABLE ${names.join(", ")}${tail}`];
  }
  if (isMysql(engine)) {
    return [
      // The backend gives a script that starts with SET a connection of its own.
      ...(o.ignoreKeys ? ["SET foreign_key_checks = 0"] : []),
      ...(o.op === "drop" ? [`DROP TABLE ${names.join(", ")}`] : names.map((n) => `TRUNCATE TABLE ${n}`)),
    ];
  }
  // SQLite ignores the pragma inside a transaction, so it goes around it.
  const body = ["BEGIN", ...names.map((n) => `${o.op === "drop" ? "DROP TABLE" : "DELETE FROM"} ${n}`), "COMMIT"];
  return o.ignoreKeys ? ["PRAGMA foreign_keys = off", ...body, "PRAGMA foreign_keys = on"] : body;
}

const SYSTEM: Partial<Record<Engine, RegExp>> = {
  mysql: /^(mysql|sys|information_schema|performance_schema)$/i,
  mariadb: /^(mysql|sys|information_schema|performance_schema)$/i,
  postgres: /^(pg_.*|information_schema)$/,
};

/** The database (MySQL) or schema (PostgreSQL) the tree may offer to drop. */
export function droppableNamespace(engine: Engine, ns: NamespacePath): string | null {
  const name = isMysql(engine) ? ns.database : engine === "postgres" ? ns.schema : null;
  return name && !SYSTEM[engine]!.test(name) ? name : null;
}

export function dropNamespaceSql(engine: Engine, name: string, cascade: boolean): string[] {
  return isMysql(engine)
    ? [`DROP DATABASE ${quoteIdent(engine, name)}`]
    : [`DROP SCHEMA ${quoteIdent(engine, name)}${cascade ? " CASCADE" : ""}`];
}
