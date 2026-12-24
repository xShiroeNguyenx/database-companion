import { describe, expect, it } from "vitest";
import type { TableDef } from "../types/db";
import { copyDataSql, copyDefinition, type CopyOptions } from "./copyTable";
import { emptyColumn, emptyTable } from "./tableDef";

const def: TableDef = {
  ...emptyTable(),
  name: "orders",
  pk_name: "orders_pkey",
  columns: [
    { ...emptyColumn(), name: "id", data_type: "bigint", is_pk: true, auto_increment: true, extra: "ALWAYS" },
    { ...emptyColumn(), name: "parent", data_type: "bigint" },
    { ...emptyColumn(), name: "total", data_type: "int", generated: "id * 2", generated_stored: true },
  ],
  indexes: [
    { name: "idx_orders_day", columns: ["parent"], unique: false },
    { name: "byparent", columns: ["parent"], unique: false },
  ],
  foreign_keys: [
    { name: "fk_self", columns: ["parent"], ref_table: "orders", ref_columns: ["id"] },
    { name: "fk_c", columns: ["parent"], ref_table: "customers", ref_columns: ["id"] },
  ],
  checks: [{ name: "pos", expr: "parent > 0" }],
};

const opts = (patch: Partial<CopyOptions> = {}): CopyOptions => ({
  name: "orders_2",
  target: { schema: "public" },
  indexes: true,
  foreignKeys: true,
  checks: true,
  data: true,
  where: "",
  ...patch,
});

describe("copy table", () => {
  it("gives new names only where they have to be unique", () => {
    const pg = copyDefinition("postgres", { schema: "public" }, def, opts());
    expect(pg.indexes.map((i) => i.name)).toEqual(["idx_orders_2_day", "orders_2_byparent"]);
    expect(pg.foreign_keys[0].name).toBe("fk_self");
    expect(pg.pk_name).toBeNull();
    const my = copyDefinition("mysql", { database: "a" }, def, opts({ target: { database: "a" } }));
    expect(my.indexes[0].name).toBe("idx_orders_day");
    expect(my.foreign_keys[1].name).toBe("orders_2_fk_c");
  });

  it("points foreign keys at the right table", () => {
    const other = copyDefinition("mysql", { database: "a" }, def, opts({ target: { database: "b" } }));
    expect(other.foreign_keys.map((f) => [f.ref_schema ?? null, f.ref_table])).toEqual([
      [null, "orders_2"],
      ["a", "customers"],
    ]);
  });

  it("leaves out what was not chosen", () => {
    const o = opts({ indexes: false, foreignKeys: false, checks: false, data: false });
    const d = copyDefinition("mysql", { database: "a" }, def, o);
    expect([d.indexes, d.foreign_keys, d.checks]).toEqual([[], [], []]);
    expect(copyDataSql("mysql", { database: "a" }, def, o)).toEqual([]);
  });

  it("copies the chosen rows without generated columns and moves the sequence", () => {
    const s = copyDataSql("postgres", { schema: "public" }, def, opts({ where: "WHERE id < 9;" }));
    expect(s[0]).toBe(
      'INSERT INTO "public"."orders_2" ("id", "parent") SELECT "id", "parent" FROM "public"."orders" WHERE id < 9',
    );
    expect(s[1]).toContain("pg_get_serial_sequence('\"public\".\"orders_2\"', 'id')");
    expect(copyDefinition("postgres", { schema: "public" }, def, opts()).columns[0].extra).toBeNull();
  });
});
