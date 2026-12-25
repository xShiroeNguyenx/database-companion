import { describe, expect, it } from "vitest";
import type { DbValue, Engine, QueryResult } from "../types/db";
import { explainStatement, parsePlan, type ParsedPlan, type PlanNode } from "./explainPlan";
import { changeText, comparePlans, stepFacts } from "./planCompare";

// Plans as the servers sent them, before and after CREATE INDEX (shortened).

const text = (engine: Engine, s: string): ParsedPlan => {
  const plan = parsePlan(engine, { columns: [{ name: "EXPLAIN" }], rows: [[{ t: "Text", v: s } as DbValue]] } as unknown as QueryResult);
  if (!plan) throw new Error("not parsed");
  return plan;
};
const labels = (n: PlanNode): string[] => [`${n.label}${n.target ? ` ${n.target}` : ""}`, ...n.children.flatMap(labels)];

// MariaDB 10.4: two "table" keys in one object, subqueries in a list.
const maria = (orders: string, time = "") => `{"query_block": {"select_id": 1, ${time}
  "table": {"table_name": "c", "access_type": "const", "key": "PRIMARY", "rows": 1, "r_rows": null},
  "table": {"table_name": "o", ${orders}, "attached_condition": "o.total > (subquery#2)"},
  "subqueries": [{"query_block": {"select_id": 2, "table": {"table_name": "orders", "access_type": "ALL", "rows": 19735}}}]}}`;

const mysqlTree = (scan: string, cost: string) => `-> Sort: s  (actual time=10.8..10.8 rows=7 loops=1)
    -> Nested loop inner join  (cost=${cost} rows=2249) (actual time=4.01..10.6 rows=70 loops=1)
        -> Filter: ((o.customer_id < 7) and (o.total > (select #2)))  (cost=1599 rows=2249) (actual time=3.99..10.6 rows=70 loops=1)
            -> ${scan}
        -> Single-row index lookup on c using PRIMARY (id=o.customer_id)  (cost=0.25 rows=1) (actual time=559e-6..594e-6 rows=1 loops=70)
        -> Table scan on x  (cost=1 rows=1) (never executed)
`;

const pg = (scan: object, cost: number) =>
  JSON.stringify([{ Plan: { "Node Type": "Sort", "Total Cost": cost, "Plan Rows": 20, "Sort Key": ["total"], Plans: [scan] } }]);

describe("parsePlan", () => {
  it("reads every table of a MariaDB join, and its subqueries", () => {
    const p = text("mariadb", maria('"access_type": "ALL", "rows": 19735'));
    expect(labels(p.root)).toEqual(["Query block", "const scan c", "ALL scan o", "Subquery", "ALL scan orders"]);
    expect(p.root.children[1].rows).toBe(19735);
    expect(p.analyzed).toBe(false);
  });

  it("reads measured MariaDB plans", () => {
    const p = text(
      "mariadb",
      maria('"access_type": "ALL", "rows": 9, "r_loops": 1, "r_rows": 20000, "r_total_time_ms": 2.4', '"r_loops": 1, "r_total_time_ms": 6.8,'),
    );
    expect(p.analyzed).toBe(true);
    expect(p.root.timeMs).toBe(6.8);
    expect(p.root.children[1]).toMatchObject({ actualRows: 20000, timeMs: 2.4, selfCost: 2.4 });
    expect(explainStatement("mariadb", "SELECT 1;", true)).toBe("ANALYZE FORMAT=JSON SELECT 1");
  });

  it("reads the costs of MySQL, which are strings, and charges each table its own", () => {
    const p = text(
      "mysql",
      `{"query_block": {"cost_info": {"query_cost": "2835.76"}, "ordering_operation": {"nested_loop": [
        {"table": {"table_name": "o", "access_type": "ALL", "rows_produced_per_join": 2248,
          "cost_info": {"read_cost": "1373.92", "eval_cost": "224.89", "prefix_cost": "2048.65"},
          "attached_subqueries": [{"query_block": {"table": {"table_name": "orders", "access_type": "ALL"}}}]}},
        {"table": {"table_name": "c", "access_type": "eq_ref", "key": "PRIMARY",
          "cost_info": {"read_cost": "562.22", "eval_cost": "224.89", "prefix_cost": "2835.76"}}}]}}}`,
    );
    expect(p.root.cost).toBe(2835.76);
    expect(labels(p.root)).toEqual(["Query block", "Ordering", "ALL scan o", "Subquery", "ALL scan orders", "eq_ref scan c"]);
    expect(p.maxSelfCost).toBeCloseTo(1598.81);
  });

  it("keeps the steps of a MySQL tree that contain brackets or tiny times", () => {
    const p = text("mysql", mysqlTree("Table scan on o  (cost=1599 rows=20244) (actual time=0.22..5.52 rows=20000 loops=1)", "2386"));
    const all = labels(p.root);
    expect(all).toHaveLength(6);
    expect(all[2]).toBe("Filter: ((o.customer_id < 7) and (o.total > (select #2)))");
    expect(all[4]).toBe("Single-row index lookup on c using PRIMARY (id=o.customer_id)");
    expect(all[5]).toBe("Table scan on x");
    const lookup = p.root.children[0].children[1];
    expect(lookup).toMatchObject({ cost: 0.25, actualRows: 70 });
    expect(lookup.timeMs).toBeCloseTo(0.04158);
    // Time, not cost, once it is measured.
    expect(p.maxSelfCost).toBeCloseTo(5.52);
  });
});

describe("comparePlans", () => {
  it("pairs a scan with the index lookup that replaced it", () => {
    const c = comparePlans(
      text("mariadb", maria('"access_type": "ALL", "rows": 19735')),
      text("mariadb", maria('"access_type": "ref", "key": "ix_cust", "rows": 20')),
    );
    expect(c.steps.map((s) => s.kind)).toEqual(["same", "same", "changed", "same", "same"]);
    expect([c.gained, c.dropped, c.sameShape]).toEqual([["ix_cust"], [], false]);
    expect(c.cost).toBeUndefined();
  });

  it("does so for MySQL's tree, with cost and time", () => {
    const c = comparePlans(
      text("mysql", mysqlTree("Table scan on o  (cost=1599 rows=20244) (actual time=0.22..5.52 rows=20000 loops=1)", "2386")),
      text("mysql", mysqlTree("Index lookup on o using ix_cust (customer_id=c.id)  (cost=5.16 rows=20.2) (actual time=0.06..0.07 rows=20 loops=7)", "51.3")),
    );
    expect(c.steps.filter((s) => s.kind !== "same")).toHaveLength(1);
    expect(c.gained).toEqual(["ix_cust"]);
    // The Sort on top has no cost of its own.
    expect(c.cost).toEqual({ before: 2386, after: 51.3 });
    expect(c.timeMs).toEqual({ before: 10.8, after: 10.8 });
  });

  it("shows steps that only one PostgreSQL plan has", () => {
    const c = comparePlans(
      text("postgres", pg({ "Node Type": "Seq Scan", "Relation Name": "orders", "Total Cost": 378 }, 378.48)),
      text(
        "postgres",
        pg(
          {
            "Node Type": "Bitmap Heap Scan",
            "Relation Name": "orders",
            "Total Cost": 58.73,
            Plans: [{ "Node Type": "Bitmap Index Scan", "Index Name": "ix_cust", "Total Cost": 4.44 }],
          },
          59.21,
        ),
      ),
    );
    expect(c.steps.map((s) => s.kind)).toEqual(["same", "changed", "added"]);
    expect(c.gained).toEqual(["ix_cust"]);
    expect(changeText(c.cost!)).toBe("6.4× lower");
    // A sort that is no longer needed.
    const scan = { "Node Type": "Index Scan", "Relation Name": "orders", "Index Name": "ix", "Total Cost": 8 };
    const unsorted = text("postgres", JSON.stringify([{ Plan: scan }]));
    expect(comparePlans(text("postgres", pg(scan, 9)), unsorted).steps.map((s) => s.kind)).toEqual(["removed", "same"]);
  });

  it("finds nothing to report between equal plans", () => {
    const p = text("postgres", pg({ "Node Type": "Seq Scan", "Relation Name": "orders", "Total Cost": 378 }, 378));
    const c = comparePlans(p, p);
    expect([c.sameShape, c.gained, c.dropped, changeText(c.cost!)]).toEqual([true, [], [], "about the same"]);
  });

  it("understands SQLite", () => {
    const step = (label: string, target: string) => stepFacts({ label, target, extra: [], children: [] });
    expect(step("SCAN", "orders")).toEqual({ op: "SCAN", relation: "orders", index: undefined });
    expect(step("SEARCH", "orders USING COVERING INDEX ix_c (customer_id=?)")).toEqual({ op: "SEARCH", relation: "orders", index: "ix_c" });
    expect(step("SEARCH", "orders USING INTEGER PRIMARY KEY (rowid=?)").index).toBe("INTEGER PRIMARY KEY");
    expect(step("SEARCH", "o USING AUTOMATIC COVERING INDEX (id=?)").index).toBe("AUTOMATIC COVERING INDEX");
  });
});

it("changeText", () => {
  expect(changeText({ before: 100, after: 60 })).toBe("40% lower");
  expect(changeText({ before: 1, after: 30 })).toBe("30× higher");
  expect(changeText({ before: 5, after: 0 })).toBe("lower");
  expect(changeText({ before: 0, after: 0 })).toBe("about the same");
});
