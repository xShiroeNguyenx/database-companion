/**
 * Editing the result of a query: only when every row certainly comes from one
 * row of one table. The statement has to be a plain `SELECT … FROM table`, and
 * the result has to contain the table's whole key. Anything the parser does
 * not recognise makes the result (or the column) read-only.
 */

import type { ColumnMeta, Engine, EntityMeta, EntityPath, NamespacePath } from "../types/db";
import { segments } from "./sqlStatements";
import { tokenize, type Token } from "./sqlTokens";
import type { RowMapping } from "./rowChanges";

type Item =
  | { kind: "star" }
  /** `name` = the column, `label` = what the result calls it. */
  | { kind: "column"; name: string; label: string }
  | { kind: "computed" };

export interface SingleTable {
  /** Database or schema the statement names. */
  qualifier: string | null;
  table: string;
  items: Item[];
  /** The SELECT alone: what to run to read the rows again. */
  statement: string;
}

export interface EditableTarget extends RowMapping {
  statement: string;
  entity: EntityPath;
  /** The table's structure under the column names of the result. */
  meta: EntityMeta;
  readOnly: Set<string>;
}

/** Why a result is read-only, in words for the user. */
export interface NotEditable {
  reason: string;
}

const no = (reason: string): NotEditable => ({ reason });

/** Words that change what a row is, wherever they stand at the top level. */
const COMBINES = new Set(["join", "straight_join", "group", "having", "union", "intersect", "except", "minus", "into", "window", "procedure"]);
/** What may follow the table and its alias. */
const AFTER_TABLE = new Set(["where", "order", "limit", "offset", "fetch", "for", "lock", "use", "force", "ignore", "indexed", "not"]);
/** Unquoted words that are values or functions even when a column has the same name. */
const NOT_A_COLUMN = new Set([
  "null", "true", "false", "default", "user", "current_user", "session_user", "system_user", "current_role",
  "current_catalog", "current_schema", "current_date", "current_time", "current_timestamp", "localtime", "localtimestamp",
]);
/** Statements that leave the current database, the session and the tables alone. */
const HARMLESS = new Set(["select", "show", "insert", "update", "delete", "replace", "explain", "describe", "desc", "values"]);

const isName = (t: Token | undefined) => t?.kind === "word" || t?.kind === "quoted";
const isOp = (t: Token | undefined, op: string) => t?.kind === "op" && t.value === op;
const word = (t: Token | undefined) => (t?.kind === "word" ? t.value.toLowerCase() : "");
/** PostgreSQL folds unquoted names to lower case. */
const nameOf = (t: Token, engine: Engine) =>
  engine === "postgres" && t.kind === "word" ? t.value.toLowerCase() : t.value;
const same = (a: string, b: string, engine: Engine) =>
  engine === "postgres" ? a === b : a.toLowerCase() === b.toLowerCase();

function parseItem(tokens: Token[], engine: Engine, isTable: (name: string) => boolean): Item {
  const computed: Item = { kind: "computed" };
  if (tokens.length === 1 && isOp(tokens[0], "*")) return { kind: "star" };
  if (!isName(tokens[0])) return computed;
  let i = 0;
  if (isOp(tokens[1], ".")) {
    if (!isTable(nameOf(tokens[0], engine))) return computed;
    if (tokens.length === 3 && isOp(tokens[2], "*")) return { kind: "star" };
    if (!isName(tokens[2])) return computed;
    i = 2;
  } else if (NOT_A_COLUMN.has(word(tokens[0]))) {
    return computed;
  }
  const name = nameOf(tokens[i], engine);
  const rest = tokens.slice(i + 1);
  if (rest.length === 0) return { kind: "column", name, label: name };
  const alias = word(rest[0]) === "as" ? rest.slice(1) : rest;
  if (alias.length !== 1 || !isName(alias[0])) return computed;
  return { kind: "column", name, label: nameOf(alias[0], engine) };
}

/** The table and columns behind the last statement of a script. */
export function parseSingleTable(sql: string, engine: Engine): SingleTable | NotEditable {
  const statements = segments(sql, engine)
    .map((s) => ({ text: sql.slice(s.start, s.end).trim(), tokens: tokenize(sql.slice(s.start, s.end), engine) }))
    .filter((s) => s.tokens.length > 0);
  const last = statements.pop();
  if (!last || word(last.tokens[0]) !== "select") return no("only a plain SELECT can be edited");
  const { tokens, text: statement } = last;
  if (statements.some((s) => !HARMLESS.has(word(s.tokens[0])))) {
    return no("earlier statements can change what the query reads; run the SELECT on its own to edit its rows");
  }
  if (tokens.some((t) => t.kind === "op" && t.value.startsWith("/*"))) return no("the query contains a /*! … */ block");

  // Everything outside parentheses, with the select list split at its commas.
  let start = 1;
  while (/^(all|high_priority|sql_\w+)$/.test(word(tokens[start]))) start++;
  if (/^(distinct|distinctrow|top)$/.test(word(tokens[start]))) return no("DISTINCT merges rows");
  if (isOp(tokens[start], "(")) return no("only a plain SELECT can be edited");
  const list: Token[][] = [[]];
  let depth = 0;
  let from = -1;
  for (let i = start; i < tokens.length; i++) {
    const t = tokens[i];
    if (isOp(t, "(")) depth++;
    else if (isOp(t, ")")) depth--;
    const top = depth === 0 && !isOp(t, ")");
    // A name after a dot is a column, whatever it is called.
    if (top && COMBINES.has(word(t)) && !isOp(tokens[i - 1], ".")) {
      return no("the query joins, groups or combines rows");
    }
    if (from >= 0) continue;
    if (top && word(t) === "from" && !isOp(tokens[i - 1], ".")) from = i;
    else if (top && isOp(t, ",")) list.push([]);
    else list[list.length - 1].push(t);
  }
  if (from < 0) return no("the query reads no table");

  let i = from + 1;
  if (!isName(tokens[i]) || /^(only|lateral|table)$/.test(word(tokens[i]))) return no("the query does not read a table directly");
  let qualifier: string | null = null;
  let table = nameOf(tokens[i++], engine);
  if (isOp(tokens[i], ".") && isName(tokens[i + 1])) {
    qualifier = table;
    table = nameOf(tokens[i + 1], engine);
    i += 2;
  }
  let alias: string | null = null;
  if (word(tokens[i]) === "as") i++;
  if (isName(tokens[i]) && !AFTER_TABLE.has(word(tokens[i]))) alias = nameOf(tokens[i++], engine);
  if (isOp(tokens[i], ",")) return no("the query reads more than one table");
  if (i < tokens.length && !AFTER_TABLE.has(word(tokens[i]))) return no("the query does not read a table directly");

  const isTable = (n: string) => same(n, alias ?? table, engine);
  return { qualifier, table, items: list.map((l) => parseItem(l, engine, isTable)), statement };
}

/** Where the table is, or why that is not certain. */
export function resolveTable(q: SingleTable, engine: Engine, ns: NamespacePath | null | undefined): EntityPath | NotEditable {
  if (engine === "sqlite") {
    // A bare name is looked up in the main database first.
    const database = q.qualifier ?? "main";
    if (/^temp$/i.test(database)) return no("the table is a temporary one");
    return { namespace: { database }, name: q.table };
  }
  const pg = engine === "postgres";
  const place = q.qualifier ?? (pg ? ns?.schema : ns?.database);
  if (!place) return no(`write the table as ${pg ? "schema" : "database"}.table to edit it here`);
  return { namespace: pg ? { schema: place } : { database: place }, name: q.table };
}

/** Match the result with the table, column by column. */
export function editableTarget(
  q: SingleTable,
  entity: EntityPath,
  meta: EntityMeta,
  result: ColumnMeta[],
  engine: Engine,
): EditableTarget | NotEditable {
  if (meta.columns.length === 0) return no("the table was not found");
  const rowid = engine === "sqlite" && meta.info?.row_key === "rowid" && !meta.columns.some((c) => /^rowid$/i.test(c.name));
  const real = (name: string) =>
    meta.columns.find((c) => same(c.name, name, engine))?.name ?? (rowid && /^rowid$/i.test(name) ? "rowid" : null);

  const expected = q.items.flatMap((it): { label: string | null; column: string | null }[] => {
    if (it.kind === "star") return meta.columns.map((c) => ({ label: c.name, column: c.name }));
    if (it.kind === "computed") return [{ label: null, column: null }];
    return [{ label: it.label, column: real(it.name) }];
  });
  if (
    expected.length !== result.length ||
    expected.some((e, i) => e.label !== null && e.label.toLowerCase() !== result[i].name.toLowerCase())
  ) {
    return no("the columns of the result do not match the table");
  }
  const names = result.map((c) => c.name);
  if (new Set(names).size !== names.length) return no("two columns of the result have the same name");

  const columns = new Map<string, string>();
  const readOnly = new Set<string>();
  const used = new Set<string>();
  expected.forEach(({ column }, i) => {
    // A column selected twice is edited in its first place only.
    if (column === null || used.has(column)) {
      readOnly.add(names[i]);
      return;
    }
    used.add(column);
    columns.set(names[i], column);
    if (column === "rowid" && rowid) readOnly.add(names[i]);
  });

  const labelOf = (column: string) => names.find((n) => columns.get(n) === column);
  const pk = meta.columns.filter((c) => c.is_pk).map((c) => c.name);
  const wanted = pk.length > 0 ? pk : rowid ? ["rowid"] : [];
  if (wanted.length === 0) return no("the table has no primary key");
  const missing = wanted.filter((c) => !labelOf(c));
  if (missing.length > 0) return no(`select the key too (${missing.join(", ")}) to edit the rows`);

  return {
    statement: q.statement,
    entity,
    keys: wanted.map((column) => ({ result: labelOf(column)!, column })),
    columnOf: (name) => (readOnly.has(name) ? null : (columns.get(name) ?? null)),
    readOnly,
    meta: {
      ...meta,
      columns: meta.columns.flatMap((c) => {
        const label = labelOf(c.name);
        return label ? [{ ...c, name: label }] : [];
      }),
      foreign_keys: meta.foreign_keys
        .filter((fk) => fk.columns.every(labelOf))
        .map((fk) => ({ ...fk, columns: fk.columns.map((c) => labelOf(c)!) })),
    },
  };
}
