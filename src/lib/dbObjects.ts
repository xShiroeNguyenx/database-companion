// Routines (parameters, call statements), create-object templates and
// CREATE DATABASE. Everything here only *builds* SQL; the UI opens it in a
// query tab or previews it before anything runs.

import type { Engine, NamespacePath } from "../types/db";
import { isNumericType, qualifiedName, quoteIdent, stringLiteral } from "./sqlLiteral";

const isMysql = (e: Engine) => e === "mysql" || e === "mariadb";

export type RoutineKind = "procedure" | "function";

export interface RoutineParam {
  mode: "IN" | "OUT" | "INOUT";
  name: string;
  type: string;
}

/** One callable signature (PostgreSQL routines can be overloaded). */
export interface RoutineSignature {
  specificName: string;
  params: RoutineParam[];
}

/** Namespace the routine lives in, as information_schema names it. */
function schemaOf(engine: Engine, ns: NamespacePath): string {
  return (isMysql(engine) ? ns.database : ns.schema) ?? (engine === "postgres" ? "public" : "");
}

/**
 * Parameters of a routine from information_schema — the same views on MySQL,
 * MariaDB and PostgreSQL. One row per parameter; a routine without
 * parameters still yields one row (NULL parameter columns).
 */
export function routineParamsSql(engine: Engine, ns: NamespacePath, name: string): string {
  const lit = (s: string) => stringLiteral(engine, s);
  return (
    "SELECT r.specific_name, p.parameter_mode, p.parameter_name, p.data_type " +
    "FROM information_schema.routines r " +
    "LEFT JOIN information_schema.parameters p " +
    "ON p.specific_schema = r.specific_schema AND p.specific_name = r.specific_name " +
    "AND p.ordinal_position > 0 " +
    `WHERE r.routine_schema = ${lit(schemaOf(engine, ns))} AND r.routine_name = ${lit(name)} ` +
    "ORDER BY r.specific_name, p.ordinal_position"
  );
}

/** Group parameter rows (as text cells) into signatures. */
export function parseRoutineParams(rows: (string | null)[][]): RoutineSignature[] {
  const out: RoutineSignature[] = [];
  for (const [specific, mode, name, type] of rows) {
    const key = specific ?? "";
    let sig = out.find((s) => s.specificName === key);
    if (!sig) {
      sig = { specificName: key, params: [] };
      out.push(sig);
    }
    if (name === null && mode === null) continue; // routine without parameters
    const m = (mode ?? "IN").toUpperCase();
    sig.params.push({
      mode: m === "OUT" || m === "INOUT" ? m : "IN",
      name: name ?? `arg${sig.params.length + 1}`,
      type: type ?? "",
    });
  }
  return out;
}

/** A typed argument: NULL, a bare number for numeric parameters, else a string. */
export function argLiteral(engine: Engine, value: string, type: string): string {
  const v = value.trim();
  if (/^null$/i.test(v)) return "NULL";
  if (isNumericType(type) && /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(v)) return v;
  if (/^bool/i.test(type) && /^(true|false)$/i.test(v)) return v.toUpperCase();
  return stringLiteral(engine, value);
}

/** MySQL session variable used to receive an OUT/INOUT parameter. */
const outVar = (name: string) => `@${name.replace(/[^A-Za-z0-9_]/g, "_")}`;

/**
 * Statement(s) that call a routine with the given argument texts (keyed by
 * parameter name). MySQL OUT/INOUT parameters go through session variables
 * that are selected afterwards; PostgreSQL procedures receive NULL for OUT.
 */
export function routineCallSql(
  engine: Engine,
  ns: NamespacePath,
  name: string,
  kind: RoutineKind,
  params: RoutineParam[],
  values: Record<string, string>,
): string {
  const target = qualifiedName(engine, ns, name);
  if (isMysql(engine)) {
    const pre: string[] = [];
    const args = params.map((p) => {
      if (p.mode === "IN") return argLiteral(engine, values[p.name] ?? "", p.type);
      const v = outVar(p.name);
      if (p.mode === "INOUT") pre.push(`SET ${v} = ${argLiteral(engine, values[p.name] ?? "", p.type)};`);
      return v;
    });
    if (kind === "function") return `SELECT ${target}(${args.join(", ")}) AS ${quoteIdent(engine, name)};`;
    const outs = params.filter((p) => p.mode !== "IN").map((p) => outVar(p.name));
    const call = `CALL ${target}(${args.join(", ")});`;
    return [...pre, call, ...(outs.length ? [`SELECT ${outs.join(", ")};`] : [])].join("\n");
  }
  // PostgreSQL
  if (kind === "function") {
    const args = params
      .filter((p) => p.mode !== "OUT")
      .map((p) => argLiteral(engine, values[p.name] ?? "", p.type));
    return `SELECT * FROM ${target}(${args.join(", ")});`;
  }
  const args = params.map((p) =>
    p.mode === "OUT" ? "NULL" : argLiteral(engine, values[p.name] ?? "", p.type),
  );
  return `CALL ${target}(${args.join(", ")});`;
}

// ---- Create-object templates ----------------------------------------------------

export type TemplateKind = "view" | "procedure" | "function" | "trigger" | "event";

/** Which object kinds an engine can create from a template. */
export function templateKinds(engine: Engine): TemplateKind[] {
  if (isMysql(engine)) return ["view", "procedure", "function", "trigger", "event"];
  if (engine === "postgres") return ["view", "procedure", "function", "trigger"];
  if (engine === "sqlite") return ["view", "trigger"];
  return [];
}

/** A starting point for CREATE <kind>, qualified with the namespace. */
export function objectTemplate(engine: Engine, kind: TemplateKind, ns: NamespacePath): string {
  const q = (n: string) => qualifiedName(engine, ns, n);
  if (isMysql(engine)) {
    switch (kind) {
      case "view":
        return `CREATE VIEW ${q("new_view")} AS\nSELECT *\nFROM ${q("some_table")};`;
      case "procedure":
        return [
          "DELIMITER $$",
          `CREATE PROCEDURE ${q("new_procedure")}(IN p_id INT)`,
          "BEGIN",
          `  SELECT * FROM ${q("some_table")} WHERE id = p_id;`,
          "END$$",
          "DELIMITER ;",
        ].join("\n");
      case "function":
        return [
          "DELIMITER $$",
          `CREATE FUNCTION ${q("new_function")}(p_value INT)`,
          "RETURNS INT",
          "DETERMINISTIC",
          "BEGIN",
          "  RETURN p_value * 2;",
          "END$$",
          "DELIMITER ;",
        ].join("\n");
      case "trigger":
        return [
          "DELIMITER $$",
          `CREATE TRIGGER ${q("new_trigger")}`,
          `BEFORE INSERT ON ${q("some_table")}`,
          "FOR EACH ROW",
          "BEGIN",
          "  SET NEW.created_at = NOW();",
          "END$$",
          "DELIMITER ;",
        ].join("\n");
      case "event":
        return [
          "DELIMITER $$",
          `CREATE EVENT ${q("new_event")}`,
          "ON SCHEDULE EVERY 1 DAY",
          "DO",
          "BEGIN",
          `  DELETE FROM ${q("some_table")} WHERE created_at < NOW() - INTERVAL 30 DAY;`,
          "END$$",
          "DELIMITER ;",
        ].join("\n");
    }
  }
  if (engine === "postgres") {
    switch (kind) {
      case "view":
        return `CREATE VIEW ${q("new_view")} AS\nSELECT *\nFROM ${q("some_table")};`;
      case "procedure":
        return [
          `CREATE PROCEDURE ${q("new_procedure")}(p_id integer)`,
          "LANGUAGE plpgsql",
          "AS $$",
          "BEGIN",
          `  UPDATE ${q("some_table")} SET updated_at = now() WHERE id = p_id;`,
          "END;",
          "$$;",
        ].join("\n");
      case "function":
        return [
          `CREATE FUNCTION ${q("new_function")}(p_value integer)`,
          "RETURNS integer",
          "LANGUAGE plpgsql",
          "AS $$",
          "BEGIN",
          "  RETURN p_value * 2;",
          "END;",
          "$$;",
        ].join("\n");
      case "trigger":
        return [
          `CREATE FUNCTION ${q("set_updated_at")}()`,
          "RETURNS trigger",
          "LANGUAGE plpgsql",
          "AS $$",
          "BEGIN",
          "  NEW.updated_at := now();",
          "  RETURN NEW;",
          "END;",
          "$$;",
          "",
          `CREATE TRIGGER ${quoteIdent(engine, "new_trigger")}`,
          `BEFORE UPDATE ON ${q("some_table")}`,
          "FOR EACH ROW",
          `EXECUTE FUNCTION ${q("set_updated_at")}();`,
        ].join("\n");
      case "event":
        return "-- PostgreSQL has no events; schedule jobs with pg_cron or an external scheduler.";
    }
  }
  // SQLite: only the new object's name carries the schema. A trigger's ON
  // table and the tables in its body must be unqualified (they resolve in the
  // trigger's own schema), and a view may only use its own schema's tables.
  const bare = (n: string) => quoteIdent(engine, n);
  switch (kind) {
    case "view":
      return `CREATE VIEW ${q("new_view")} AS\nSELECT *\nFROM ${bare("some_table")};`;
    case "trigger":
      return [
        `CREATE TRIGGER ${q("new_trigger")}`,
        `AFTER UPDATE ON ${bare("some_table")}`,
        "FOR EACH ROW",
        "BEGIN",
        `  UPDATE ${bare("some_table")} SET updated_at = CURRENT_TIMESTAMP WHERE rowid = NEW.rowid;`,
        "END;",
      ].join("\n");
    default:
      return `-- SQLite does not support CREATE ${kind.toUpperCase()}.`;
  }
}

// ---- CREATE DATABASE ---------------------------------------------------------------

export interface CreateDatabaseOpts {
  /** MySQL character set / PostgreSQL encoding. */
  charset?: string;
  /** MySQL collation / PostgreSQL LC_COLLATE. */
  collation?: string;
  /** PostgreSQL template database. */
  template?: string;
}

/** Simple identifier rule for option values that are spliced in unquoted. */
const OPTION_RE = /^[A-Za-z0-9_.-]+$/;

/** CREATE DATABASE, or an error message when the input cannot be used. */
export function createDatabaseSql(
  engine: Engine,
  name: string,
  opts: CreateDatabaseOpts,
): { sql: string } | { error: string } {
  const n = name.trim();
  if (!n) return { error: "Enter a database name." };
  if (n.length > 63) return { error: "Database names are limited to 63 characters." };
  for (const [label, v] of Object.entries(opts)) {
    if (v && !OPTION_RE.test(v)) return { error: `Invalid ${label}: ${v}` };
  }
  const id = quoteIdent(engine, n);
  if (isMysql(engine)) {
    let sql = `CREATE DATABASE ${id}`;
    if (opts.charset) sql += ` CHARACTER SET ${opts.charset}`;
    if (opts.collation) sql += ` COLLATE ${opts.collation}`;
    return { sql };
  }
  if (engine === "postgres") {
    const parts: string[] = [];
    if (opts.template) parts.push(`TEMPLATE ${quoteIdent(engine, opts.template)}`);
    if (opts.charset) parts.push(`ENCODING ${stringLiteral(engine, opts.charset)}`);
    if (opts.collation) parts.push(`LC_COLLATE ${stringLiteral(engine, opts.collation)}`);
    return { sql: `CREATE DATABASE ${id}${parts.length ? ` ${parts.join(" ")}` : ""}` };
  }
  return { error: "This engine has no CREATE DATABASE (SQLite databases are files)." };
}
