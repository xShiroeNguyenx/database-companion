import { useCallback, useMemo, useState } from "react";
import {
  DataEditor,
  GridCellKind,
  type GridCell,
  type GridColumn,
  type Item,
} from "@glideapps/glide-data-grid";
import "@glideapps/glide-data-grid/dist/index.css";
import { useSettings } from "../../stores/settings";
import type { ColumnMeta, DbValue } from "../../types/db";
import { displayValue } from "../../types/db";
import { gridDarkTheme, gridLightTheme, nullTextColor } from "./gridTheme";

/** Read-only grid backed by plain arrays (prior result sets, monitor tables). */
export function StaticResultGrid({
  columns: cols,
  rows,
}: {
  columns: ColumnMeta[];
  rows: DbValue[][];
}) {
  const [widths, setWidths] = useState<Record<string, number>>({});
  const theme = useSettings((s) => s.theme);
  const gridTheme = theme === "light" ? gridLightTheme : gridDarkTheme;

  const columns = useMemo<GridColumn[]>(
    () => cols.map((c) => ({ id: c.name, title: c.name, width: widths[c.name] ?? 180 })),
    [cols, widths],
  );

  const getCellContent = useCallback(
    (cell: Item): GridCell => {
      const [col, row] = cell;
      const v = rows[row]?.[col];
      if (!v) return { kind: GridCellKind.Text, data: "", displayData: "", allowOverlay: false };
      if (v.t === "Null") {
        return {
          kind: GridCellKind.Text,
          data: "",
          displayData: "NULL",
          allowOverlay: false,
          themeOverride: { textDark: nullTextColor[theme] },
        };
      }
      const text = displayValue(v);
      return {
        kind: GridCellKind.Text,
        data: text,
        displayData: text.length > 200 ? `${text.slice(0, 200)}…` : text,
        allowOverlay: true,
        readonly: true,
      };
    },
    [rows, theme],
  );

  if (cols.length === 0) {
    return <div className="p-4 text-xs text-zinc-600">No columns.</div>;
  }

  return (
    <DataEditor
      columns={columns}
      rows={rows.length}
      getCellContent={getCellContent}
      onColumnResize={(c, w) => setWidths((s) => ({ ...s, [c.id as string]: w }))}
      rowMarkers="number"
      smoothScrollX
      smoothScrollY
      theme={gridTheme}
      width="100%"
      height="100%"
      getCellsForSelection
    />
  );
}
