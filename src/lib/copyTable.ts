// Copy a table inside a connection: choose which parts of the structure and
// which rows go along.

import type { Engine, NamespacePath, TableDef } from "../types/db";
import { qualifiedName, quoteIdent, stringLiteral } from "./sqlLiteral";
import { adaptForTarget } from "./tableDef";

export interface CopyOptions {
  name: string;
  target: NamespacePath;
  indexes: boolean;
  foreignKeys: boolean;
  checks: boolean;
  data: boolean;
  /** Condition for the copied rows, without WHERE. */
  where: string;
}

const isMysql = (e: Engine) => e === "mysql" || e === "mariadb";

const sameNamespace = (a: NamespacePath, b: NamespacePath) =>
  (a.database ?? "") === (b.database ?? "") && (a.schema ?? "") === (b.schema ?? "");

/** `idx_orders_day` for a copy named `orders_2` → `idx_orders_2_day`. */
function renamed(name: string, from: string, to: string): string {
  const n = name.includes(from) ? name.split(from).join(to) : `${to}_${name}`;
  return n.slice(0, 63);
}

/** The definition to create. Names that must be unique outside the table get new ones. */
export function copyDefinition(engine: Engine, src: NamespacePath, def: TableDef, o: CopyOptions): TableDef {
  const mysql = isMysql(engine);
  const same = sameNamespace(src, o.target);
  const base = adaptForTarget(def, null);
  const fresh = (name: string) => (same && name ? renamed(name, def.name, o.name) : name);
  return {
    ...base,
    name: o.name,
    pk_name: null,
    // Copied rows bring their own ids, which GENERATED ALWAYS would refuse.
    columns: base.columns.map((c) => (c.auto_increment && c.extra === "ALWAYS" ? { ...c, extra: null } : c)),
    indexes: o.indexes ? base.indexes.map((i) => ({ ...i, name: mysql ? i.name : fresh(i.name) })) : [],
    // A SQLite foreign key cannot leave its own database file.
    foreign_keys:
      o.foreignKeys && (same || engine !== "sqlite")
        ? base.foreign_keys.map((f) => {
            const self = !f.ref_schema && f.ref_table === def.name;
            return {
              ...f,
              name: mysql ? fresh(f.name) : f.name,
              ref_table: self ? o.name : f.ref_table,
              ref_schema: self || same ? f.ref_schema : (f.ref_schema ?? (mysql ? src.database : src.schema)),
            };
          })
        : [],
    checks: o.checks ? base.checks.map((c) => ({ ...c, name: mysql ? fresh(c.name) : c.name })) : [],
  };
}

/** Statements that fill the copy, after it exists. */
export function copyDataSql(engine: Engine, src: NamespacePath, def: TableDef, o: CopyOptions): string[] {
  if (!o.data) return [];
  const cols = def.columns
    .filter((c) => !c.generated)
    .map((c) => quoteIdent(engine, c.name))
    .join(", ");
  const from = qualifiedName(engine, src, def.name);
  const to = qualifiedName(engine, o.target, o.name);
  const where = o.where.trim().replace(/;$/, "").replace(/^where\s+/i, "");
  const out = [`INSERT INTO ${to} (${cols}) SELECT ${cols} FROM ${from}${where ? ` WHERE ${where}` : ""}`];
  if (engine === "postgres") {
    // Move the new sequences past the copied ids.
    for (const c of copyDefinition(engine, src, def, o).columns.filter((x) => x.auto_increment)) {
      const col = quoteIdent(engine, c.name);
      out.push(
        `SELECT setval(pg_get_serial_sequence(${stringLiteral(engine, to)}, ${stringLiteral(engine, c.name)}), ` +
          `max(${col})) FROM ${to} HAVING max(${col}) IS NOT NULL`,
      );
    }
  }
  return out;
}
