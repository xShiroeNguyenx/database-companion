// Pending grid edits → the row changes the backend applies.

import type { DbValue, QueryResult, RowChange } from "../types/db";
import { NULL } from "../types/db";
import type { PendingEdits } from "../stores/results";

/** How a result's columns relate to the table being written. */
export interface RowMapping {
  /** Columns that identify a row: name in the result and in the table. */
  keys: { result: string; column: string }[];
  /** Table column behind a result column, or null when it cannot be written. */
  columnOf: (resultColumn: string) => string | null;
}

/** Mark loaded rows for deletion (or unmark them) and take new rows away. */
export function toggleDeletes(edits: PendingEdits, loadedRows: number, rows: number[]): PendingEdits {
  const deletes = new Set(edits.deletes);
  const gone = new Set<number>();
  for (const row of rows) {
    if (row >= loadedRows) gone.add(row - loadedRows);
    else if (!deletes.delete(row)) deletes.add(row);
  }
  return { ...edits, deletes: [...deletes], inserts: edits.inserts.filter((_, i) => !gone.has(i)) };
}

/** The key of one loaded row, as it was read. */
export function rowKey(result: Pick<QueryResult, "columns" | "rows">, row: number, map: RowMapping): Record<string, DbValue> {
  const out: Record<string, DbValue> = {};
  for (const k of map.keys) {
    const i = result.columns.findIndex((c) => c.name === k.result);
    out[k.column] = result.rows[row]?.[i] ?? NULL;
  }
  return out;
}

export function buildRowChanges(
  result: Pick<QueryResult, "columns" | "rows">,
  edits: PendingEdits,
  map: RowMapping,
): RowChange[] {
  const toTable = (values: Record<string, DbValue>) => {
    const out: Record<string, DbValue> = {};
    for (const [name, v] of Object.entries(values)) {
      const column = map.columnOf(name);
      if (column !== null) out[column] = v;
    }
    return out;
  };
  const changes: RowChange[] = [];
  const add = (op: RowChange["op"], pk: Record<string, DbValue>, values: Record<string, DbValue>) => {
    if (op === "delete" || Object.keys(values).length > 0) changes.push({ op, pk, values });
  };
  for (const [key, values] of Object.entries(edits.updates)) {
    const row = Number(key);
    if (!edits.deletes.includes(row)) add("update", rowKey(result, row, map), toTable(values));
  }
  for (const row of edits.deletes) {
    if (row < result.rows.length) add("delete", rowKey(result, row, map), {});
  }
  for (const values of edits.inserts) add("insert", {}, toTable(values));
  return changes;
}
