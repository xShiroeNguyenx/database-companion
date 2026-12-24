import type { DbValue, Engine, QueryResult } from "../types/db";
import { displayValue } from "../types/db";

/** One step of a query plan, normalised across engines. */
export interface PlanNode {
  /** Operator name — "Seq Scan", "Nested loop inner join", "SEARCH"… */
  label: string;
  /** Relation / index the operator works on, when the engine reports one. */
  target?: string;
  /** Estimated rows out. */
  rows?: number;
  /** Rows actually produced (only with ANALYZE). */
  actualRows?: number;
  /** Cumulative cost of this subtree, in engine units. */
  cost?: number;
  /** Wall time for this subtree in ms (only with ANALYZE). */
  timeMs?: number;
  /** Cost attributable to this node alone (subtree cost minus children). */
  selfCost?: number;
  /** Extra name/value facts shown when a node is expanded. */
  extra: { label: string; value: string }[];
  children: PlanNode[];
}

export interface ParsedPlan {
  root: PlanNode;
  /** Highest `selfCost` in the tree — the denominator for heat bars. */
  maxSelfCost: number;
  /** True when the plan carries measured (not estimated) numbers. */
  analyzed: boolean;
  /** Free-form note shown under the toolbar. */
  note?: string;
}

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v : undefined;

function node(label: string, rest: Partial<PlanNode> = {}): PlanNode {
  return { label, extra: [], children: [], ...rest };
}

// --- EXPLAIN statement builders ----------------------------------------------

/** The EXPLAIN wrapper that produces a machine-readable plan for `engine`. */
export function explainStatement(engine: Engine, stmt: string, analyze: boolean): string {
  const body = stmt.trim().replace(/;\s*$/, "");
  switch (engine) {
    case "postgres":
      return analyze
        ? `EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON) ${body}`
        : `EXPLAIN (FORMAT JSON) ${body}`;
    case "mysql":
    case "mariadb":
      // EXPLAIN ANALYZE (MySQL 8.0.18+) reports measured timings as a text
      // tree; FORMAT=JSON is estimates only but works everywhere.
      return analyze ? `EXPLAIN ANALYZE ${body}` : `EXPLAIN FORMAT=JSON ${body}`;
    default:
      return `EXPLAIN QUERY PLAN ${body}`;
  }
}

/** Whether `engine` can measure a plan rather than only estimate it. */
export function supportsAnalyze(engine: Engine): boolean {
  return engine === "postgres" || engine === "mysql" || engine === "mariadb";
}

// --- Result → text -----------------------------------------------------------

/** Concatenate every cell of the result: EXPLAIN output is one text column. */
export function planText(result: QueryResult): string {
  return result.rows
    .map((r) => r.map((c: DbValue) => (c.t === "Json" ? JSON.stringify(c.v) : displayValue(c))).join(" "))
    .join("\n");
}

function firstJsonCell(result: QueryResult): unknown {
  for (const row of result.rows) {
    for (const cell of row) {
      if (cell.t === "Json") return cell.v;
    }
  }
  try {
    return JSON.parse(planText(result));
  } catch {
    return null;
  }
}

// --- PostgreSQL --------------------------------------------------------------

interface PgNode {
  [key: string]: unknown;
  Plans?: PgNode[];
}

const PG_EXTRA: [string, string][] = [
  ["Index Name", "Index"],
  ["Index Cond", "Index cond"],
  ["Filter", "Filter"],
  ["Join Type", "Join"],
  ["Hash Cond", "Hash cond"],
  ["Merge Cond", "Merge cond"],
  ["Sort Key", "Sort key"],
  ["Group Key", "Group key"],
  ["Rows Removed by Filter", "Rows removed by filter"],
  ["Heap Fetches", "Heap fetches"],
  ["Shared Hit Blocks", "Shared buffers hit"],
  ["Shared Read Blocks", "Shared buffers read"],
];

function fromPg(n: PgNode): PlanNode {
  const children = Array.isArray(n.Plans) ? n.Plans.map(fromPg) : [];
  const loops = num(n["Actual Loops"]) ?? 1;
  const perLoop = num(n["Actual Total Time"]);
  const out = node(str(n["Node Type"]) ?? "Node", {
    target: str(n["Relation Name"]) ?? str(n["Index Name"]) ?? str(n["CTE Name"]),
    rows: num(n["Plan Rows"]),
    actualRows: num(n["Actual Rows"]),
    cost: num(n["Total Cost"]),
    timeMs: perLoop === undefined ? undefined : perLoop * loops,
    children,
  });
  for (const [key, label] of PG_EXTRA) {
    const v = n[key];
    if (v === undefined || v === null || v === "") continue;
    out.extra.push({ label, value: Array.isArray(v) ? v.join(", ") : String(v) });
  }
  if (loops > 1) out.extra.push({ label: "Loops", value: String(loops) });
  return out;
}

function parsePg(result: QueryResult): ParsedPlan | null {
  const json = firstJsonCell(result);
  const first = Array.isArray(json) ? json[0] : json;
  const plan = (first as { Plan?: PgNode } | null)?.Plan;
  if (!plan) return null;
  const root = fromPg(plan);
  const exec = num((first as Record<string, unknown>)["Execution Time"]);
  const planning = num((first as Record<string, unknown>)["Planning Time"]);
  const notes: string[] = [];
  if (planning !== undefined) notes.push(`planning ${planning.toFixed(2)} ms`);
  if (exec !== undefined) notes.push(`execution ${exec.toFixed(2)} ms`);
  return finish(root, root.timeMs !== undefined, notes.join(" · ") || undefined);
}

// --- MySQL: EXPLAIN FORMAT=JSON ---------------------------------------------

type MyBlock = Record<string, unknown>;

function myTableNode(t: MyBlock): PlanNode {
  const cost = t.cost_info as Record<string, unknown> | undefined;
  const out = node(str(t.access_type) ? `${t.access_type} scan` : "Table", {
    target: str(t.table_name),
    rows: num(t.rows_produced_per_join) ?? num(t.rows_examined_per_scan),
    cost: num(cost?.prefix_cost) ?? num(cost?.read_cost),
  });
  const push = (label: string, v: unknown) => {
    if (v !== undefined && v !== null && v !== "") out.extra.push({ label, value: String(v) });
  };
  push("Key", t.key);
  push("Possible keys", Array.isArray(t.possible_keys) ? t.possible_keys.join(", ") : undefined);
  push("Key length", t.key_length);
  push("Rows examined/scan", t.rows_examined_per_scan);
  push("Filtered %", t.filtered);
  push("Read cost", cost?.read_cost);
  push("Eval cost", cost?.eval_cost);
  push("Data read", cost?.data_read_per_join);
  push("Condition", t.attached_condition);
  push("Using index", t.using_index);
  return out;
}

/** Walk the query_block tree; MySQL nests operations under varying keys. */
function fromMyBlock(block: MyBlock, label = "Query block"): PlanNode {
  const cost = block.cost_info as Record<string, unknown> | undefined;
  const out = node(label, { cost: num(cost?.query_cost) });

  const consume = (value: unknown, childLabel: string) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) consume(item, childLabel);
      return;
    }
    const obj = value as MyBlock;
    if (obj.table) {
      out.children.push(myTableNode(obj.table as MyBlock));
      return;
    }
    if (obj.query_block) {
      out.children.push(fromMyBlock(obj.query_block as MyBlock, "Subquery"));
      return;
    }
    out.children.push(fromMyBlock(obj, childLabel));
  };

  if (block.table) out.children.push(myTableNode(block.table as MyBlock));
  consume(block.nested_loop, "Nested loop");
  consume(block.ordering_operation, "Ordering");
  consume(block.grouping_operation, "Grouping");
  consume(block.duplicates_removal, "Duplicates removal");
  consume(block.union_result, "Union");
  consume(block.materialized_from_subquery, "Materialized subquery");
  return out;
}

function parseMyJson(result: QueryResult): ParsedPlan | null {
  const json = firstJsonCell(result) as { query_block?: MyBlock } | null;
  if (!json?.query_block) return null;
  return finish(fromMyBlock(json.query_block), false);
}

// --- MySQL: EXPLAIN ANALYZE (indented text tree) -----------------------------

const MY_LINE =
  /^(?<indent>\s*)->\s*(?<label>[^(]+?)\s*(?:\(cost=(?<cost>[\d.e+-]+)\s+rows=(?<rows>[\d.e+-]+)\))?\s*(?:\(actual time=(?<t0>[\d.]+)\.\.(?<t1>[\d.]+)\s+rows=(?<arows>[\d.e+-]+)\s+loops=(?<loops>\d+)\))?\s*$/;

function parseMyTree(result: QueryResult): ParsedPlan | null {
  const lines = planText(result)
    .split(/\r?\n/)
    .filter((l) => l.trim().startsWith("->"));
  if (lines.length === 0) return null;

  const stack: { indent: number; node: PlanNode }[] = [];
  let root: PlanNode | null = null;
  let analyzed = false;

  for (const line of lines) {
    const m = MY_LINE.exec(line);
    if (!m?.groups) continue;
    const g = m.groups;
    const loops = Number(g.loops ?? 1) || 1;
    const t1 = g.t1 === undefined ? undefined : Number(g.t1);
    if (t1 !== undefined) analyzed = true;
    const n = node(g.label.trim(), {
      rows: g.rows === undefined ? undefined : Number(g.rows),
      actualRows: g.arows === undefined ? undefined : Number(g.arows) * loops,
      cost: g.cost === undefined ? undefined : Number(g.cost),
      timeMs: t1 === undefined ? undefined : t1 * loops,
    });
    if (loops > 1) n.extra.push({ label: "Loops", value: String(loops) });

    const indent = g.indent.length;
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
    if (stack.length === 0) {
      // A second root means several statements — keep the first.
      if (root) break;
      root = n;
    } else {
      stack[stack.length - 1].node.children.push(n);
    }
    stack.push({ indent, node: n });
  }
  return root ? finish(root, analyzed) : null;
}

// --- SQLite ------------------------------------------------------------------

function parseSqlite(result: QueryResult): ParsedPlan | null {
  const col = (name: string) => result.columns.findIndex((c) => c.name.toLowerCase() === name);
  const iId = col("id");
  const iParent = col("parent");
  const iDetail = col("detail");
  if (iId < 0 || iParent < 0 || iDetail < 0) return null;

  const root = node("Query plan");
  const byId = new Map<number, PlanNode>([[0, root]]);
  for (const row of result.rows) {
    const id = Number(displayValue(row[iId]));
    const parent = Number(displayValue(row[iParent]));
    const detail = displayValue(row[iDetail]);
    // "SEARCH t USING INDEX ix (a=?)" → label "SEARCH", target the rest.
    const m = /^(\w+)\s+(.*)$/.exec(detail);
    const n = node(m ? m[1] : detail, { target: m ? m[2] : undefined });
    byId.set(id, n);
    (byId.get(parent) ?? root).children.push(n);
  }
  if (root.children.length === 0) return null;
  return finish(root, false, "SQLite reports the access strategy only — no cost or row estimates.");
}

// --- Shared post-processing ---------------------------------------------------

/** Fill in `selfCost` and find the hottest node for the heat bars. */
function finish(root: PlanNode, analyzed: boolean, note?: string): ParsedPlan {
  let max = 0;
  const walk = (n: PlanNode) => {
    for (const c of n.children) walk(c);
    if (n.cost !== undefined) {
      const childCost = n.children.reduce((s, c) => s + (c.cost ?? 0), 0);
      n.selfCost = Math.max(0, n.cost - childCost);
      max = Math.max(max, n.selfCost);
    } else if (n.timeMs !== undefined) {
      const childTime = n.children.reduce((s, c) => s + (c.timeMs ?? 0), 0);
      n.selfCost = Math.max(0, n.timeMs - childTime);
      max = Math.max(max, n.selfCost);
    }
  };
  walk(root);
  return { root, maxSelfCost: max, analyzed, note };
}

/** Count of nodes, for the summary line. */
export function countNodes(n: PlanNode): number {
  return 1 + n.children.reduce((s, c) => s + countNodes(c), 0);
}

/**
 * Turn an EXPLAIN result into a tree. Returns null when the output doesn't
 * match anything we know how to read — callers then show the raw text.
 */
export function parsePlan(engine: Engine, result: QueryResult): ParsedPlan | null {
  try {
    switch (engine) {
      case "postgres":
        return parsePg(result);
      case "mysql":
      case "mariadb":
        return parseMyJson(result) ?? parseMyTree(result);
      case "sqlite":
        return parseSqlite(result);
      default:
        return null;
    }
  } catch {
    return null;
  }
}
