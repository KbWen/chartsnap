export type ColumnType = "date" | "number" | "category" | "empty";

export interface Column {
  name: string;
  type: ColumnType;
  /** Raw cell strings, one per row (empty string for missing). */
  raw: string[];
  /** Parsed numeric values (NaN where missing/non-numeric). Only meaningful for type "number". */
  nums: number[];
  /** Parsed timestamps in ms (NaN where unparseable). Only meaningful for type "date". */
  times: number[];
  /** True when this date column came from bare 4-digit years, so the axis can label by year. */
  bareYears?: boolean;
  /** True when this date column came from quarter labels (e.g. 2025-Q1), so the axis labels by quarter. */
  quarterAxis?: boolean;
  /** Currency, percentage or unit symbol extracted from numeric values (e.g. "$", "%", "€"). */
  unit?: string;
}

export interface ParsedCsv {
  columns: Column[];
  /** Number of rows actually kept (after any sampling). */
  rowCount: number;
  /** Original row count before sampling, if sampled; else undefined. */
  originalRowCount?: number;
  /** Human-facing warnings surfaced in the UI (non-fatal). */
  notes: string[];
  /** Document title extracted from a single-cell row 0 above the header, if detected. */
  extractedTitle?: string;
}

export type ChartType = "line" | "bar" | "scatter";

export type BarSortMode = "none" | "desc";

export interface Detection {
  type: ChartType;
  /** Column used for the x axis / category labels. */
  xColumn: Column;
  /** Numeric columns plotted as series (y). For scatter, exactly [x, y]. */
  yColumns: Column[];
  /** True when the x axis is a real time scale (line only). */
  timeAxis: boolean;
  /** Numeric columns present but not plotted — named to the user so nothing vanishes quietly. */
  droppedSeries: string[];
  /** True when the time axis spans bare years, so it should tick once per year. */
  yearAxis: boolean;
  /** True when the time axis spans explicit quarters (e.g. 2025-Q1), so it ticks by quarter. */
  quarterAxis?: boolean;
  /** Short plain-language reason, shown to the user. */
  reason: string;
}

export interface ExportPreset {
  id: string;
  label: string;
  width: number;
  height: number;
}

export type ThemeId = "editorial" | "corporate" | "nordic" | "obsidian" | (string & {});

export type AccentId = "default" | "pine" | "navy" | "amber" | "crimson" | "plum";

export interface ChartTheme {
  id: string;
  name: string;
  description?: string;
  bg: string;
  ink: string;
  muted: string;
  grid: string;
  palette: string[];
}

