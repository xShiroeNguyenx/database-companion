// Pasting a block of cells (Excel, another grid) into the result grid.

import type { DbValue } from "../types/db";
import { NULL } from "../types/db";
import { textToValue } from "./sqlLiteral";

export interface PasteColumn {
  name: string;
  type: string | undefined;
  /** False for computed columns and binary data, which text cannot fill. */
  writable: boolean;
}

export interface PasteGrid {
  /** In display order. */
  columns: PasteColumn[];
  /** Rows read from the server; rows after them are new ones. */
  loadedRows: number;
  totalRows: number;
  /** The server has more rows than the grid shows. */
  hasMore: boolean;
}

export interface PastePlan {
  /** Existing rows, by displayed row. */
  cells: { row: number; column: string; value: DbValue }[];
  /** Rows to add at the end. */
  newRows: Record<string, DbValue>[];
  /** What did not fit, for the user to read. */
  notes: string[];
}

const EMPTY_IS_NULL = /^(date|time|timestamp|datetime|year|interval|uuid|json|inet|bool|bit)/i;
const NUMERIC = /int|float|double|real|decimal|numeric|serial|money/i;

/** Tab-separated text as Excel and Google Sheets copy it: cells with line breaks, tabs or quotes are quoted. */
export function parseTsv(text: string): string[][] {
  const rows: string[][] = [[]];
  let i = 0;
  for (;;) {
    let cell = "";
    // A quote is only special when the quoted run is the whole cell.
    const quoted = text[i] === '"' ? /"((?:[^"]|"")*)"(?=\t|\r?\n|$)/y : null;
    if (quoted) quoted.lastIndex = i;
    const m = quoted?.exec(text);
    if (m) {
      cell = m[1].replace(/""/g, '"');
      i += m[0].length;
    } else {
      const start = i;
      while (i < text.length && text[i] !== "\t" && text[i] !== "\n") i++;
      cell = text.slice(start, i).replace(/\r$/, "");
    }
    rows[rows.length - 1].push(cell);
    if (text[i] === "\r") i++;
    if (i >= text.length) return rows;
    if (text[i] === "\n") rows.push([]);
    i++;
  }
}

/** Text from the clipboard as a value of a column. */
export function pasteValue(text: string, type: string | undefined): DbValue {
  const t = (type ?? "").trim();
  // Members of an ENUM/SET are not part of the type's name.
  const base = t.replace(/\(.*$/s, "");
  if (text.trim() === "" && (EMPTY_IS_NULL.test(base) || NUMERIC.test(base))) return NULL;
  if (/^(bool|tinyint\(1\))/i.test(t) && /^\s*(true|false)\s*$/i.test(text)) {
    return { t: "Bool", v: /true/i.test(text) };
  }
  return textToValue(text, base || undefined);
}

/**
 * Where each pasted cell goes. A selection that is a whole multiple of the
 * block is filled with copies of it, as in Excel. Rows past the end become
 * new rows, unless the server still has rows the grid has not loaded: those
 * would be overwritten in Excel, so adding new ones instead would be wrong.
 */
export function planPaste(
  values: readonly (readonly string[])[],
  target: { col: number; row: number; width: number; height: number },
  grid: PasteGrid,
): PastePlan {
  const plan: PastePlan = { cells: [], newRows: [], notes: [] };
  // Excel ends its text with a line break.
  const last = values[values.length - 1];
  const block = values.length > 1 && last.every((c) => c === "") && last.length <= 1 ? values.slice(0, -1) : values;
  const h = block.length;
  const w = Math.max(0, ...block.map((r) => r.length));
  if (h === 0 || w === 0) return plan;

  const tiles = target.width % w === 0 && target.height % h === 0;
  const height = tiles ? target.height : h;
  const width = tiles ? target.width : w;
  const mayAdd = !grid.hasMore || target.row >= grid.loadedRows;

  const readOnly = new Set<string>();
  let cutRows = 0;
  for (let y = 0; y < height; y++) {
    const row = target.row + y;
    const isNew = row >= grid.totalRows;
    if (isNew && !mayAdd) {
      cutRows++;
      continue;
    }
    const added: Record<string, DbValue> = {};
    for (let x = 0; x < width; x++) {
      const text = block[y % h][x % w];
      const col = grid.columns[target.col + x];
      if (text === undefined || !col) continue;
      if (!col.writable) {
        readOnly.add(col.name);
        continue;
      }
      if (!isNew) plan.cells.push({ row, column: col.name, value: pasteValue(text, col.type) });
      // An empty cell of a new row is left to the column's default.
      else if (text !== "") added[col.name] = pasteValue(text, col.type);
    }
    if (Object.keys(added).length > 0) plan.newRows.push(added);
  }

  const cutCols = Math.max(0, target.col + width - grid.columns.length);
  if (cutCols > 0) plan.notes.push(`${cutCols} column(s) did not fit to the right of the selected cell.`);
  if (cutRows > 0) {
    plan.notes.push(`${cutRows} row(s) were left out: the table has more rows that are not loaded yet. Scroll down first, or paste into a new row.`);
  }
  if (readOnly.size > 0) plan.notes.push(`Not pasted into ${[...readOnly].join(", ")}: this column cannot be edited as text.`);
  return plan;
}
