import type { ParsedPlan, PlanNode } from "./explainPlan";

/** What a step does, told apart from the numbers and the wording of its engine. */
export interface StepFacts {
  op: string;
  /** Table (or other relation) it reads. */
  relation?: string;
  index?: string;
}

export function stepFacts(n: PlanNode): StepFacts {
  const extra = (label: string) => n.extra.find((x) => x.label === label)?.value;
  // SQLite: "SEARCH" + "t USING COVERING INDEX ix (a=?)"
  if (n.label === "SEARCH" || n.label === "SCAN") {
    const target = (n.target ?? "").replace(/^TABLE /, "");
    const using = /\bUSING (.+)$/.exec(target)?.[1] ?? "";
    const index = /\bINDEX (\w\S*)/.exec(using)?.[1] ?? using.replace(/\s*\(.*$/, "");
    return { op: n.label, relation: /^\S+/.exec(target)?.[0], index: index || undefined };
  }
  // MySQL's tree: "Index lookup on o using ix_cust (customer_id=7)"
  const tree = /^([^(:]*?) on (\S+)(?: using (\S+))?/.exec(n.label);
  if (tree) return { op: tree[1], relation: tree[2], index: tree[3] };
  // "Filter: (…)", "Sort: s": the expression is not what the step is.
  return { op: n.label.replace(/[:(].*$/, "").trim(), relation: n.target, index: extra("Index") ?? extra("Key") };
}

export interface StepPair {
  before?: PlanNode;
  after?: PlanNode;
  depthBefore: number;
  depthAfter: number;
  kind: "same" | "changed" | "removed" | "added";
}

export interface Change {
  before: number;
  after: number;
}

export interface PlanComparison {
  steps: StepPair[];
  cost?: Change;
  /** Only when both plans were measured. */
  timeMs?: Change;
  /** Indexes that only one of the plans uses. */
  dropped: string[];
  gained: string[];
  /** No step was added, removed or changed. */
  sameShape: boolean;
}

interface Flat {
  node: PlanNode;
  depth: number;
  facts: StepFacts;
}

function flatten(node: PlanNode, depth = 0, out: Flat[] = []): Flat[] {
  out.push({ node, depth, facts: stepFacts(node) });
  for (const c of node.children) flatten(c, depth + 1, out);
  return out;
}

/** How well two steps match; 0 when they have nothing to do with each other. */
function likeness(a: StepFacts, b: StepFacts): number {
  const same = Number(a.op === b.op) + Number(a.index === b.index);
  if (a.relation || b.relation) return a.relation === b.relation ? 4 + same : 0;
  return a.op === b.op ? 3 : 0;
}

/** Cost or time of a subtree; the top steps of some plans have no number. */
function total(n: PlanNode, of: (n: PlanNode) => number | undefined): number | undefined {
  const own = of(n);
  if (own !== undefined) return own;
  const below = n.children.map((c) => total(c, of)).filter((x) => x !== undefined);
  return below.length > 0 ? below.reduce((s, x) => s + x, 0) : undefined;
}

/**
 * Line up two plans. Both are read top to bottom and paired so that as many
 * steps as possible meet the step that does the same job in the other plan: a
 * table scan pairs with the index lookup on the same table that replaced it.
 */
export function comparePlans(before: ParsedPlan, after: ParsedPlan): PlanComparison {
  const a = flatten(before.root);
  const b = flatten(after.root);
  // best[i][j]: highest likeness of a[i…] against b[j…]
  const best = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const s = likeness(a[i].facts, b[j].facts);
      best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], s > 0 ? s + best[i + 1][j + 1] : 0);
    }
  }

  const steps: StepPair[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const [x, y] = [a[i], b[j]];
    const s = x && y ? likeness(x.facts, y.facts) : 0;
    if (s > 0 && best[i][j] === s + best[i + 1][j + 1]) {
      const same = x.facts.op === y.facts.op && x.facts.index === y.facts.index;
      steps.push({ before: x.node, after: y.node, depthBefore: x.depth, depthAfter: y.depth, kind: same ? "same" : "changed" });
      i++;
      j++;
    } else if (x && (!y || best[i + 1][j] >= best[i][j + 1])) {
      steps.push({ before: x.node, depthBefore: x.depth, depthAfter: 0, kind: "removed" });
      i++;
    } else {
      steps.push({ after: y.node, depthBefore: 0, depthAfter: y.depth, kind: "added" });
      j++;
    }
  }

  const change = (of: (n: PlanNode) => number | undefined): Change | undefined => {
    const [x, y] = [total(before.root, of), total(after.root, of)];
    return x === undefined || y === undefined ? undefined : { before: x, after: y };
  };
  const indexes = (flat: Flat[]) => new Set(flat.flatMap((f) => f.facts.index ?? []));
  const [ia, ib] = [indexes(a), indexes(b)];
  return {
    steps,
    cost: change((n) => n.cost),
    timeMs: before.analyzed && after.analyzed ? change((n) => n.timeMs) : undefined,
    dropped: [...ia].filter((x) => !ib.has(x)),
    gained: [...ib].filter((x) => !ia.has(x)),
    sameShape: steps.every((s) => s.kind === "same"),
  };
}

/** "6.4× lower", "2× higher" or "about the same" (within 5 %). */
export function changeText({ before, after }: Change): string {
  if (Math.abs(after - before) <= 0.05 * Math.max(before, after)) return "about the same";
  const [hi, lo] = before > after ? [before, after] : [after, before];
  const word = before > after ? "lower" : "higher";
  if (lo === 0) return word;
  const times = hi / lo;
  return times < 2 ? `${Math.round((Math.abs(after - before) / before) * 100)}% ${word}` : `${times >= 10 ? Math.round(times) : Math.round(times * 10) / 10}× ${word}`;
}
