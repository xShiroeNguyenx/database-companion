import type { Theme } from "@glideapps/glide-data-grid";
import { useSettings } from "../../stores/settings";

/**
 * glide-data-grid renders to canvas and can't read Tailwind CSS variables, so
 * its themes are defined explicitly and picked from the app theme setting.
 */
export const gridDarkTheme: Partial<Theme> = {
  accentColor: "#0284c7",
  accentLight: "rgba(2, 132, 199, 0.25)",
  textDark: "#e4e4e7",
  textMedium: "#a1a1aa",
  textLight: "#71717a",
  textHeader: "#d4d4d8",
  bgCell: "#18181b",
  bgCellMedium: "#1f1f23",
  bgHeader: "#09090b",
  bgHeaderHasFocus: "#27272a",
  bgHeaderHovered: "#27272a",
  borderColor: "#27272a",
  headerFontStyle: "600 12px",
  baseFontStyle: "12px",
  fontFamily: "Consolas, monospace",
};

export const gridLightTheme: Partial<Theme> = {
  accentColor: "#0284c7",
  accentLight: "rgba(2, 132, 199, 0.15)",
  textDark: "#27272a",
  textMedium: "#52525b",
  textLight: "#a1a1aa",
  textHeader: "#3f3f46",
  bgCell: "#ffffff",
  bgCellMedium: "#fafafa",
  bgHeader: "#f4f4f5",
  bgHeaderHasFocus: "#e4e4e7",
  bgHeaderHovered: "#e4e4e7",
  borderColor: "#e4e4e7",
  headerFontStyle: "600 12px",
  baseFontStyle: "12px",
  fontFamily: "Consolas, monospace",
};

/** Muted colour for NULL cell text, per theme. */
export const nullTextColor = { dark: "#52525b", light: "#a1a1aa" } as const;

/** Per-cell tint for matched / deleted / edited cells, per theme. */
export const cellTints = {
  dark: {
    match: { bgCell: "#3f3b16", textDark: "#fde68a" },
    deleted: { bgCell: "#3f1d1d", textDark: "#fca5a5" },
    edited: { bgCell: "#16321d", textDark: "#bbf7d0" },
    nullText: { textDark: nullTextColor.dark },
  },
  light: {
    match: { bgCell: "#fef9c3", textDark: "#854d0e" },
    deleted: { bgCell: "#fee2e2", textDark: "#991b1b" },
    edited: { bgCell: "#dcfce7", textDark: "#166534" },
    nullText: { textDark: nullTextColor.light },
  },
} as const;

/** The grid theme matching the current app theme. */
export function useGridTheme(): Partial<Theme> {
  const theme = useSettings((s) => s.theme);
  return theme === "light" ? gridLightTheme : gridDarkTheme;
}
