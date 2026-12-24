import { describe, expect, it } from "vitest";
import { parseTsv, pasteValue, planPaste, type PasteGrid } from "./pasteCells";

const grid: PasteGrid = {
  columns: [
    { name: "id", type: "int", writable: true },
    { name: "name", type: "varchar(20)", writable: true },
    { name: "sum", type: "int", writable: false },
  ],
  loadedRows: 3,
  totalRows: 3,
  hasMore: false,
};
const cell = (col: number, row: number, width = 1, height = 1) => ({ col, row, width, height });

describe("planPaste", () => {
  it("writes a block from the selected cell and adds rows past the end", () => {
    const p = planPaste([["1", "a"], ["2", "b"], ["", "c"], [""]], cell(0, 1), grid);
    expect(p.cells.map((c) => [c.row, c.column])).toEqual([[1, "id"], [1, "name"], [2, "id"], [2, "name"]]);
    expect(p.newRows).toEqual([{ name: { t: "Text", v: "c" } }]);
    expect(p.notes).toEqual([]);
  });
  it("fills a larger selection with copies", () => {
    expect(planPaste([["x"]], cell(1, 0, 1, 3), grid).cells.map((c) => c.row)).toEqual([0, 1, 2]);
    // Not a multiple: the block is pasted once.
    expect(planPaste([["x"], ["y"]], cell(1, 0, 1, 3), grid).cells).toHaveLength(2);
  });
  it("does not add rows while others are not loaded", () => {
    const more = { ...grid, hasMore: true };
    const p = planPaste([["1"], ["2"]], cell(0, 2), more);
    expect(p.cells).toHaveLength(1);
    expect(p.newRows).toEqual([]);
    expect(p.notes[0]).toMatch(/1 row\(s\) were left out/);
    // Pasting into a row that is new already is fine.
    expect(planPaste([["1"], ["2"]], cell(0, 3), { ...more, totalRows: 4 }).newRows).toHaveLength(1);
  });
  it("reports columns it cannot fill", () => {
    const p = planPaste([["a", "9", "z"]], cell(1, 0), grid);
    expect(p.cells).toHaveLength(1);
    expect(p.notes).toHaveLength(2);
  });
  it("keeps one deliberately empty cell", () => {
    expect(planPaste([[""]], cell(1, 0), grid).cells).toEqual([{ row: 0, column: "name", value: { t: "Text", v: "" } }]);
    expect(planPaste([], cell(1, 0), grid).cells).toEqual([]);
  });
});

describe("parseTsv", () => {
  it("reads what spreadsheets copy", () => {
    expect(parseTsv('a\t"two\r\nlines ""q"""\r\n\t5\r\n')).toEqual([["a", 'two\r\nlines "q"'], ["", "5"], [""]]);
    expect(parseTsv("x")).toEqual([["x"]]);
    expect(parseTsv("a\r\nb")).toEqual([["a"], ["b"]]);
  });
  it("leaves other quotes alone", () => {
    expect(parseTsv('"a" b\t5"\t"open')).toEqual([['"a" b', '5"', '"open']]);
  });
});

describe("pasteValue", () => {
  it("follows the column type", () => {
    expect(pasteValue(" 12.50 ", "decimal(10,2)")).toEqual({ t: "Decimal", v: "12.50" });
    expect(pasteValue("", "int unsigned")).toEqual({ t: "Null" });
    expect(pasteValue("", "timestamp")).toEqual({ t: "Null" });
    expect(pasteValue("", "text")).toEqual({ t: "Text", v: "" });
    expect(pasteValue("TRUE", "tinyint(1)")).toEqual({ t: "Bool", v: true });
    expect(pasteValue("5", "enum('int','5')")).toEqual({ t: "Text", v: "5" });
    expect(pasteValue("007", "varchar(9)")).toEqual({ t: "Text", v: "007" });
  });
});
