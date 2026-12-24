// Editing and comparing table definitions (designer, structure sync). The
// backend turns a pair of definitions into DDL; nothing here writes SQL.

import type { CheckDef, ColumnDef, DdlPlan, Engine, FkDef, IndexDef, TableDef } from "../types/db";
import { segments } from "./sqlStatements";

const isMysql = (e: Engine) => e === "mysql" || e === "mariadb";
const blank = (s: string | null | undefined) => (s ?? "").trim();
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function emptyColumn(): ColumnDef {
  return {
    name: "",
    original_name: null,
    data_type: "",
    nullable: true,
    default: null,
    is_pk: false,
    auto_increment: false,
  };
}

export function emptyTable(): TableDef {
  return {
    name: "",
    columns: [emptyColumn()],
    indexes: [],
    foreign_keys: [],
    checks: [],
    pk_name: null,
    pk_columns: [],
    options: {},
    triggers: [],
    warnings: [],
  };
}

/** A definition read from the server, ready to edit: columns remember their names. */
export function forEditing(def: TableDef): TableDef {
  return { ...def, columns: def.columns.map((c) => ({ ...c, original_name: c.name })) };
}

/** Rename a column and every index, foreign key and key entry that uses it. */
export function renameColumn(
  def: TableDef,
  index: number,
  name: string,
): { def: TableDef } | { error: string } {
  const next = name.trim();
  const old = def.columns[index]?.name;
  if (old === undefined || next === old) return { def };
  if (next && def.columns.some((c, i) => i !== index && same(c.name, next))) {
    return { error: `There is already a column "${next}".` };
  }
  const columns = def.columns.map((c, i) => (i === index ? { ...c, name: next } : c));
  if (!old || !next) return { def: { ...def, columns } };
  const map = (cols: string[]) => cols.map((c) => (c === old ? next : c));
  return {
    def: {
      ...def,
      columns,
      pk_columns: map(def.pk_columns),
      indexes: def.indexes.map((ix) => ({
        ...ix,
        columns: map(ix.columns),
        prefix: Object.fromEntries(Object.entries(ix.prefix ?? {}).map(([c, n]) => [c === old ? next : c, n])),
      })),
      foreign_keys: def.foreign_keys.map((fk) => ({ ...fk, columns: map(fk.columns) })),
    },
  };
}

/** Remove a column, and take it out of the indexes and keys that use it. */
export function removeColumn(def: TableDef, index: number): TableDef {
  const gone = def.columns[index]?.name;
  const columns = def.columns.filter((_, i) => i !== index);
  if (!gone) return { ...def, columns };
  const without = (cols: string[]) => cols.filter((c) => c !== gone);
  return {
    ...def,
    columns,
    pk_columns: without(def.pk_columns),
    indexes: def.indexes
      .map((ix) => (ix.definition ? ix : { ...ix, columns: without(ix.columns) }))
      .filter((ix) => ix.definition || ix.columns.length > 0),
    // A foreign key on fewer columns would be a different rule, not a smaller one.
    foreign_keys: def.foreign_keys.filter((fk) => !fk.columns.includes(gone)),
  };
}

export function moveItem<T>(list: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return list;
  const next = list.slice();
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

/** PostgreSQL has no way to move a column; new ones always come last. */
export const canReorder = (engine: Engine, existing: boolean) => !(engine === "postgres" && existing);

/** `name(10), city` as an index column list (prefix lengths are MySQL's). */
export function parseIndexColumns(text: string): { columns: string[]; prefix: Record<string, number> } {
  const columns: string[] = [];
  const prefix: Record<string, number> = {};
  for (const part of text.split(",")) {
    const p = part.trim();
    if (!p) continue;
    const m = /^(.*\S)\s*\(\s*(\d+)\s*\)$/.exec(p);
    const name = m ? m[1] : p;
    columns.push(name);
    if (m && Number(m[2]) > 0) prefix[name] = Number(m[2]);
  }
  return { columns, prefix };
}

export const formatIndexColumns = (ix: IndexDef): string =>
  ix.columns.map((c) => (ix.prefix?.[c] ? `${c}(${ix.prefix[c]})` : c)).join(", ");

export const parseColumnList = (text: string): string[] =>
  text.split(",").map((s) => s.trim()).filter(Boolean);

/** Text columns whose default is probably missing its quotes: the quoted form, else null. */
export function unquotedDefault(type: string, value: string | null | undefined): string | null {
  const v = blank(value);
  if (!v || !/char|text|enum|set\b|date|time|uuid|json/i.test(type)) return null;
  if (/^['"(]/.test(v) || /[()]|::/.test(v)) return null;
  if (/^(null|true|false|current_\w+|localtime\w*|now|[+-]?\d+(\.\d+)?|b'[01]*'|x'[0-9a-f]*'|n?'.*')$/i.test(v)) return null;
  return `'${v.replace(/'/g, "''")}'`;
}

/** What has to be fixed before SQL can be generated. */
export function tableProblems(def: TableDef): string[] {
  const out: string[] = [];
  if (!def.name.trim()) out.push("The table needs a name.");
  if (def.columns.length === 0) out.push("The table needs at least one column.");
  const names = new Set(def.columns.map((c) => c.name.toLowerCase()));
  def.columns.forEach((c, i) => {
    if (!c.name.trim()) out.push(`Column ${i + 1} has no name.`);
  });
  if (names.size < def.columns.length) out.push("Two columns have the same name.");
  const unknown = (cols: string[]) => cols.filter((c) => !names.has(c.toLowerCase()));
  for (const ix of def.indexes) {
    if (ix.definition) continue;
    const u = unknown(ix.columns);
    if (u.length) out.push(`Index "${ix.name}" uses unknown column(s): ${u.join(", ")}.`);
  }
  for (const fk of def.foreign_keys) {
    const u = unknown(fk.columns);
    if (u.length) out.push(`Foreign key "${fk.name}" uses unknown column(s): ${u.join(", ")}.`);
    if (fk.ref_columns.length && fk.ref_columns.length !== fk.columns.length) {
      out.push(`Foreign key "${fk.name}" has ${fk.columns.length} column(s) but references ${fk.ref_columns.length}.`);
    }
  }
  return out;
}

// ---- Structure sync -----------------------------------------------------------

const isSequenceDefault = (c: ColumnDef) => /^nextval\(/i.test(blank(c.default));

/**
 * The source definition as it should be created in (or applied to) the target.
 * Things that belong to one table and not to its structure are taken from the
 * target: the AUTO_INCREMENT counter, the sequence a PostgreSQL `serial`
 * reads, triggers. A `serial` the target does not have becomes an identity.
 */
export function adaptForTarget(src: TableDef, dst: TableDef | null): TableDef {
  return {
    ...src,
    columns: src.columns.map((c) => {
      const old = dst?.columns.find((d) => d.name === c.name);
      const base = { ...c, original_name: null };
      if (!isSequenceDefault(c)) return base;
      if (old && (isSequenceDefault(old) || old.auto_increment)) {
        return { ...base, default: old.default, auto_increment: old.auto_increment, extra: old.extra };
      }
      return { ...base, default: null, auto_increment: true };
    }),
    pk_name: dst ? dst.pk_name : src.pk_name,
    options: { ...src.options, auto_increment: dst?.options.auto_increment ?? null },
    triggers: dst?.triggers ?? [],
    warnings: dst?.warnings ?? [],
  };
}

const byName = <T extends { name: string }>(xs: T[]) =>
  [...xs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/** Everything that makes two tables structurally different, in a comparable form. */
function canonical(engine: Engine, t: TableDef): string {
  const action = (a: string | null | undefined) => {
    const v = blank(a).toUpperCase() || "NO ACTION";
    return isMysql(engine) && v === "RESTRICT" ? "NO ACTION" : v;
  };
  const col = (c: ColumnDef) => [
    c.name, blank(c.data_type), c.nullable, blank(c.default), c.is_pk, c.auto_increment, blank(c.comment),
    blank(c.charset), blank(c.collation), blank(c.on_update), blank(c.generated), !!c.generated_stored, blank(c.extra),
  ];
  const index = (i: IndexDef) => [
    i.name, formatIndexColumns(i), i.unique, blank(i.kind), !!i.constraint, blank(i.definition), blank(i.extra),
  ];
  const fk = (f: FkDef) => [
    f.name, f.columns, f.ref_table, f.ref_columns, action(f.on_delete), action(f.on_update), blank(f.ref_schema), blank(f.extra),
  ];
  const check = (c: CheckDef) => [c.name, c.expr, blank(c.extra)];
  const o = t.options;
  return JSON.stringify([
    (engine === "postgres" ? byName(t.columns) : t.columns).map(col),
    t.pk_columns,
    byName(t.indexes).map(index),
    byName(t.foreign_keys).map(fk),
    byName(t.checks).map(check),
    [blank(o.engine), blank(o.charset), blank(o.collation), blank(o.comment), blank(o.extra), blank(o.partition)],
  ]);
}

/** Compare after `adaptForTarget`, so per-table details do not count. */
export const sameStructure = (engine: Engine, a: TableDef, b: TableDef): boolean =>
  canonical(engine, a) === canonical(engine, b);

/** Referenced tables first, so a foreign key finds its table. Cycles keep their order. */
export function creationOrder(defs: TableDef[]): TableDef[] {
  const byKey = new Map(defs.map((d) => [d.name, d]));
  const out: TableDef[] = [];
  const state = new Map<string, "open" | "done">();
  const visit = (d: TableDef) => {
    if (state.has(d.name)) return;
    state.set(d.name, "open");
    for (const fk of d.foreign_keys) {
      const ref = fk.ref_schema ? undefined : byKey.get(fk.ref_table);
      if (ref) visit(ref);
    }
    state.set(d.name, "done");
    out.push(d);
  };
  defs.forEach(visit);
  return out;
}

/**
 * The `SET` a MySQL sync script must start with, or null. Definitions to
 * compare are read in UTC, and a literal TIMESTAMP default means the time zone
 * of the session that runs it.
 */
export function syncSession(engine: Engine, plans: DdlPlan[]): string | null {
  if (engine !== "mysql" && engine !== "mariadb") return null;
  const literal = plans.some((p) => {
    const table = p.kind === "Create" ? p.table : p.kind === "Alter" ? p.to : null;
    return table?.columns.some((c) => /^timestamp\b/i.test(c.data_type) && /^'/.test(c.default?.trim() ?? ""));
  });
  return literal ? "SET time_zone = '+00:00';" : null;
}

/** The statements of an edited script, without comment-only parts. */
export function scriptStatements(script: string, engine: Engine): string[] {
  return segments(script, engine)
    .map((s) => script.slice(s.start, s.end))
    .map((s) => s.replace(/^(\s*(--[^\n]*(\n|$)|\/\*(?!!)[\s\S]*?\*\/))+/, "").trim())
    .filter(Boolean);
}
