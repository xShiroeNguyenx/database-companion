import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CompactSelection,
  DataEditor,
  GridCellKind,
  type CellClickedEventArgs,
  type DataEditorRef,
  type EditableGridCell,
  type GridCell,
  type GridColumn,
  type GridKeyEventArgs,
  type GridSelection,
  type HeaderClickedEventArgs,
  type Item,
  type Theme,
} from "@glideapps/glide-data-grid";
import "@glideapps/glide-data-grid/dist/index.css";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { duplicateRowValues, editorKind, INSERT_LABELS, insertText, isGenerated, type InsertKind } from "../../lib/cellEditing";
import { planPaste } from "../../lib/pasteCells";
import { toggleDeletes } from "../../lib/rowChanges";
import { makeFormatter, noFormatting } from "../../lib/format";
import { sortIndicator, toggleSort, type SortKey } from "../../lib/gridSort";
import { ipc } from "../../lib/ipc";
import {
  fkFollowWhere,
  fkForColumn,
  parseValueList,
  quickFilterClause,
  type QuickFilterOp,
} from "../../lib/quickFilter";
import { textToValue } from "../../lib/sqlLiteral";
import { useConnections } from "../../stores/connections";
import { usePlugins } from "../../stores/plugins";
import { emptyEdits, useResults, type PendingEdits } from "../../stores/results";
import { useSettings } from "../../stores/settings";
import { useTabs } from "../../stores/tabs";
import type { DbValue, EntityMeta, FkInfo, NamespacePath, QueryResult } from "../../types/db";
import { displayValue, errorMessage, NULL } from "../../types/db";
import { CellEditContext, EDITORS, type CellEditContextValue, type EditTarget } from "./CellEditors";
import { BINARY_TYPE } from "../transfer/InsertFilesDialog";
import { CellInspector } from "./CellInspector";
import { FilterPromptDialog, GridContextMenu, HeaderContextMenu, type QuickFilterEntry } from "./GridMenus";
import { cellTints, gridDarkTheme, gridLightTheme } from "./gridTheme";
import { formatCells, pastedCells, type CopyFormat } from "./clipboard";

export type { SortKey } from "../../lib/gridSort";

interface Props {
  tabId: string;
  /** Editable grids need the key columns to build WHERE clauses. */
  editable?: boolean;
  /** Columns that cannot be written even though the grid is editable. */
  readOnly?: ReadonlySet<string>;
  /** Hidden columns, when the owner keeps them; else the grid does. */
  hidden?: ReadonlySet<string>;
  onHiddenChange?: (hidden: Set<string>) => void;
  /**
   * DataTab: the server-side sort keys, re-queried on change. Omitted
   * (QueryTab) ⇒ the grid sorts its loaded rows client-side instead.
   */
  sorts?: SortKey[];
  onSortChange?: (sorts: SortKey[]) => void;
  /** DataTab only: re-fetch one cell in full for the inspector. */
  readFullCell?: (rowIndex: number, column: string) => Promise<DbValue>;
  /** Table name for "Copy as SQL INSERT". */
  tableName?: string;
  /**
   * DataTab: the table's structure. Enables typed editors (ENUM/SET,
   * date/time, foreign-key lookup), foreign-key navigation and
   * "duplicate row without keys".
   */
  meta?: EntityMeta | null;
  /** Namespace of the table, for foreign-key lookups. */
  namespace?: NamespacePath;
  /** DataTab: add a condition to the table filter (quick filters). */
  onAddFilter?: (clause: string) => void;
  /** DataTab: open the row a foreign key points at. */
  onFollowFk?: (fk: FkInfo, where: string) => void;
}

function numericOf(v: DbValue): number | null {
  return v.t === "Int" || v.t === "UInt" || v.t === "Float" ? v.v : null;
}

function compareValues(a: DbValue, b: DbValue): number {
  if (a.t === "Null") return b.t === "Null" ? 0 : -1;
  if (b.t === "Null") return 1;
  const na = numericOf(a);
  const nb = numericOf(b);
  if (na !== null && nb !== null) return na - nb;
  return displayValue(a).localeCompare(displayValue(b), undefined, { numeric: true });
}

const NO_COLUMNS: ReadonlySet<string> = new Set();
/** Pasting is handled here: the grid's own way asks for clipboard permission. */
const KEYBINDINGS = { paste: false };

const MENU_FILTER_OPS: QuickFilterOp[] = ["eq", "ne", "gt", "lt", "contains", "starts", "ends", "null", "notnull"];

export function ResultGrid({
  tabId,
  editable = false,
  readOnly = NO_COLUMNS,
  hidden: hiddenProp,
  onHiddenChange,
  sorts,
  onSortChange,
  readFullCell,
  tableName,
  meta,
  namespace,
  onAddFilter,
  onFollowFk,
}: Props) {
  const state = useResults((s) => s.byTab[tabId]);
  const setEdits = useResults((s) => s.setEdits);
  const loadMore = useResults((s) => s.loadMore);
  const theme = useSettings((s) => s.theme);
  const gridTheme = theme === "light" ? gridLightTheme : gridDarkTheme;
  const tints = cellTints[theme];
  const gridRef = useRef<DataEditorRef>(null);
  const [widths, setWidths] = useState<Record<string, number>>({});
  const [inspect, setInspect] = useState<{ column: string; value: DbValue; row: number } | null>(
    null,
  );
  const [selection, setSelection] = useState<GridSelection | undefined>(undefined);
  const selectionRef = useRef<GridSelection | undefined>(undefined);
  selectionRef.current = selection;
  const [clientSorts, setClientSorts] = useState<SortKey[]>([]);
  const [ownHidden, setOwnHidden] = useState<ReadonlySet<string>>(NO_COLUMNS);
  const hidden = hiddenProp ?? ownHidden;
  const setHidden = onHiddenChange ?? setOwnHidden;
  const [menu, setMenu] = useState<{ x: number; y: number; col: number; row: number } | null>(null);
  const [headerMenu, setHeaderMenu] = useState<{ x: number; y: number; col: number } | null>(null);
  const [prompt, setPrompt] = useState<{ column: string; type: string | undefined; initial: string } | null>(
    null,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [find, setFind] = useState<{ open: boolean; query: string; idx: number }>({
    open: false,
    query: "",
    idx: 0,
  });
  const menuPos = useRef({ x: 0, y: 0 });
  const findInputRef = useRef<HTMLInputElement>(null);

  const result = state?.result ?? null;
  const edits = state?.edits ?? emptyEdits();
  const serverSort = onSortChange !== undefined;
  const activeSorts = serverSort ? (sorts ?? []) : clientSorts;

  const profileId = useTabs((s) => s.tabs.find((t) => t.id === tabId)?.profileId ?? null);
  const engine = useConnections((s) => s.profiles.find((p) => p.id === profileId)?.engine);

  // Display column index → physical result column index (hidden columns skipped).
  const visCols = useMemo<number[]>(() => {
    const all = (result?.columns ?? []).map((_, i) => i);
    const shown = all.filter((i) => !hidden.has(result!.columns[i].name));
    return shown.length > 0 ? shown : all;
  }, [result, hidden]);

  const colMeta = useCallback(
    (name: string) => meta?.columns.find((c) => c.name === name),
    [meta],
  );
  const typeOf = useCallback(
    (physCol: number): string | undefined => {
      const c = result?.columns[physCol];
      if (!c) return undefined;
      return colMeta(c.name)?.data_type ?? c.type_name;
    },
    [result, colMeta],
  );

  const columns = useMemo<GridColumn[]>(
    () =>
      visCols.map((i) => {
        const c = result!.columns[i];
        return {
          id: c.name,
          title: c.name + sortIndicator(activeSorts, c.name),
          width: widths[c.name] ?? defaultWidth(c.type_name),
        };
      }),
    [visCols, result, widths, activeSorts],
  );

  const totalRows = (result?.rows.length ?? 0) + edits.inserts.length;

  // Client-side sort (QueryTab): a display→physical row index map over the
  // loaded rows. Edits are kept by physical row, and new rows stay at the end.
  const displayOrder = useMemo<number[] | null>(() => {
    if (!result || serverSort || clientSorts.length === 0) return null;
    const keys = clientSorts
      .map((s) => ({ ci: result.columns.findIndex((c) => c.name === s.column), sign: s.dir === "asc" ? 1 : -1 }))
      .filter((k) => k.ci >= 0);
    if (keys.length === 0) return null;
    const order = result.rows.map((_, i) => i);
    order.sort((a, b) => {
      for (const k of keys) {
        const d = compareValues(result.rows[a][k.ci] ?? NULL, result.rows[b][k.ci] ?? NULL);
        if (d !== 0) return d * k.sign;
      }
      return a - b;
    });
    return order;
  }, [result, serverSort, clientSorts]);

  const mapRow = useCallback(
    (displayRow: number) =>
      displayOrder && displayRow < displayOrder.length ? displayOrder[displayRow] : displayRow,
    [displayOrder],
  );

  /** Value at a physical column / physical row, with pending edits applied. */
  const cellValue = useCallback(
    (physCol: number, physRow: number): { v: DbValue; edited: boolean; inserted: boolean } => {
      const r = result as QueryResult;
      const name = r.columns[physCol].name;
      if (physRow >= r.rows.length) {
        const v = edits.inserts[physRow - r.rows.length]?.[name] ?? NULL;
        return { v, edited: true, inserted: true };
      }
      const upd = edits.updates[physRow]?.[name];
      if (upd !== undefined) return { v: upd, edited: true, inserted: false };
      return { v: r.rows[physRow][physCol] ?? NULL, edited: false, inserted: false };
    },
    [result, edits],
  );

  /** Every column of one physical row, by name. */
  const rowRecord = useCallback(
    (physRow: number): Record<string, DbValue> => {
      const out: Record<string, DbValue> = {};
      result?.columns.forEach((c, i) => {
        out[c.name] = cellValue(i, physRow).v;
      });
      return out;
    },
    [result, cellValue],
  );

  /** Buffer a new value for one cell (physical coordinates). */
  const writeCell = useCallback(
    (physCol: number, physRow: number, v: DbValue) => {
      if (!result) return;
      const name = result.columns[physCol].name;
      const next: PendingEdits = structuredClone(edits);
      if (physRow >= result.rows.length) {
        const idx = physRow - result.rows.length;
        next.inserts[idx] = { ...(next.inserts[idx] ?? {}), [name]: v };
      } else {
        next.updates[physRow] = { ...(next.updates[physRow] ?? {}), [name]: v };
      }
      setEdits(tabId, next);
    },
    [result, edits, setEdits, tabId],
  );
  const writeCellRef = useRef(writeCell);
  writeCellRef.current = writeCell;

  // Find matches over loaded rows, in display order (for jump-to-match).
  const matches = useMemo<{ col: number; row: number }[]>(() => {
    if (!result || !find.query.trim()) return [];
    const q = find.query.toLowerCase();
    const out: { col: number; row: number }[] = [];
    for (let row = 0; row < totalRows && out.length < 5000; row++) {
      const phys = mapRow(row);
      for (let d = 0; d < visCols.length; d++) {
        if (displayValue(cellValue(visCols[d], phys).v).toLowerCase().includes(q)) out.push({ col: d, row });
      }
    }
    return out;
  }, [result, find.query, totalRows, mapRow, cellValue, visCols]);

  const activeMatch = matches[find.idx];

  // Plugin column formatters: display-only, so the underlying value (and any
  // edit made through the overlay) stays exactly what the engine returned.
  const pluginItems = usePlugins((s) => s.items);
  const pluginsDisabled = usePlugins((s) => s.disabled);
  const format = useMemo(
    () => (result ? makeFormatter(result.columns, engine) : noFormatting),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [result?.columns, engine, pluginItems, pluginsDisabled],
  );

  const getCellContent = useCallback(
    (cell: Item): GridCell => {
      const [col, row] = cell;
      const physCol = visCols[col];
      if (!result || physCol === undefined || row >= totalRows) {
        return { kind: GridCellKind.Text, data: "", displayData: "", allowOverlay: false };
      }
      const phys = mapRow(row);
      const canEdit = editable && !readOnly.has(result.columns[physCol].name);
      const { v, edited } = cellValue(physCol, phys);
      const deleted = edits.deletes.includes(phys);
      const isMatch = activeMatch && activeMatch.col === col && activeMatch.row === row;
      const themeOverride: Partial<Theme> | undefined = isMatch
        ? tints.match
        : deleted
          ? tints.deleted
          : edited
            ? tints.edited
            : undefined;

      const formatted = format(physCol, v);

      switch (v.t) {
        case "Int":
        case "UInt":
        case "Float":
          return {
            kind: GridCellKind.Number,
            data: v.v,
            displayData: formatted ?? String(v.v),
            allowOverlay: canEdit,
            themeOverride,
          };
        case "Bool":
          return {
            kind: GridCellKind.Boolean,
            data: v.v,
            allowOverlay: false,
            readonly: !canEdit,
            themeOverride,
          };
        case "Null":
          return {
            kind: GridCellKind.Text,
            data: "",
            displayData: "NULL",
            allowOverlay: canEdit,
            themeOverride: themeOverride ?? tints.nullText,
          };
        default: {
          const text = displayValue(v);
          const shown = formatted ?? text;
          return {
            kind: GridCellKind.Text,
            data: text,
            displayData: shown.length > 200 ? `${shown.slice(0, 200)}…` : shown,
            allowOverlay: true,
            readonly: !canEdit,
            themeOverride,
          };
        }
      }
    },
    [visCols, result, totalRows, cellValue, mapRow, edits.deletes, editable, readOnly, activeMatch, tints, format],
  );

  const onCellEdited = useCallback(
    (cell: Item, newValue: EditableGridCell) => {
      if (!result || !editable) return;
      const [col, row] = cell;
      const physCol = visCols[col];
      if (physCol === undefined || readOnly.has(result.columns[physCol].name)) return;
      const physRow = mapRow(row);
      const orig = cellValue(physCol, physRow).v;
      let v: DbValue;
      switch (newValue.kind) {
        case GridCellKind.Number: {
          const n = newValue.data;
          if (n === undefined || n === null || Number.isNaN(n)) {
            v = NULL;
          } else if ((orig.t === "Int" || orig.t === "UInt") && Number.isInteger(n)) {
            v = { t: orig.t, v: n };
          } else {
            v = { t: "Float", v: n };
          }
          break;
        }
        case GridCellKind.Boolean:
          v = newValue.data == null ? NULL : { t: "Bool", v: newValue.data };
          break;
        default: {
          const text = "data" in newValue ? String(newValue.data ?? "") : "";
          if (orig.t === "Json") {
            try {
              v = { t: "Json", v: JSON.parse(text) };
            } catch {
              v = { t: "Text", v: text };
            }
          } else if (orig.t === "DateTime") {
            v = { t: "DateTime", v: text };
          } else {
            v = { t: "Text", v: text };
          }
        }
      }
      writeCell(physCol, physRow, v);
    },
    [result, editable, readOnly, visCols, mapRow, cellValue, writeCell],
  );

  // ---- Typed editors (ENUM/SET, date/time, FK lookup) ----
  // Glide does not pass the cell's location to `provideEditor`; the editor
  // always opens on the current selection, so the target is resolved here.
  const editTargetRef = useRef<{ physCol: number; physRow: number; target: EditTarget } | null>(null);

  const provideEditor = useCallback(
    (_cell: GridCell) => {
      editTargetRef.current = null;
      if (!editable || !result || !meta || !engine) return undefined;
      const loc = selectionRef.current?.current?.cell;
      if (!loc) return undefined;
      const physCol = visCols[loc[0]];
      if (physCol === undefined) return undefined;
      const physRow = mapRow(loc[1]);
      const name = result.columns[physCol].name;
      const column = colMeta(name);
      if (!column || readOnly.has(name)) return undefined;
      const fk = fkForColumn(meta.foreign_keys, name);
      const kind: EditTarget["kind"] | null =
        fk && fk.columns.length === 1 ? "fk" : editorKind(column, engine);
      if (!kind) return undefined;
      editTargetRef.current = {
        physCol,
        physRow,
        target: { column, value: cellValue(physCol, physRow).v, kind, fk },
      };
      return { editor: EDITORS[kind], disablePadding: true, disableStyling: true };
    },
    [editable, readOnly, result, meta, engine, visCols, mapRow, colMeta, cellValue],
  );

  const editCtx = useMemo<CellEditContextValue>(
    () => ({
      target: () => editTargetRef.current?.target ?? null,
      commit: (v) => {
        const t = editTargetRef.current;
        if (t) writeCellRef.current(t.physCol, t.physRow, v);
      },
      profileId,
      engine,
      namespace,
    }),
    [profileId, engine, namespace],
  );

  const onVisibleRegionChanged = useCallback(
    (range: { y: number; height: number }) => {
      if (!result) return;
      if (result.has_more && range.y + range.height >= result.rows.length - 100) {
        void loadMore(tabId);
      }
    },
    [result, loadMore, tabId],
  );

  const openInspector = useCallback(
    (col: number, displayRow: number) => {
      const physCol = visCols[col];
      if (!result || physCol === undefined) return;
      const phys = mapRow(displayRow);
      const { v } = cellValue(physCol, phys);
      setInspect({ column: result.columns[physCol].name, value: v, row: phys });
    },
    [result, visCols, cellValue, mapRow],
  );

  const onCellActivated = useCallback(
    (cell: Item) => {
      const physCol = visCols[cell[0]];
      if (!result || physCol === undefined) return;
      const { v } = cellValue(physCol, mapRow(cell[1]));
      if (v.t === "Json" || v.t === "TextPreview" || v.t === "Bytes" || displayValue(v).length > 200) {
        openInspector(cell[0], cell[1]);
      }
    },
    [result, visCols, cellValue, mapRow, openInspector],
  );

  /** Delete key: rows selected → toggle row deletion; cells → set NULL. */
  const onDelete = useCallback(
    (sel: GridSelection): boolean => {
      if (!result || !editable) return false;
      if (sel.rows.length > 0) {
        setEdits(tabId, toggleDeletes(edits, result.rows.length, sel.rows.toArray().map(mapRow)));
        return false;
      }
      const next: PendingEdits = structuredClone(edits);
      if (sel.current) {
        const { x, y, width, height } = sel.current.range;
        for (let c = x; c < x + width; c++) {
          const physCol = visCols[c];
          const name = physCol === undefined ? undefined : result.columns[physCol]?.name;
          if (!name || readOnly.has(name)) continue;
          for (let dr = y; dr < y + height; dr++) {
            const r = mapRow(dr);
            if (r >= result.rows.length) {
              const idx = r - result.rows.length;
              next.inserts[idx] = { ...(next.inserts[idx] ?? {}), [name]: NULL };
            } else {
              next.updates[r] = { ...(next.updates[r] ?? {}), [name]: NULL };
            }
          }
        }
        setEdits(tabId, next);
        return false;
      }
      return false;
    },
    [result, editable, readOnly, edits, visCols, mapRow, setEdits, tabId],
  );

  // ---- Sorting & column visibility ----
  const applySorts = useCallback(
    (next: SortKey[]) => {
      if (serverSort) onSortChange?.(next);
      else setClientSorts(next);
    },
    [serverSort, onSortChange],
  );

  const onHeaderClicked = useCallback(
    (colIndex: number, e: HeaderClickedEventArgs) => {
      const physCol = visCols[colIndex];
      const name = physCol === undefined ? undefined : result?.columns[physCol]?.name;
      if (!name) return;
      applySorts(toggleSort(activeSorts, name, e.shiftKey));
    },
    [visCols, result, applySorts, activeSorts],
  );

  const hideColumn = useCallback(
    (name: string) => {
      // Never hide the last visible column.
      if (visCols.length > 1) setHidden(new Set(hidden).add(name));
    },
    [visCols.length, hidden, setHidden],
  );

  // ---- Context menu: collect the region to act on (physical rows/cols) ----
  const collectRegion = useCallback(
    (clickCol: number, clickRow: number): { cols: number[]; rows: number[] } => {
      const sel = selection;
      if (sel?.rows && sel.rows.length > 0) {
        return { cols: visCols, rows: sel.rows.toArray() };
      }
      if (sel?.current && (sel.current.range.width > 1 || sel.current.range.height > 1)) {
        const { x, y, width, height } = sel.current.range;
        return {
          cols: Array.from({ length: width }, (_, i) => visCols[x + i]).filter((c) => c !== undefined),
          rows: Array.from({ length: height }, (_, i) => y + i),
        };
      }
      return { cols: [visCols[clickCol]].filter((c) => c !== undefined), rows: [clickRow] };
    },
    [selection, visCols],
  );

  const copyAs = useCallback(
    (fmt: CopyFormat, clickCol: number, clickRow: number) => {
      if (!result) return;
      const { cols, rows } = collectRegion(clickCol, clickRow);
      const colNames = cols.map((c) => result.columns[c].name);
      const data = rows.map((dr) => cols.map((c) => cellValue(c, mapRow(dr)).v));
      const text = formatCells(fmt, colNames, data, tableName ?? result.columns[0]?.name ?? "table");
      void navigator.clipboard.writeText(text).catch(() => setNotice("Could not write to the clipboard."));
      setMenu(null);
    },
    [result, collectRegion, cellValue, mapRow, tableName],
  );

  /** Write into every cell of the region; `valueOf` gets the physical column. */
  const fillRegion = useCallback(
    (clickCol: number, clickRow: number, valueOf: (physCol: number) => DbValue) => {
      if (!result || !editable) return;
      const { cols, rows } = collectRegion(clickCol, clickRow);
      const next: PendingEdits = structuredClone(edits);
      for (const dr of rows) {
        const phys = mapRow(dr);
        for (const c of cols) {
          const name = result.columns[c].name;
          if (readOnly.has(name)) continue;
          const v = valueOf(c);
          if (phys >= result.rows.length) {
            next.inserts[phys - result.rows.length] = {
              ...(next.inserts[phys - result.rows.length] ?? {}),
              [name]: v,
            };
          } else {
            next.updates[phys] = { ...(next.updates[phys] ?? {}), [name]: v };
          }
        }
      }
      setEdits(tabId, next);
      setMenu(null);
    },
    [result, editable, readOnly, edits, collectRegion, mapRow, setEdits, tabId],
  );

  /** What the open menu would insert: fixed when it opens, so the preview is what gets written. */
  const insertPreview = useMemo(() => {
    const now = new Date();
    const out = {} as Record<InsertKind, string>;
    for (const k of Object.keys(INSERT_LABELS) as InsertKind[]) {
      out[k] = insertText(k, now.getTime(), -now.getTimezoneOffset(), crypto.randomUUID());
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu]);

  const insertValue = (kind: InsertKind, clickCol: number, clickRow: number) => {
    let first = true;
    fillRegion(clickCol, clickRow, (c) => {
      // Several cells get a UUID each.
      const text = kind === "uuid" && !first ? crypto.randomUUID() : insertPreview[kind];
      first = false;
      return textToValue(text, typeOf(c));
    });
  };

  const duplicateRow = useCallback(
    (clickRow: number, withKeys: boolean) => {
      if (!result || !editable) return;
      const row = rowRecord(mapRow(clickRow));
      for (const name of readOnly) delete row[name];
      const values = meta ? duplicateRowValues(row, meta.columns, withKeys) : row;
      const next: PendingEdits = structuredClone(edits);
      next.inserts.push(values);
      setEdits(tabId, next);
      setMenu(null);
    },
    [result, editable, readOnly, rowRecord, mapRow, meta, edits, setEdits, tabId],
  );

  const deleteRows = useCallback(
    (clickRow: number) => {
      if (!result || !editable) return;
      const { rows } = collectRegion(0, clickRow);
      setEdits(tabId, toggleDeletes(edits, result.rows.length, rows.map(mapRow)));
      setMenu(null);
    },
    [result, editable, edits, collectRegion, mapRow, setEdits, tabId],
  );

  const copyCell = useCallback(
    (col: number, displayRow: number) => {
      const physCol = visCols[col];
      if (!result || physCol === undefined) return;
      const { v } = cellValue(physCol, mapRow(displayRow));
      void navigator.clipboard
        .writeText(v.t === "Null" ? "" : displayValue(v))
        .catch(() => setNotice("Could not write to the clipboard."));
      setMenu(null);
    },
    [result, visCols, cellValue, mapRow],
  );

  /** Read a file into one cell: binary columns get bytes, others UTF-8 text. */
  const loadFileIntoCell = useCallback(
    async (col: number, displayRow: number) => {
      setMenu(null);
      const physCol = visCols[col];
      if (!result || !editable || physCol === undefined) return;
      if (readOnly.has(result.columns[physCol].name)) {
        setNotice(`${result.columns[physCol].name} is not a column of the table, so it cannot be changed.`);
        return;
      }
      const physRow = mapRow(displayRow);
      const current = cellValue(physCol, physRow).v;
      const binary = current.t === "Bytes" || BINARY_TYPE.test(typeOf(physCol) ?? "");
      try {
        const path = await openFileDialog({ multiple: false, directory: false });
        if (typeof path !== "string") return;
        const v: DbValue = binary
          ? await ipc.readBinaryFile(path)
          : { t: "Text", v: await ipc.readTextFile(path) };
        writeCell(physCol, physRow, v);
        setNotice(null);
      } catch (e) {
        setNotice(`Load file: ${errorMessage(e)}`);
      }
    },
    [result, editable, readOnly, visCols, mapRow, cellValue, typeOf, writeCell],
  );

  // ---- Paste ----
  const paste = (cells: string[][]) => {
    if (!result) return;
    const sel = selectionRef.current;
    const target = sel?.current
      ? { col: sel.current.range.x, row: sel.current.range.y, width: sel.current.range.width, height: sel.current.range.height }
      : sel && sel.rows.length > 0
        ? { col: 0, row: sel.rows.first()!, width: 1, height: 1 }
        : null;
    if (!target) return;
    const plan = planPaste(cells, target, {
      columns: visCols.map((i) => {
        const { name } = result.columns[i];
        const type = typeOf(i);
        const column = colMeta(name);
        return { name, type, writable: !readOnly.has(name) && !BINARY_TYPE.test(type ?? "") && !(column && isGenerated(column)) };
      }),
      loadedRows: result.rows.length,
      totalRows,
      hasMore: result.has_more,
    });
    const next: PendingEdits = structuredClone(edits);
    for (const { row, column, value } of plan.cells) {
      const phys = mapRow(row);
      if (phys >= result.rows.length) next.inserts[phys - result.rows.length][column] = value;
      else next.updates[phys] = { ...next.updates[phys], [column]: value };
    }
    next.inserts.push(...plan.newRows);
    setEdits(tabId, next);
    setNotice(plan.notes.length > 0 ? `Paste: ${plan.notes.join(" ")}` : null);
  };
  const pasteRef = useRef(paste);
  pasteRef.current = paste;
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!editable) return;
    const onPaste = (e: ClipboardEvent) => {
      const focus = document.activeElement;
      // Text boxes over the grid (cell editor, find) paste for themselves.
      if (!e.clipboardData || !rootRef.current?.contains(focus) || focus instanceof HTMLInputElement || focus instanceof HTMLTextAreaElement) {
        return;
      }
      e.preventDefault();
      pasteRef.current(pastedCells(e.clipboardData));
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [editable]);

  // ---- Quick filters & foreign keys (context menu) ----
  const menuInfo = useMemo(() => {
    if (!menu || !result || !engine) return null;
    const physCol = visCols[menu.col];
    if (physCol === undefined) return null;
    const name = result.columns[physCol].name;
    const physRow = mapRow(menu.row);
    const v = cellValue(physCol, physRow).v;
    const type = typeOf(physCol);
    let quickFilters: { valuePreview: string; entries: QuickFilterEntry[] } | undefined;
    if (onAddFilter) {
      const text = v.t === "Null" ? "NULL" : displayValue(v);
      quickFilters = {
        valuePreview: text.length > 28 ? `${text.slice(0, 28)}…` : text,
        entries: MENU_FILTER_OPS.map((op) => ({
          op,
          clause: quickFilterClause(engine, name, type, op, v),
        })),
      };
    }
    const fk = meta && onFollowFk ? fkForColumn(meta.foreign_keys, name) : undefined;
    const fkWhere = fk ? fkFollowWhere(engine, fk, rowRecord(physRow)) : null;
    return { name, type, v, quickFilters, fk, fkWhere };
  }, [menu, result, engine, visCols, mapRow, cellValue, typeOf, onAddFilter, meta, onFollowFk, rowRecord]);

  const buildPromptClause = useCallback(
    (op: QuickFilterOp, text: string): string | null => {
      if (!prompt || !engine) return null;
      if (op === "in") {
        const items = parseValueList(text).map((s) => textToValue(s, prompt.type));
        return quickFilterClause(engine, prompt.column, prompt.type, "in", items);
      }
      return quickFilterClause(engine, prompt.column, prompt.type, op, textToValue(text, prompt.type));
    },
    [prompt, engine],
  );

  // ---- Find navigation ----
  const jumpTo = useCallback(
    (idx: number) => {
      const m = matches[idx];
      if (!m) return;
      setFind((f) => ({ ...f, idx }));
      setSelection({
        columns: CompactSelection.empty(),
        rows: CompactSelection.empty(),
        current: {
          cell: [m.col, m.row],
          range: { x: m.col, y: m.row, width: 1, height: 1 },
          rangeStack: [],
        },
      });
      gridRef.current?.scrollTo(m.col, m.row, "both", 0, 0, { vAlign: "center" });
    },
    [matches],
  );

  const onGridKeyDown = useCallback((e: GridKeyEventArgs) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === "f" || e.key === "F")) {
      e.preventDefault();
      e.stopPropagation();
      setFind((f) => ({ ...f, open: true }));
      setTimeout(() => findInputRef.current?.focus(), 0);
    }
  }, []);

  // Reset find index when the query changes.
  useEffect(() => {
    setFind((f) => ({ ...f, idx: 0 }));
  }, [find.query]);

  if (!result) return null;

  const headerName = headerMenu ? result.columns[visCols[headerMenu.col]]?.name : undefined;

  return (
    <CellEditContext.Provider value={editCtx}>
      <div
        ref={rootRef}
        className="relative h-full min-h-0"
        onContextMenuCapture={(e) => {
          menuPos.current = { x: e.clientX, y: e.clientY };
        }}
      >
        <DataEditor
          ref={gridRef}
          columns={columns}
          rows={totalRows}
          getCellContent={getCellContent}
          onCellEdited={editable ? onCellEdited : undefined}
          provideEditor={editable && meta ? provideEditor : undefined}
          onCellActivated={onCellActivated}
          onHeaderClicked={onHeaderClicked}
          onHeaderContextMenu={(col: number, e: HeaderClickedEventArgs) => {
            e.preventDefault();
            setMenu(null);
            setHeaderMenu({ x: menuPos.current.x, y: menuPos.current.y, col });
          }}
          onVisibleRegionChanged={onVisibleRegionChanged}
          onColumnResize={(col, w) => setWidths((s) => ({ ...s, [col.id as string]: w }))}
          onDelete={editable ? onDelete : undefined}
          onKeyDown={onGridKeyDown}
          keybindings={KEYBINDINGS}
          onCellContextMenu={(cell: Item, e: CellClickedEventArgs) => {
            e.preventDefault();
            setHeaderMenu(null);
            setMenu({ x: menuPos.current.x, y: menuPos.current.y, col: cell[0], row: cell[1] });
          }}
          gridSelection={selection}
          onGridSelectionChange={setSelection}
          rowMarkers={editable ? "both" : "number"}
          smoothScrollX
          smoothScrollY
          theme={gridTheme}
          width="100%"
          height="100%"
          getCellsForSelection
        />

        {!serverSort && clientSorts.length > 0 && result.has_more && (
          <div className="pointer-events-none absolute bottom-2 left-2 z-40 rounded bg-zinc-800/90 px-2 py-0.5 text-[10px] text-amber-300">
            sorted loaded rows only
          </div>
        )}

        {hidden.size > 0 && (
          <button
            className="absolute bottom-2 right-2 z-40 rounded bg-zinc-800/90 px-2 py-0.5 text-[10px] text-sky-300 hover:bg-zinc-700"
            onClick={() => setHidden(new Set())}
            title={[...hidden].join(", ")}
          >
            {hidden.size} hidden column{hidden.size > 1 ? "s" : ""} · show all
          </button>
        )}

        {notice && (
          <div className="absolute bottom-8 left-2 right-2 z-40 flex items-start gap-2 rounded border border-red-900 bg-red-950/90 px-2 py-1 text-[11px] text-red-200">
            <span className="flex-1 whitespace-pre-wrap">{notice}</span>
            <button className="text-red-300 hover:text-white" onClick={() => setNotice(null)}>
              ✕
            </button>
          </div>
        )}

        {find.open && (
          <FindOverlay
            query={find.query}
            count={matches.length}
            idx={find.idx}
            inputRef={findInputRef}
            onChange={(q) => setFind((f) => ({ ...f, query: q }))}
            onNext={() => matches.length && jumpTo((find.idx + 1) % matches.length)}
            onPrev={() => matches.length && jumpTo((find.idx - 1 + matches.length) % matches.length)}
            onClose={() => setFind((f) => ({ ...f, open: false }))}
          />
        )}

        {menu && (
          <>
            <div className="fixed inset-0 z-40" onMouseDown={() => setMenu(null)} />
            <GridContextMenu
              x={menu.x}
              y={menu.y}
              editable={editable}
              onCopy={(fmt) => copyAs(fmt, menu.col, menu.row)}
              onCopyCell={() => copyCell(menu.col, menu.row)}
              onInspect={() => {
                openInspector(menu.col, menu.row);
                setMenu(null);
              }}
              quickFilters={menuInfo?.quickFilters}
              onAddFilter={
                onAddFilter
                  ? (clause) => {
                      setMenu(null);
                      onAddFilter(clause);
                    }
                  : undefined
              }
              onFilterPrompt={() => {
                if (menuInfo) {
                  setPrompt({
                    column: menuInfo.name,
                    type: menuInfo.type,
                    initial: menuInfo.v.t === "Null" ? "" : displayValue(menuInfo.v),
                  });
                }
                setMenu(null);
              }}
              fkTarget={
                menuInfo?.fk
                  ? { label: menuInfo.fk.ref_table, enabled: menuInfo.fkWhere !== null }
                  : undefined
              }
              onFollowFk={() => {
                if (menuInfo?.fk && menuInfo.fkWhere) onFollowFk?.(menuInfo.fk, menuInfo.fkWhere);
                setMenu(null);
              }}
              onSetNull={() => fillRegion(menu.col, menu.row, () => NULL)}
              insertPreview={insertPreview}
              onInsertValue={(k) => insertValue(k, menu.col, menu.row)}
              onDuplicate={(withKeys) => duplicateRow(menu.row, withKeys)}
              onLoadFile={() => void loadFileIntoCell(menu.col, menu.row)}
              onDeleteRow={() => deleteRows(menu.row)}
            />
          </>
        )}

        {headerMenu && headerName && (
          <>
            <div className="fixed inset-0 z-40" onMouseDown={() => setHeaderMenu(null)} />
            <HeaderContextMenu
              x={headerMenu.x}
              y={headerMenu.y}
              column={headerName}
              sortIndex={activeSorts.findIndex((s) => s.column === headerName)}
              sortCount={activeSorts.length}
              hiddenCount={hidden.size}
              onSort={(dir, additive) => {
                const rest = activeSorts.filter((s) => s.column !== headerName);
                applySorts(additive ? [...rest, { column: headerName, dir }] : [{ column: headerName, dir }]);
                setHeaderMenu(null);
              }}
              onRemoveSort={() => {
                applySorts(activeSorts.filter((s) => s.column !== headerName));
                setHeaderMenu(null);
              }}
              onClearSort={() => {
                applySorts([]);
                setHeaderMenu(null);
              }}
              onHide={() => {
                hideColumn(headerName);
                setHeaderMenu(null);
              }}
              onShowAll={() => {
                setHidden(new Set());
                setHeaderMenu(null);
              }}
              onCopyName={() => {
                void navigator.clipboard
                  .writeText(headerName)
                  .catch(() => setNotice("Could not write to the clipboard."));
                setHeaderMenu(null);
              }}
            />
          </>
        )}

        {prompt && (
          <FilterPromptDialog
            column={prompt.column}
            initial={prompt.initial}
            build={buildPromptClause}
            onApply={(clause) => {
              setPrompt(null);
              onAddFilter?.(clause);
            }}
            onClose={() => setPrompt(null)}
          />
        )}

        {inspect && (
          <CellInspector
            column={inspect.column}
            value={inspect.value}
            onLoadFull={readFullCell ? () => readFullCell(inspect.row, inspect.column) : undefined}
            onClose={() => setInspect(null)}
          />
        )}
      </div>
    </CellEditContext.Provider>
  );
}

function FindOverlay({
  query,
  count,
  idx,
  inputRef,
  onChange,
  onNext,
  onPrev,
  onClose,
}: {
  query: string;
  count: number;
  idx: number;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onChange: (q: string) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}) {
  return (
    <div className="absolute right-3 top-2 z-50 flex items-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 shadow-lg">
      <input
        ref={inputRef}
        className="w-44 rounded bg-zinc-950 px-2 py-0.5 font-mono text-xs text-zinc-200 outline-none"
        placeholder="Find in loaded rows…"
        value={query}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            if (e.shiftKey) onPrev();
            else onNext();
          } else if (e.key === "Escape") {
            onClose();
          }
        }}
      />
      <span className="min-w-12 text-center text-[11px] text-zinc-500">
        {count ? `${idx + 1}/${count}` : query ? "0/0" : ""}
      </span>
      <button className="px-1 text-xs text-zinc-400 hover:text-zinc-100" onClick={onPrev} title="Previous (Shift+Enter)">
        ▲
      </button>
      <button className="px-1 text-xs text-zinc-400 hover:text-zinc-100" onClick={onNext} title="Next (Enter)">
        ▼
      </button>
      <button className="px-1 text-xs text-zinc-400 hover:text-zinc-100" onClick={onClose} title="Close (Esc)">
        ✕
      </button>
    </div>
  );
}

function defaultWidth(typeName: string): number {
  const t = typeName.toLowerCase();
  if (t.includes("int") || t === "bool") return 90;
  if (t.includes("date") || t.includes("time")) return 160;
  if (t === "document" || t.includes("json")) return 380;
  return 180;
}
