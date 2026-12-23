import {
  BarController,
  BarElement,
  CategoryScale,
  Chart,
  type ChartConfiguration,
  type ChartDataset,
  Legend,
  LinearScale,
  LineController,
  LineElement,
  type Plugin,
  PointElement,
  ScatterController,
  TimeScale,
  Title,
  Tooltip,
} from "chart.js";
import "./date-adapter";
import { collectNotes, formatTitleWithUnit, mixedUnitsNote } from "./a11y";
import {
  ACCENTS,
  DEFAULT_THEME_ID,
  getTheme,
  isDarkTheme,
  listThemes,
  registerTheme,
  resolveThemeWithAccent,
  THEMES,
} from "./themes";
import type { BarSortMode, ChartTheme, Detection, ParsedCsv } from "./types";

export {
  ACCENTS,
  collectNotes,
  DEFAULT_THEME_ID,
  formatTitleWithUnit,
  getTheme,
  isDarkTheme,
  listThemes,
  mixedUnitsNote,
  registerTheme,
  resolveThemeWithAccent,
  THEMES,
};

// Register only what the three chart types need. `...registerables` would also pull in
// pie/doughnut/radar/polarArea/bubble, the radial + logarithmic scales, Filler and
// Decimation — none of which chartsnap can render (SPEC rules out a chart gallery).
Chart.register(
  BarController,
  LineController,
  ScatterController,
  BarElement,
  LineElement,
  PointElement,
  CategoryScale,
  LinearScale,
  TimeScale,
  Legend,
  Title,
  Tooltip
);

// canvas2svg's font parser rejects quoted/numeric family names, so use an
// ASCII-only, quote-free stack including CJK system fonts for Figma/Illustrator.
Chart.defaults.font.family =
  "system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial, PingFang TC, Microsoft JhengHei, Noto Sans CJK TC, sans-serif";

/** Default editorial palette for backwards-compatibility. */
export const PALETTE = THEMES[DEFAULT_THEME_ID].palette;

/** Default warm near-white background shared by raster and vector exports. */
export const EXPORT_BG = THEMES[DEFAULT_THEME_ID].bg;

export const THEME = {
  ink: THEMES[DEFAULT_THEME_ID].ink,
  muted: THEMES[DEFAULT_THEME_ID].muted,
  grid: THEMES[DEFAULT_THEME_ID].grid,
  bg: EXPORT_BG,
};

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

const DAY_MS = 86_400_000;

/**
 * Pick the tick unit from how far apart the data actually is.
 *
 * Chart.js picks it from the axis *span* instead, and for a monthly series it lands on "day":
 * twelve points on the 1st of each month get labelled "Jan 1, Feb 12, Mar 26, May 7…" — only
 * the first of which is a date in the file. v1.3 fixed exactly this for bare years and left
 * every other spacing alone.
 *
 * Deliberately narrow: only months and coarser. Days and weeks sit on the same fixed grid that
 * day-ticks step along, so they already land on real points — docs/hero.png is weekly and is
 * correct today. Forcing "week" would snap ticks to week starts and could label a day the data
 * has nothing on, which is a regression wearing a fix's clothes.
 */
function tickUnit(times: number[]): "day" | "month" | "quarter" | "year" | undefined {
  const sorted = [...new Set(times.filter((t) => !Number.isNaN(t)))].sort((a, b) => a - b);
  if (sorted.length < 2) return undefined;
  const gaps: number[] = [];
  for (let i = 1; i < sorted.length; i++) gaps.push(sorted[i] - sorted[i - 1]);
  gaps.sort((a, b) => a - b);
  // Median, so one missing month or one duplicated timestamp can't decide the axis.
  const median = gaps[gaps.length >> 1];
  if (median >= 300 * DAY_MS) return "year";
  if (median >= 80 * DAY_MS) return "quarter";
  if (median >= 26 * DAY_MS) return "month"; // 26: a 28-day February still counts as monthly
  // A day apart or more is a date, so label it as one. Chart.js decides this from how many
  // labels fit, which depends on font size and canvas width — so the *same* daily CSV came out
  // "Jan 1, Jan 4" at preview size and "12AM, 10AM, 8PM" at A4, on data that has no clock in
  // it at all. Sub-daily data falls through to Chart.js, which is right: there the clock is
  // the point.
  if (median >= 20 * 3_600_000) return "day"; // 20h, not 24: a DST day is 23 hours long
  return undefined;
}

export interface BuildOpts {
  title?: string;
  /** Target pixel size; used to scale fonts so large exports stay legible. */
  width?: number;
  height?: number;
  /**
   * The export preset's width, when `width` is a downscaled preview of it. Type is sized from
   * the preset and then scaled by the preview's own factor, so the preview's font-to-image
   * ratio matches the file that gets downloaded. Without it the preview overstated A4's type
   * by 45% — the clamp bit on the export path and not on the preview path.
   */
  basis?: number;
  animate?: boolean;
  /** Visual style theme. Defaults to 'editorial'. */
  theme?: ChartTheme;
  /** Optional nominal bar ordering ('none' = CSV order, 'desc' = high to low by series 0). */
  sortBars?: BarSortMode;
  /** Optional single-series bar emphasis: highlights maximum bar(s) in accent, mutes others. */
  highlightPeak?: boolean;
}

function num(n: number): number | null {
  return Number.isNaN(n) ? null : n;
}

const WIDE_CHAR_RE =
  /[\u1100-\u115F\u2E80-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE6F\uFF01-\uFF60\uFFE0-\uFFE6]/;

/** Visual column width of a label (East Asian wide/fullwidth chars count as 2). */
function visualWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    w += WIDE_CHAR_RE.test(ch) ? 2 : 1;
  }
  return w;
}

/**
 * Wrap a long title or category label into lines within `maxVisualCols` (East Asian wide
 * characters count as 2), optionally capping to `maxLines` with an ellipsis so extreme
 * paragraph-length inputs cannot crush the chart plot area. Returns the original string
 * unchanged when it already fits, preserving byte-identical output for short/normal labels.
 */
export function wrapLabel(
  text: string,
  maxVisualCols: number,
  maxLines?: number
): string | string[] {
  const trimmed = text.trim();
  if (!trimmed || visualWidth(trimmed) <= maxVisualCols) return text;
  const limit = Math.max(8, maxVisualCols);
  const lines: string[] = [];
  let current = "";
  let curW = 0;

  const pushToken = (tok: string) => {
    const tw = visualWidth(tok);
    if (curW === 0) {
      if (tw <= limit) {
        current = tok;
        curW = tw;
      } else {
        for (const ch of tok) {
          const cw = WIDE_CHAR_RE.test(ch) ? 2 : 1;
          if (curW > 0 && curW + cw > limit) {
            lines.push(current);
            current = ch;
            curW = cw;
          } else {
            current += ch;
            curW += cw;
          }
        }
      }
    } else if (curW + 1 + tw <= limit) {
      current += ` ${tok}`;
      curW += 1 + tw;
    } else {
      lines.push(current);
      current = "";
      curW = 0;
      pushToken(tok);
    }
  };

  for (const tok of trimmed.split(/\s+/)) {
    pushToken(tok);
  }
  if (current) lines.push(current);

  if (maxLines && lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    let last = kept[maxLines - 1].trimEnd();
    while (last.length > 1 && visualWidth(last) + 1 > limit) {
      last = last.slice(0, -1).trimEnd();
    }
    kept[maxLines - 1] = `${last}…`;
    return kept;
  }

  return lines.length > 1 ? lines : text;
}

/**
 * When a >12-row line chart hides markers (`pointRadius: 0`) with `spanGaps: false`,
 * a single non-null point flanked by `null` gaps draws zero pixels. Give isolated
 * points a visible dot while keeping connected points (and gap-free series) untouched.
 */
function linePointRadius(
  ys: readonly (number | null)[],
  showAll: boolean,
  radius: number
): number | number[] {
  if (showAll) return radius;
  let hasIsolated = false;
  const radii = ys.map((y, idx) => {
    if (y === null) return 0;
    const prevNull = idx === 0 || ys[idx - 1] === null;
    const nextNull = idx === ys.length - 1 || ys[idx + 1] === null;
    if (prevNull && nextNull) {
      hasIsolated = true;
      return radius;
    }
    return 0;
  });
  return hasIsolated ? radii : 0;
}

/**
 * The single source of truth for every render target (preview, PNG, SVG).
 * Builds a Chart.js config from the parsed CSV + detected chart type.
 */
export function buildConfig(
  parsed: ParsedCsv,
  detection: Detection,
  opts: BuildOpts
): ChartConfiguration {
  const theme = opts.theme ?? getTheme();
  const palette = theme.palette;

  // Geometry — padding, point radius, rule widths, bar caps — keeps the short-edge scale it
  // was tuned against, and looks right.
  const width =
    typeof opts.width === "number" && Number.isFinite(opts.width) && opts.width > 0
      ? opts.width
      : 1200;
  const height =
    typeof opts.height === "number" && Number.isFinite(opts.height) && opts.height > 0
      ? opts.height
      : 675;
  const scale = clamp(Math.min(width, height) / 700, 1, 4);
  const px = (n: number) => Math.round(n * scale);

  // Type gets its own, because only type has to survive being *posted*. Keying it off the
  // short edge made landscape the worst case: a 1200×675 Twitter card scored 1 — 12px ticks,
  // a 25px title, 1% and 2% of its width — and a Twitter card renders ~500px wide in a feed,
  // so those posted as ~5px. Width-based puts every social preset at ~2% ticks and ~4% title;
  // the ceiling belongs to A4, where the constraint is a 300-DPI sheet rather than a phone.
  //
  // Sized from `basis` — the preset — and then scaled by the preview's own factor, so both
  // paths agree. Computing it from the *render* width instead let the ceiling bite on the
  // export and not on the preview, and the preview overstated A4's type by 45%: a preview
  // that lies is worse than no preview, and this file's own history says so.
  //
  // Type and geometry were one scale until 2026-07-16, and sharing it is a trap: raising it
  // for legibility inflated the dots and rules too and turned a restrained chart chunky. The
  // numbers said 2% and looked fine; the rendered PNG did not.
  const basis =
    typeof opts.basis === "number" && Number.isFinite(opts.basis) && opts.basis > 0
      ? opts.basis
      : width;
  const fontScale = clamp(basis / 600, 1, 4) * (width / basis);
  const fpx = (n: number) => Math.round(n * fontScale);
  const font = {
    title: fpx(25),
    axis: fpx(12),
    ticks: fpx(12),
    legend: fpx(12.5),
  };
  const multiSeries = detection.yColumns.length > 1 && detection.type !== "scatter";
  const maxTitleCols = Math.max(20, Math.floor((width - px(48)) / (font.title * 0.52)));
  const rawTitle = opts.title ?? "";
  const titleText = rawTitle.trim() ? wrapLabel(rawTitle, maxTitleCols, 3) : "";

  const plugins = {
    title: {
      display: Boolean(rawTitle.trim()),
      text: titleText,
      align: "start" as const,
      color: theme.ink,
      font: { size: font.title, weight: 700 as const },
      padding: { top: px(4), bottom: multiSeries ? px(8) : px(16) },
    },
    legend: {
      display: multiSeries,
      position: "top" as const,
      align: "start" as const,
      labels: {
        usePointStyle: true,
        pointStyle: "circle" as const,
        color: theme.muted,
        boxWidth: px(7),
        boxHeight: px(7),
        padding: px(20),
        font: { size: font.legend },
      },
    },
    tooltip: {
      enabled: opts.animate !== false,
      backgroundColor: theme.ink,
      padding: Math.round(9 * fontScale),
      cornerRadius: Math.round(5 * fontScale),
      boxPadding: Math.round(4 * fontScale),
      titleFont: { size: fpx(11), weight: 600 as const },
      bodyFont: { size: fpx(11) },
      usePointStyle: true,
    },
  };

  // Generous breathing room around the plot; the warm bg shows through.
  const layout = { padding: { top: px(18), right: px(24), bottom: px(12), left: px(10) } };

  const ticks = (extra: object = {}) => ({
    color: theme.muted,
    font: { size: font.ticks },
    padding: px(6),
    ...extra,
  });
  const axisTitle = (text: string, display = true) => ({
    display,
    text,
    color: theme.muted,
    font: { size: font.axis, weight: 500 as const },
    padding: { top: px(4), bottom: px(2) },
  });
  const yGrid = { color: theme.grid, drawTicks: false, lineWidth: 1 };
  const noBorder = { display: false };

  const sharedUnit =
    multiSeries &&
    detection.yColumns[0]?.unit &&
    detection.yColumns.every((yc) => yc.unit === detection.yColumns[0]?.unit)
      ? detection.yColumns[0].unit
      : undefined;
  const valueAxisTitle = !multiSeries
    ? axisTitle(
        formatTitleWithUnit(detection.yColumns[0]?.name ?? "", detection.yColumns[0]?.unit),
        true
      )
    : axisTitle(sharedUnit ?? "", Boolean(sharedUnit));

  /** Paints an opaque theme background so exported PNG isn't transparent. */
  const background: Plugin = {
    id: "solidBackground",
    beforeDraw(chart) {
      const { ctx, width, height } = chart;
      ctx.save();
      ctx.globalCompositeOperation = "destination-over";
      ctx.fillStyle = theme.bg;
      ctx.fillRect(0, 0, width, height);
      ctx.restore();
    },
  };

  // ---- scatter -----------------------------------------------------------
  if (detection.type === "scatter") {
    const [xc, yc] = detection.yColumns;
    const points: { x: number; y: number }[] = [];
    for (let i = 0; i < parsed.rowCount; i++) {
      const x = xc.nums[i];
      const y = yc.nums[i];
      if (!Number.isNaN(x) && !Number.isNaN(y)) points.push({ x, y });
    }
    return {
      type: "scatter",
      data: {
        datasets: [
          {
            label: `${formatTitleWithUnit(yc.name, yc.unit)} vs ${formatTitleWithUnit(xc.name, xc.unit)}`,
            data: points,
            backgroundColor: palette[0],
            pointRadius: Math.max(5, px(5.5)),
            pointHoverRadius: Math.max(7, px(7.5)),
            pointHitRadius: px(16),
            borderColor: theme.bg,
            borderWidth: px(1),
          },
        ],
      },
      options: {
        locale: "en-US",
        responsive: true,
        maintainAspectRatio: false,
        animation: opts.animate === false ? false : undefined,
        layout,
        plugins,
        scales: {
          x: {
            type: "linear",
            title: axisTitle(formatTitleWithUnit(xc.name, xc.unit)),
            grid: { ...yGrid },
            border: noBorder,
            ticks: ticks(),
          },
          y: {
            title: axisTitle(formatTitleWithUnit(yc.name, yc.unit)),
            grid: yGrid,
            border: noBorder,
            ticks: ticks({ maxTicksLimit: 6 }),
          },
        },
      },
      plugins: [background],
    };
  }

  // ---- line (time axis) --------------------------------------------------
  if (detection.type === "line" && detection.timeAxis) {
    const x = detection.xColumn;
    const validIndices: number[] = [];
    for (let r = 0; r < parsed.rowCount; r++) {
      if (!Number.isNaN(x.times[r])) validIndices.push(r);
    }
    validIndices.sort((a, b) => x.times[a] - x.times[b]);
    const showPoints = validIndices.length <= 12;
    const datasets: ChartDataset<"line">[] = detection.yColumns.map((yc, i) => {
      const data = validIndices.map((r) => ({ x: x.times[r], y: num(yc.nums[r]) }));
      const color = palette[i % palette.length];
      return {
        label: formatTitleWithUnit(yc.name, yc.unit),
        data: data as never,
        borderColor: color,
        backgroundColor: color,
        pointBackgroundColor: color,
        borderWidth: Math.max(2, px(2.25)),
        pointRadius: linePointRadius(
          data.map((d) => d.y),
          showPoints,
          px(3)
        ),
        pointHoverRadius: px(5),
        pointHitRadius: px(16),
        // Straight segments, not a spline: smoothing invents values between
        // real data points (indefensible on e.g. sparse monthly finance data).
        tension: 0,
        borderCapStyle: "round",
        borderJoinStyle: "round",
        spanGaps: false,
      };
    });
    return {
      type: "line",
      data: { datasets },
      options: {
        locale: "en-US",
        responsive: true,
        maintainAspectRatio: false,
        animation: opts.animate === false ? false : undefined,
        layout,
        plugins,
        scales: {
          x: {
            type: "time",
            // Left to itself Chart.js labels a monthly series by day — "Feb 12", "Mar 26" —
            // on dates the file has no data for. yearAxis stays explicit: a column of bare
            // years knows what it is regardless of how the rows happen to be spaced.
            ...(() => {
              const unit = detection.yearAxis
                ? ("year" as const)
                : detection.quarterAxis
                  ? ("quarter" as const)
                  : tickUnit(x.times);
              if (!unit) {
                let firstDay: string | undefined;
                let multiDay = false;
                for (const t of x.times) {
                  if (Number.isNaN(t)) continue;
                  const d = new Date(t);
                  const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
                  if (firstDay === undefined) firstDay = key;
                  else if (key !== firstDay) {
                    multiDay = true;
                    break;
                  }
                }
                if (multiDay) {
                  return {
                    time: {
                      displayFormats: {
                        hour: "MMM d, ha",
                        minute: "MMM d, h:mm a",
                        second: "MMM d, h:mm:ss a",
                      },
                    },
                  };
                }
                return {};
              }
              if (unit === "day") {
                let firstYear: number | undefined;
                let multiYear = false;
                for (const t of x.times) {
                  if (Number.isNaN(t)) continue;
                  const y = new Date(t).getFullYear();
                  if (firstYear === undefined) firstYear = y;
                  else if (y !== firstYear) {
                    multiYear = true;
                    break;
                  }
                }
                if (multiYear) {
                  return { time: { unit, displayFormats: { day: "MMM d, yyyy" } } };
                }
              }
              return { time: { unit } };
            })(),
            grid: { display: false },
            border: noBorder,
            // `source: "data"` is what makes a tick a date the file actually has. Forcing the
            // unit alone only fixes the label: Chart.js still steps ticks from the period
            // *start*, so monthly data dated the 15th, or a month-end close, got ticks on the
            // 1st and every point read a period late — an axis that looks authoritative and is
            // wrong, which is worse than the ugly-but-honest one it replaced.
            ticks: ticks({ maxRotation: 0, autoSkip: true, maxTicksLimit: 8, source: "data" }),
          },
          y: {
            title: valueAxisTitle,
            grid: yGrid,
            border: noBorder,
            ticks: ticks({ maxTicksLimit: 6 }),
          },
        },
      },
      plugins: [background],
    };
  }

  // ---- line (continuous numeric x axis) ----------------------------------
  if (detection.type === "line" && detection.xColumn.type === "number") {
    const x = detection.xColumn;
    const validRows: number[] = [];
    for (let r = 0; r < parsed.rowCount; r++) {
      if (!Number.isNaN(x.nums[r])) validRows.push(r);
    }
    validRows.sort((a, b) => x.nums[a] - x.nums[b]);
    const showPoints = validRows.length <= 12;
    const datasets: ChartDataset<"line">[] = detection.yColumns.map((yc, i) => {
      const color = palette[i % palette.length];
      const data = validRows.map((r) => ({ x: x.nums[r], y: num(yc.nums[r]) }));
      return {
        label: formatTitleWithUnit(yc.name, yc.unit),
        data: data as never,
        borderColor: color,
        backgroundColor: color,
        pointBackgroundColor: color,
        borderWidth: Math.max(2, px(2.25)),
        pointRadius: linePointRadius(
          data.map((d) => d.y),
          showPoints,
          px(3)
        ),
        pointHoverRadius: px(5),
        pointHitRadius: px(16),
        tension: 0,
        borderCapStyle: "round",
        borderJoinStyle: "round",
        spanGaps: false,
      };
    });
    return {
      type: "line",
      data: { datasets },
      options: {
        locale: "en-US",
        responsive: true,
        maintainAspectRatio: false,
        animation: opts.animate === false ? false : undefined,
        layout,
        plugins,
        scales: {
          x: {
            type: "linear",
            title: axisTitle(formatTitleWithUnit(x.name, x.unit)),
            grid: { ...yGrid },
            border: noBorder,
            ticks: ticks(),
          },
          y: {
            title: valueAxisTitle,
            grid: yGrid,
            border: noBorder,
            ticks: ticks({ maxTicksLimit: 6 }),
          },
        },
      },
      plugins: [background],
    };
  }

  // Chronological row order when x is a parsed date column rendered on a categorical axis
  // (e.g. forcing bar on a reverse-chronological date CSV).
  const xCol = detection.xColumn;
  const rowIndices: number[] = [];
  if (xCol.type === "date") {
    for (let r = 0; r < parsed.rowCount; r++) {
      if (!Number.isNaN(xCol.times[r])) rowIndices.push(r);
    }
    rowIndices.sort((a, b) => xCol.times[a] - xCol.times[b]);
  } else {
    for (let r = 0; r < parsed.rowCount; r++) rowIndices.push(r);
    if (
      detection.type === "bar" &&
      xCol.name !== "Row" &&
      opts.sortBars === "desc" &&
      detection.yColumns.length > 0
    ) {
      const primaryNums = detection.yColumns[0].nums;
      rowIndices.sort((a, b) => {
        const va = primaryNums[a];
        const vb = primaryNums[b];
        const aNaN = Number.isNaN(va);
        const bNaN = Number.isNaN(vb);
        if (aNaN && bNaN) return a - b;
        if (aNaN) return 1;
        if (bNaN) return -1;
        return vb - va || a - b;
      });
    }
  }
  const labels = rowIndices.map((r) => xCol.raw[r]);
  const maxLabelLen = labels.reduce((m, l) => Math.max(m, visualWidth(l)), 0);

  // ---- categorical line (line forced onto a category/index x, or no parseable dates) --
  if (detection.type === "line") {
    const lineDatasets: ChartDataset<"line">[] = detection.yColumns.map((yc, i) => {
      const color = palette[i % palette.length];
      const ys = rowIndices.map((r) => num(yc.nums[r]));
      return {
        label: formatTitleWithUnit(yc.name, yc.unit),
        data: ys as never,
        borderColor: color,
        backgroundColor: color,
        pointBackgroundColor: color,
        borderWidth: Math.max(2, px(2.25)),
        pointRadius: linePointRadius(ys, labels.length <= 12, px(3)),
        pointHoverRadius: px(5),
        pointHitRadius: px(16),
        tension: 0,
        borderCapStyle: "round",
        borderJoinStyle: "round",
        spanGaps: false,
      };
    });
    return {
      type: "line",
      data: { labels, datasets: lineDatasets },
      options: {
        locale: "en-US",
        responsive: true,
        maintainAspectRatio: false,
        animation: opts.animate === false ? false : undefined,
        layout,
        plugins,
        scales: {
          x: {
            grid: { display: false },
            border: noBorder,
            ticks: ticks({
              autoSkip: true,
              maxRotation: labels.length > 12 || maxLabelLen > 16 ? 55 : 0,
            }),
          },
          y: {
            title: valueAxisTitle,
            grid: yGrid,
            border: noBorder,
            ticks: ticks({ maxTicksLimit: 6 }),
          },
        },
      },
      plugins: [background],
    };
  }

  // ---- bar / categorical -------------------------------------------------
  const horizontal =
    xCol.type !== "date" &&
    xCol.name !== "Row" &&
    (maxLabelLen > 16 || (labels.length > 10 && maxLabelLen > 4));

  const singleSeriesPeak =
    Boolean(opts.highlightPeak) &&
    detection.yColumns.length === 1 &&
    xCol.type !== "date" &&
    xCol.name !== "Row";
  // WCAG 1.4.11 compliant muted neutrals (>= 3.2:1 on their respective canvas backgrounds).
  const mutedBarColor = isDarkTheme(theme) ? "#6b665e" : "#8c867a";

  const datasets: ChartDataset<"bar">[] = detection.yColumns.map((yc, i) => {
    const color = palette[i % palette.length];
    const dataVals = rowIndices.map((r) => num(yc.nums[r]));
    let barColors: string | string[] = color;
    if (singleSeriesPeak) {
      let maxVal = -Infinity;
      for (const v of dataVals) {
        if (v !== null && v > maxVal) maxVal = v;
      }
      if (Number.isFinite(maxVal)) {
        barColors = dataVals.map((v) => (v === maxVal ? color : mutedBarColor));
      }
    }
    return {
      label: formatTitleWithUnit(yc.name, yc.unit),
      data: dataVals as never,
      backgroundColor: barColors,
      borderColor: barColors,
      borderWidth: 0,
      borderRadius: px(2),
      borderSkipped: false,
      maxBarThickness: px(96),
      categoryPercentage: 0.72,
      barPercentage: 0.86,
    };
  });

  if (horizontal) {
    return {
      type: "bar",
      data: { labels, datasets },
      options: {
        indexAxis: "y" as const,
        locale: "en-US",
        responsive: true,
        maintainAspectRatio: false,
        animation: opts.animate === false ? false : undefined,
        layout,
        plugins,
        scales: {
          x: {
            beginAtZero: true,
            title: valueAxisTitle,
            grid: yGrid,
            border: noBorder,
            ticks: ticks({ maxTicksLimit: 6 }),
          },
          y: {
            grid: { display: false },
            border: noBorder,
            ticks: ticks({
              autoSkip: labels.length > 18,
              maxRotation: 0,
              callback(this: { getLabelForValue(v: number): string }, value: number | string) {
                const raw =
                  typeof value === "number" ? this.getLabelForValue(value) : String(value);
                return visualWidth(raw) > 42 ? wrapLabel(raw, 36, 3) : raw;
              },
            }),
          },
        },
      },
      plugins: [background],
    };
  }

  return {
    type: "bar",
    data: { labels, datasets },
    options: {
      locale: "en-US",
      responsive: true,
      maintainAspectRatio: false,
      animation: opts.animate === false ? false : undefined,
      layout,
      plugins,
      scales: {
        x: {
          grid: { display: false },
          border: noBorder,
          ticks: ticks({
            autoSkip: xCol.type === "date" || labels.length > 10 || maxLabelLen > 16,
            maxRotation: labels.length > 12 || maxLabelLen > 16 ? 55 : 0,
          }),
        },
        y: {
          beginAtZero: true,
          title: valueAxisTitle,
          grid: yGrid,
          border: noBorder,
          ticks: ticks({ maxTicksLimit: 6 }),
        },
      },
    },
    plugins: [background],
  };
}
