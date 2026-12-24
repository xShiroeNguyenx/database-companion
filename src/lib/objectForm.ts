// Views, routines, triggers and events of MySQL/MariaDB as form fields, and
// how to save them. Neither server can change a routine or trigger in place,
// so saving replaces it; the plan says how to do that without losing it.

import type { Engine, NamespacePath } from "../types/db";
import { qualifiedName, quoteIdent, stringLiteral } from "./sqlLiteral";

export type FormKind = "view" | "procedure" | "function" | "trigger" | "event";

export interface ObjectForm {
  kind: FormKind;
  name: string;
  /** Account as the server prints it: `user@host`. Empty = whoever saves. */
  definer: string;
  /** Statement after AS / DO / the header, without a final semicolon. */
  body: string;
  comment: string;
  /** Settings the object was created under and keeps; null = the server's. */
  sqlMode: string | null;
  timeZone: string | null;
  security: "DEFINER" | "INVOKER";
  // view
  algorithm: string;
  checkOption: "NONE" | "LOCAL" | "CASCADED";
  // routines
  /** Parameter list as written between the parentheses. */
  params: string;
  returns: string;
  deterministic: boolean;
  dataAccess: string;
  // trigger
  table: string;
  timing: "BEFORE" | "AFTER";
  event: "INSERT" | "UPDATE" | "DELETE";
  /** Keeps the firing order among triggers for the same table and event. */
  position: string;
  // event
  recurring: boolean;
  at: string;
  every: string;
  unit: string;
  starts: string;
  ends: string;
  /** ENABLED, DISABLED, or a replica-side state that is kept as it is. */
  status: string;
  preserve: boolean;
}

export const DATA_ACCESS = ["CONTAINS SQL", "NO SQL", "READS SQL DATA", "MODIFIES SQL DATA"];
export const INTERVAL_UNITS = [
  "MINUTE", "HOUR", "DAY", "WEEK", "MONTH", "QUARTER", "YEAR", "SECOND", "DAY_HOUR", "DAY_MINUTE", "DAY_SECOND",
  "HOUR_MINUTE", "HOUR_SECOND", "MINUTE_SECOND", "YEAR_MONTH",
];

export function blankForm(kind: FormKind): ObjectForm {
  const body: Record<FormKind, string> = {
    view: "SELECT *\nFROM some_table",
    procedure: "BEGIN\n  \nEND",
    function: "BEGIN\n  RETURN 0;\nEND",
    trigger: "BEGIN\n  \nEND",
    event: "BEGIN\n  \nEND",
  };
  return {
    kind,
    name: "",
    definer: "",
    body: body[kind],
    comment: "",
    sqlMode: null,
    timeZone: null,
    security: "DEFINER",
    algorithm: "UNDEFINED",
    checkOption: "NONE",
    params: "",
    returns: "INT",
    deterministic: false,
    dataAccess: "CONTAINS SQL",
    table: "",
    timing: "BEFORE",
    event: "INSERT",
    position: "",
    recurring: true,
    at: "",
    every: "1",
    unit: "DAY",
    starts: "",
    ends: "",
    status: "ENABLED",
    preserve: false,
  };
}

/** One row describing an existing object; `parseForm` reads it. */
export function formSql(kind: FormKind, ns: NamespacePath, name: string): string {
  const db = stringLiteral("mysql", ns.database ?? "");
  const n = stringLiteral("mysql", name);
  switch (kind) {
    case "view":
      return (
        "SELECT DEFINER, VIEW_DEFINITION, SECURITY_TYPE, CHECK_OPTION FROM information_schema.VIEWS " +
        `WHERE TABLE_SCHEMA = ${db} AND TABLE_NAME = ${n}`
      );
    case "procedure":
    case "function":
      return (
        "SELECT DEFINER, ROUTINE_DEFINITION, SECURITY_TYPE, IS_DETERMINISTIC, SQL_DATA_ACCESS, ROUTINE_COMMENT, SQL_MODE " +
        `FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ${db} AND ROUTINE_NAME = ${n} ` +
        `AND ROUTINE_TYPE = '${kind.toUpperCase()}'`
      );
    case "trigger": {
      const sibling = (offset: string) =>
        "(SELECT s.TRIGGER_NAME FROM information_schema.TRIGGERS s WHERE s.TRIGGER_SCHEMA = t.TRIGGER_SCHEMA " +
        "AND s.EVENT_OBJECT_TABLE = t.EVENT_OBJECT_TABLE AND s.ACTION_TIMING = t.ACTION_TIMING " +
        `AND s.EVENT_MANIPULATION = t.EVENT_MANIPULATION AND s.ACTION_ORDER = t.ACTION_ORDER ${offset} LIMIT 1)`;
      return (
        "SELECT t.DEFINER, t.ACTION_STATEMENT, t.EVENT_OBJECT_TABLE, t.ACTION_TIMING, t.EVENT_MANIPULATION, " +
        `${sibling("- 1")}, ${sibling("+ 1")}, t.SQL_MODE FROM information_schema.TRIGGERS t ` +
        `WHERE t.TRIGGER_SCHEMA = ${db} AND t.TRIGGER_NAME = ${n}`
      );
    }
    case "event":
      return (
        "SELECT DEFINER, EVENT_DEFINITION, EVENT_TYPE, CAST(EXECUTE_AT AS CHAR), INTERVAL_VALUE, INTERVAL_FIELD, " +
        "CAST(STARTS AS CHAR), CAST(ENDS AS CHAR), STATUS, ON_COMPLETION, EVENT_COMMENT, SQL_MODE, TIME_ZONE " +
        `FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ${db} AND EVENT_NAME = ${n}`
      );
  }
}

const CHARACTERISTIC =
  /^\s*(?:(?:NOT\s+)?DETERMINISTIC|CONTAINS SQL|NO SQL|READS SQL DATA|MODIFIES SQL DATA|LANGUAGE SQL|SQL SECURITY (?:DEFINER|INVOKER)|COMMENT '(?:[^'\\]|\\[^]|'')*')[ \t]*\r?\n/i;

/**
 * The parameter list, RETURNS type and body from SHOW CREATE.
 * information_schema has the first two in pieces, without character sets, and
 * rewrites the string literals of the body.
 */
export function routineHeader(ddl: string): { params: string; returns: string; body: string } | null {
  const m = /\b(?:PROCEDURE|FUNCTION)\s+(?:`(?:[^`]|``)+`\s*\.\s*)?(?:`(?:[^`]|``)+`|[^\s(`]+)\s*\(/i.exec(ddl);
  if (!m) return null;
  let depth = 1;
  let quote = "";
  let i = m.index + m[0].length;
  const start = i;
  for (; i < ddl.length && depth > 0; i++) {
    const c = ddl[i];
    if (quote) {
      if (c === "\\" && quote !== "`") i++;
      else if (c === quote) quote = "";
    } else if (c === "'" || c === '"' || c === "`") quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
  }
  if (depth !== 0) return null;
  const returns = /^\s*RETURNS\s+([^\n]+)/i.exec(ddl.slice(i));
  let body = ddl.slice(i + (returns?.[0].length ?? 0));
  for (let c = CHARACTERISTIC.exec(body); c; c = CHARACTERISTIC.exec(body)) body = body.slice(c[0].length);
  return { params: ddl.slice(start, i - 1).trim(), returns: returns?.[1].trim() ?? "", body: body.trim() };
}

export function parseForm(
  kind: FormKind,
  name: string,
  row: (string | null)[] | undefined,
  ddl: string,
): ObjectForm | null {
  if (!row) return null;
  const s = (i: number) => row[i] ?? "";
  // Without a body (NULL, or empty for views) the account may see that the
  // object exists, not its text.
  if (!row[1]) return null;
  const f: ObjectForm = { ...blankForm(kind), name, definer: s(0), body: s(1).replace(/;\s*$/, "") };
  switch (kind) {
    case "view":
      f.security = s(2) === "INVOKER" ? "INVOKER" : "DEFINER";
      f.checkOption = s(3) === "LOCAL" ? "LOCAL" : s(3) === "CASCADED" ? "CASCADED" : "NONE";
      f.algorithm = /\bALGORITHM\s*=\s*(\w+)/i.exec(ddl)?.[1].toUpperCase() ?? "UNDEFINED";
      return f;
    case "procedure":
    case "function": {
      const head = routineHeader(ddl);
      if (!head) return null;
      return {
        ...f,
        ...head,
        security: s(2) === "INVOKER" ? "INVOKER" : "DEFINER",
        deterministic: s(3) === "YES",
        dataAccess: DATA_ACCESS.includes(s(4)) ? s(4) : "CONTAINS SQL",
        comment: s(5),
        sqlMode: s(6),
      };
    }
    case "trigger": {
      const [before, after] = [s(5), s(6)];
      return {
        ...f,
        table: s(2),
        timing: s(3) === "AFTER" ? "AFTER" : "BEFORE",
        event: s(4) as ObjectForm["event"],
        sqlMode: s(7),
        position: before
          ? `FOLLOWS ${quoteIdent("mysql", before)}`
          : after
            ? `PRECEDES ${quoteIdent("mysql", after)}`
            : "",
      };
    }
    case "event":
      return {
        ...f,
        recurring: s(2) === "RECURRING",
        at: s(3),
        every: s(4).replace(/^'|'$/g, "") || "1",
        unit: s(5) || "DAY",
        starts: s(6),
        ends: s(7),
        status: s(8) || "ENABLED",
        preserve: s(9) === "PRESERVE",
        comment: s(10),
        sqlMode: s(11),
        timeZone: s(12) || null,
      };
  }
}

export function formProblems(f: ObjectForm): string[] {
  const out: string[] = [];
  if (!f.name.trim()) out.push(`The ${f.kind} needs a name.`);
  if (!f.body.trim()) out.push(f.kind === "view" ? "The view needs a SELECT." : "The body is empty.");
  if (f.kind === "function" && !f.returns.trim()) out.push("A function needs a return type.");
  if (f.kind === "trigger" && !f.table.trim()) out.push("Choose the table that fires the trigger.");
  if (f.kind === "event" && f.recurring && !/^\d[\d:. -]*$/.test(f.every.trim())) {
    out.push("The interval must be a number.");
  }
  if (f.kind === "event" && !f.recurring && !f.at.trim()) out.push("Enter when the event runs.");
  return out;
}

function definerSql(definer: string): string {
  if (!definer.trim()) return "";
  const at = definer.lastIndexOf("@");
  const q = (s: string) => quoteIdent("mysql", s);
  return ` DEFINER=${at < 0 ? q(definer) : `${q(definer.slice(0, at))}@${q(definer.slice(at + 1))}`}`;
}

/** The complete CREATE statement, without a terminator. */
export function formCreateSql(ns: NamespacePath, f: ObjectForm, orReplace = false): string {
  const engine: Engine = "mysql";
  const name = qualifiedName(engine, ns, f.name.trim());
  const str = (s: string) => stringLiteral(engine, s);
  const create = `CREATE${orReplace ? " OR REPLACE" : ""}`;
  const definer = definerSql(f.definer);
  const body = f.body.trim().replace(/;$/, "");
  switch (f.kind) {
    case "view":
      return (
        `${create} ALGORITHM=${f.algorithm}${definer} SQL SECURITY ${f.security} VIEW ${name} AS\n${body}` +
        (f.checkOption === "NONE" ? "" : `\nWITH ${f.checkOption} CHECK OPTION`)
      );
    case "procedure":
    case "function":
      return [
        `${create}${definer} ${f.kind.toUpperCase()} ${name}(${f.params.trim()})`,
        ...(f.kind === "function" ? [`RETURNS ${f.returns.trim()}`] : []),
        `${f.deterministic ? "" : "NOT "}DETERMINISTIC`,
        f.dataAccess,
        `SQL SECURITY ${f.security}`,
        ...(f.comment ? [`COMMENT ${str(f.comment)}`] : []),
        body,
      ].join("\n");
    case "trigger":
      return (
        `${create}${definer} TRIGGER ${name}\n${f.timing} ${f.event} ON ${qualifiedName(engine, ns, f.table)}\n` +
        `FOR EACH ROW${f.position ? ` ${f.position}` : ""}\n${body}`
      );
    case "event": {
      const time = (s: string) => (/^[\d\s:.T-]+$/.test(s.trim()) ? str(s.trim()) : s.trim());
      const every = f.every.trim();
      const schedule = f.recurring
        ? `EVERY ${/^\d+$/.test(every) ? every : str(every)} ${f.unit}` +
          (f.starts.trim() ? ` STARTS ${time(f.starts)}` : "") +
          (f.ends.trim() ? ` ENDS ${time(f.ends)}` : "")
        : `AT ${time(f.at)}`;
      const status = f.status === "ENABLED" ? "ENABLE" : f.status === "DISABLED" ? "DISABLE" : "DISABLE ON SLAVE";
      return [
        `${create}${definer} EVENT ${name}`,
        `ON SCHEDULE ${schedule}`,
        `ON COMPLETION ${f.preserve ? "" : "NOT "}PRESERVE`,
        status,
        ...(f.comment ? [`COMMENT ${str(f.comment)}`] : []),
        `DO ${body}`,
      ].join("\n");
    }
  }
}

export interface SavePlan {
  statements: string[];
  /** Puts the old object back if creating the new one fails after the old one was dropped. */
  restore: string | null;
}

/**
 * `original` null = new object. MariaDB can replace every kind in one
 * statement and MySQL only views; the rest has to be dropped first there.
 */
export function savePlan(
  ns: NamespacePath,
  f: ObjectForm,
  original: ObjectForm | null,
  mariadb: boolean,
): SavePlan {
  if (!original) return { statements: [formCreateSql(ns, f)], restore: null };
  // The order clause names siblings of the old table and event.
  const sameSlot = f.table === original.table && f.timing === original.timing && f.event === original.event;
  const next = sameSlot ? f : { ...f, position: "" };
  const drop = `DROP ${f.kind.toUpperCase()} ${qualifiedName("mysql", ns, original.name)}`;
  if (f.name.trim() !== original.name) return { statements: [formCreateSql(ns, next), drop], restore: null };
  if (mariadb || f.kind === "view") return { statements: [formCreateSql(ns, next, true)], restore: null };
  return { statements: [drop, formCreateSql(ns, next)], restore: formCreateSql(ns, original) };
}

// ---- PostgreSQL and SQLite: the definition is edited as text ----------------------

/** Statements that apply edited DDL, all or nothing (both engines have transactional DDL). */
export function textPlan(
  engine: Engine,
  ns: NamespacePath,
  kind: string,
  name: string,
  ddl: string,
  recreate: boolean,
): string[] {
  const sql = ddl.trim().replace(/;$/, "");
  if (engine === "sqlite") {
    // SQLite stores the statement without the attached database it belongs to.
    const db = ns.database && ns.database.toLowerCase() !== "main" ? ns.database : null;
    const placed = db
      ? sql.replace(
          /^(\s*CREATE\s+(?:VIEW|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?)("(?:[^"]|"")+"|`(?:[^`]|``)+`|\[[^\]]+\]|[^\s."(]+)(?=[\s(])(?!\s*\.)/i,
          (_, head: string, ident: string) => `${head}${quoteIdent(engine, db)}.${ident}`,
        )
      : sql;
    return ["BEGIN", `DROP ${kind.toUpperCase()} ${qualifiedName(engine, ns, name)}`, placed, "COMMIT"];
  }
  if (kind === "trigger") return [sql.replace(/^\s*CREATE\s+TRIGGER\b/i, "CREATE OR REPLACE TRIGGER")];
  if (kind === "view" && recreate) return [`DROP VIEW ${qualifiedName(engine, ns, name)}`, sql];
  return [sql];
}
