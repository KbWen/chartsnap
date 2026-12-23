import "./style.css";
import { Chart } from "chart.js";
import { buildConfig } from "./chart";
import {
  DEFAULT_THEME_ID,
  getTheme,
  isDarkTheme,
  listThemes,
  resolveThemeWithAccent,
} from "./themes";
import {
  bindDropzoneEvents,
  collectNotes,
  isTabularPaste,
  populateSrTable,
  resolveTitle,
  slugifyTitle,
  withBusy,
} from "./a11y";
import {
  CsvError,
  decodeFileBytes,
  decodeUtf8,
  detectBinaryFile,
  parseCsv,
  parseRows,
  scrub,
} from "./csv";
import { DetectError, detectChart, feasibleTypes } from "./detect";
import {
  copyPngToClipboard,
  downloadBlob,
  exportGif,
  exportPng,
  exportSvg,
  PRESETS,
  renderSvgString,
  shareFile,
} from "./export";
import { extractHtmlTable } from "./ingest";
import { isZipBuffer, parseXlsxBuffer, XlsxError } from "./xlsx";
import type {
  AccentId,
  BarSortMode,
  ChartTheme,
  ChartType,
  Detection,
  ExportPreset,
  ParsedCsv,
} from "./types";
// Bundled sample CSVs, inlined at build time (?raw) so "try a sample" needs no network.
import sampleLine from "../samples/monthly-sales.csv?raw";
import sampleBar from "../samples/fruit-votes.csv?raw";
import sampleScatter from "../samples/height-weight.csv?raw";

// ---- element handles ----------------------------------------------------
const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

const dropEl = $<HTMLElement>("drop");
const fileInput = $<HTMLInputElement>("file");
const pasteArea = $<HTMLTextAreaElement>("paste-area");
const pasteRender = $<HTMLButtonElement>("paste-render");
const statusEl = $<HTMLParagraphElement>("status");
const resultEl = $<HTMLElement>("result");
const chartTitleEl = $<HTMLHeadingElement>("chart-title");
const srSummaryEl = $<HTMLParagraphElement>("sr-summary");
const srTableEl = $<HTMLTableElement>("sr-table");
const infoEl = $<HTMLParagraphElement>("info");
const notesEl = $<HTMLParagraphElement>("notes");
const previewCanvas = $<HTMLCanvasElement>("preview");
const presetSelect = $<HTMLSelectElement>("preset");
const dlPng = $<HTMLButtonElement>("dl-png");
const copyPngBtn = $<HTMLButtonElement>("copy-png");
const dlGif = document.getElementById("dl-gif") as HTMLButtonElement | null;
const dlSvg = $<HTMLButtonElement>("dl-svg");
const typeButtons = [...document.querySelectorAll<HTMLButtonElement>(".type-btn")];
const themeToggleEl = $<HTMLElement>("theme-toggle");
const accentToggleEl = document.getElementById("accent-toggle");
const accentButtons = [...document.querySelectorAll<HTMLButtonElement>(".accent-btn")];
const sortToggleEl = document.getElementById("sort-toggle");
const sortButtons = [...document.querySelectorAll<HTMLButtonElement>(".sort-btn[data-sort]")];
const peakToggleBtn = document.getElementById("peak-toggle") as HTMLButtonElement | null;
const titleInput = document.getElementById("title-input") as HTMLInputElement | null;
const sampleButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-sample]")];

// ---- app state ----------------------------------------------------------
interface State {
  parsed: ParsedCsv;
  detection: Detection;
  title: string;
  sourceTitle?: string;
  customTitle: boolean;
  sortBars: BarSortMode;
  highlightPeak: boolean;
}
let state: State | null = null;
let previewChart: Chart | null = null;
let currentThemeId: string = DEFAULT_THEME_ID;
let currentAccentId: AccentId = "default";
const currentTheme = (): ChartTheme =>
  resolveThemeWithAccent(getTheme(currentThemeId), currentAccentId);

// ---- preset select ------------------------------------------------------
for (const p of PRESETS) {
  const opt = document.createElement("option");
  opt.value = p.id;
  opt.textContent = p.label;
  presetSelect.appendChild(opt);
}
const currentPreset = (): ExportPreset =>
  PRESETS.find((p) => p.id === presetSelect.value) ?? PRESETS[0];

// ---- status helpers -----------------------------------------------------
function showStatus(message: string, kind: "error" | "info"): void {
  statusEl.textContent = message; // textContent = XSS-safe for user-derived text
  statusEl.className = `status ${kind}`;
}
function clearStatus(): void {
  statusEl.textContent = "";
  statusEl.className = "status";
}
function announceSrStatus(message: string): void {
  statusEl.textContent = message;
  statusEl.className = "status sr-only";
}

/** Sync active state and aria-pressed on sample buttons. */
function syncSampleChips(activeSampleKey?: string): void {
  for (const btn of sampleButtons) {
    const active = btn.dataset.sample === activeSampleKey;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  }
}

/**
 * Downscale a preset to a snappy preview size, keeping its aspect ratio. Font ratios are kept
 * by `buildConfig`'s `basis`, which sizes type from the preset and then applies this same
 * downscale — this function alone can't promise it, and the comment that used to say it could
 * was false for two presets.
 */
function previewSize(p: ExportPreset): { w: number; h: number } {
  const MAX = 1400;
  const k = Math.min(1, MAX / Math.max(p.width, p.height));
  return { w: Math.round(p.width * k), h: Math.round(p.height * k) };
}

function canSortBars(detection: Detection): boolean {
  return (
    detection.type === "bar" &&
    detection.xColumn.type === "category" &&
    detection.xColumn.name !== "Row"
  );
}

function canHighlightPeak(detection: Detection): boolean {
  return canSortBars(detection) && detection.yColumns.length === 1;
}

function syncSortToggle(detection: Detection, sortBars: BarSortMode, highlightPeak: boolean): void {
  const show = canSortBars(detection);
  if (sortToggleEl) sortToggleEl.hidden = !show;
  for (const btn of sortButtons) {
    const active = btn.dataset.sort === sortBars;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  }
  if (peakToggleBtn) {
    const showPeak = canHighlightPeak(detection);
    peakToggleBtn.hidden = !showPeak;
    peakToggleBtn.classList.toggle("active", showPeak && highlightPeak);
    peakToggleBtn.setAttribute("aria-pressed", String(showPeak && highlightPeak));
  }
}

function syncAccentButtons(): void {
  const dark = isDarkTheme(getTheme(currentThemeId));
  if (accentToggleEl) accentToggleEl.dataset.dark = String(dark);
  for (const btn of accentButtons) {
    const active = btn.dataset.accent === currentAccentId;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  }
}

function renderPreview(): void {
  if (!state) return;
  const preset = currentPreset();
  const { w, h } = previewSize(preset);
  previewChart?.destroy();
  previewChart = null;
  previewCanvas.width = w;
  previewCanvas.height = h;

  const config = buildConfig(state.parsed, state.detection, {
    title: state.title,
    width: w,
    height: h,
    basis: preset.width, // size type from the preset, so the preview matches the download
    theme: currentTheme(),
    sortBars: state.sortBars,
    highlightPeak: state.highlightPeak,
  });
  config.options = {
    ...config.options,
    responsive: false,
    maintainAspectRatio: false,
    devicePixelRatio: 1,
    // Render instantly (no entry animation) — snappier, and keeps the page idle.
    animation: false,
    ...(state.detection.type === "line" || state.detection.type === "scatter"
      ? { interaction: { mode: "nearest" as const, intersect: false } }
      : {}),
  };
  previewChart = new Chart(previewCanvas, config);
  populateSrTable(srTableEl, srSummaryEl, config, state.detection, state.parsed, state.title);
  chartTitleEl.textContent = state.title;
}

/** Reflect which types are available and which is active on the toggle. */
function syncToggle(parsed: ParsedCsv, activeType: ChartType): void {
  const feasible = feasibleTypes(parsed);
  for (const btn of typeButtons) {
    const type = btn.dataset.type as ChartType;
    btn.disabled = !feasible.includes(type);
    btn.classList.toggle("active", type === activeType);
    btn.setAttribute("aria-pressed", String(type === activeType));
  }
}

/** Parse warnings, plus any numeric column or mixed-unit warning for this chart type. */
function showNotes(parsed: ParsedCsv, detection: Detection): string[] {
  const notes = collectNotes(parsed, detection);
  notesEl.textContent = notes.join("\n");
  return notes;
}

function render(
  parsed: ParsedCsv,
  sourceTitle?: string,
  opts: { silent?: boolean; skipScroll?: boolean; sampleKey?: string; preDetected?: Detection } = {}
): void {
  // A new dataset always starts from a fresh auto-detection (the toggle re-syncs below).
  const detection = opts.preDetected ?? detectChart(parsed); // may throw DetectError
  const cleanSource = sourceTitle?.trim() || undefined;
  const title = resolveTitle(detection, parsed, cleanSource);
  state = {
    parsed,
    detection,
    title,
    sourceTitle: cleanSource,
    customTitle: false,
    sortBars: "none",
    highlightPeak: false,
  };
  if (titleInput) titleInput.value = title;

  syncSampleChips(opts.sampleKey);
  infoEl.textContent = detection.reason;
  const notes = showNotes(parsed, detection);
  resultEl.hidden = false;

  if (!opts.silent) {
    if (notes.length === 0) {
      announceSrStatus(`Rendered ${detection.type} chart: ${title}.`);
    } else {
      clearStatus();
    }
  } else {
    clearStatus();
  }

  renderPreview();
  syncToggle(parsed, detection.type);
  syncSortToggle(detection, state.sortBars, state.highlightPeak);
  if (!opts.skipScroll) {
    resultEl.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
  }
}

/** Escape hatch: re-render the current data as an explicitly chosen chart type. */
function setChartType(type: ChartType): void {
  if (!state) return;
  try {
    const detection = detectChart(state.parsed, type);
    const title = state.customTitle
      ? state.title
      : resolveTitle(detection, state.parsed, state.sourceTitle);
    const sortBars: BarSortMode = canSortBars(detection) ? state.sortBars : "none";
    const highlightPeak = canHighlightPeak(detection) ? state.highlightPeak : false;
    state = { ...state, detection, title, sortBars, highlightPeak };
    if (titleInput && !state.customTitle) titleInput.value = title;
    infoEl.textContent = detection.reason;
    // Switching to scatter drops every series past the second — re-state what's left out.
    showNotes(state.parsed, detection);
    clearStatus();
    renderPreview();
    syncToggle(state.parsed, type);
    syncSortToggle(detection, sortBars, highlightPeak);
  } catch (err) {
    showStatus((err as Error).message, "error");
  }
}

for (const btn of typeButtons) {
  btn.addEventListener("click", () => {
    if (!btn.disabled) setChartType(btn.dataset.type as ChartType);
  });
}

function syncThemeButtons(): void {
  const buttons = themeToggleEl.querySelectorAll<HTMLButtonElement>(".theme-btn");
  for (const btn of buttons) {
    const active = btn.dataset.theme === currentThemeId;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  }
}

function initThemes(): void {
  const existing = new Set(
    [...themeToggleEl.querySelectorAll<HTMLButtonElement>(".theme-btn")].map((b) => b.dataset.theme)
  );
  for (const theme of listThemes()) {
    if (!existing.has(theme.id)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `theme-btn${theme.id === currentThemeId ? " active" : ""}`;
      btn.dataset.theme = theme.id;
      btn.textContent = theme.name.toLowerCase();
      btn.setAttribute("aria-pressed", String(theme.id === currentThemeId));
      themeToggleEl.appendChild(btn);
    }
  }
}

initThemes();
syncAccentButtons();
themeToggleEl.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".theme-btn");
  if (!btn || !btn.dataset.theme) return;
  const newTheme = btn.dataset.theme;
  if (newTheme !== currentThemeId) {
    currentThemeId = newTheme;
    syncThemeButtons();
    syncAccentButtons();
    clearStatus();
    renderPreview();
  }
});

accentToggleEl?.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".accent-btn");
  const nextAccent = btn?.dataset.accent as AccentId | undefined;
  if (!nextAccent || nextAccent === currentAccentId) return;
  currentAccentId = nextAccent;
  syncAccentButtons();
  clearStatus();
  renderPreview();
});

sortToggleEl?.addEventListener("click", (e) => {
  if (!state) return;
  const target = e.target as HTMLElement;
  const peakBtn = target.closest<HTMLButtonElement>("#peak-toggle");
  if (peakBtn) {
    const next = !state.highlightPeak;
    state = { ...state, highlightPeak: next };
    syncSortToggle(state.detection, state.sortBars, next);
    clearStatus();
    renderPreview();
    return;
  }
  const btn = target.closest<HTMLButtonElement>(".sort-btn[data-sort]");
  const mode = btn?.dataset.sort as BarSortMode | undefined;
  if (!mode || mode === state.sortBars) return;
  state = { ...state, sortBars: mode };
  syncSortToggle(state.detection, mode, state.highlightPeak);
  clearStatus();
  renderPreview();
});

titleInput?.addEventListener("input", () => {
  if (!state) return;
  const next = scrub(titleInput.value);
  if (next !== titleInput.value) titleInput.value = next;
  state = { ...state, title: next, customTitle: true };
  clearStatus();
  renderPreview();
});

// ---- input handling -----------------------------------------------------
/**
 * Shown when some bytes didn't decode as UTF-8. Deliberately describes the *characters*, not
 * the file: a mostly-ASCII CSV carrying two stray CP1252 bytes trips the same detector as a
 * wholly Big5 export, and telling the first user "this file isn't UTF-8" would be a falsehood
 * about their own data. This sentence is true for both, and points the second at the fix.
 */
const UNDECODABLE_NOTE =
  "Some characters didn't decode as UTF-8 — any label showing “\uFFFD” is one of them. If the whole chart looks garbled, re-save the file as UTF-8 CSV (most spreadsheets: “Save As → CSV UTF-8”).";

let fileLoadSeq = 0;

function resetErrorState(message: string): void {
  previewChart?.destroy();
  previewChart = null;
  state = null;
  syncSampleChips(undefined);
  if (titleInput) titleInput.value = "";
  if (sortToggleEl) sortToggleEl.hidden = true;
  showStatus(message, "error");
  resultEl.hidden = true;
  notesEl.textContent = "";
  chartTitleEl.textContent = "";
  srSummaryEl.textContent = "";
  srTableEl.replaceChildren();
}

function handleText(
  text: string,
  sourceTitle?: string,
  extraNotes: string[] = [],
  opts: { silent?: boolean; skipScroll?: boolean; sampleKey?: string; keepFileSeq?: boolean } = {}
): void {
  if (!opts.keepFileSeq) {
    fileLoadSeq++;
  }
  try {
    const parsed = parseCsv(text);
    // Ahead of the parser's own notes: if the labels are mojibake, that's the first thing to say.
    parsed.notes.unshift(...extraNotes);
    render(parsed, sourceTitle, opts);
  } catch (err) {
    if (err instanceof CsvError || err instanceof DetectError) {
      resetErrorState(err.message);
    } else {
      resetErrorState(`Couldn't read that CSV: ${(err as Error).message}`);
    }
  }
}

function handleFile(file: File): void {
  const reqId = ++fileLoadSeq;
  const reader = new FileReader();
  reader.onload = () => {
    if (reqId !== fileLoadSeq) return;
    const buf = reader.result as ArrayBuffer;
    const base = scrub(file.name.replace(/\.[^.]+$/, ""));

    // Native client-side Excel (.xlsx) workbook ingestion (ZIP container).
    if (isZipBuffer(buf)) {
      void parseXlsxBuffer(buf)
        .then((xlsx) => {
          if (reqId !== fileLoadSeq) return;
          const parsed = parseRows(xlsx.rows, { notes: xlsx.notes });
          render(parsed, base);
        })
        .catch((err: unknown) => {
          if (reqId !== fileLoadSeq) return;
          if (err instanceof XlsxError || err instanceof CsvError || err instanceof DetectError) {
            resetErrorState(err.message);
          } else {
            resetErrorState(`Couldn't read that Excel file: ${(err as Error).message}`);
          }
        });
      return;
    }

    const binaryError = detectBinaryFile(buf);
    if (binaryError) {
      resetErrorState(binaryError);
      return;
    }
    const { text, looksNonUtf8 } = decodeFileBytes(buf);
    // Chart it either way, and say what happened. Refusing was the most destructive thing this
    // tool did, and it did it to files that ARE UTF-8: the detector cannot tell two stray
    // CP1252 bytes in a 5,000-row export from a Big5 header, so a smart-quote pair — and quotes
    // come in pairs — cost the user their chart and told them their file was something it
    // wasn't, with no override. As a note the asymmetry inverts: a false positive costs one
    // ignorable line, and a true positive still gets the message. Mojibake is self-announcing
    // anyway — “���,�禬” on an axis is not a chart anyone posts by mistake.
    handleText(text, base, looksNonUtf8 ? [UNDECODABLE_NOTE] : [], { keepFileSeq: true });
  };
  reader.onerror = () => {
    if (reqId !== fileLoadSeq) return;
    showStatus("Could not read that file.", "error");
  };
  reader.readAsArrayBuffer(file);
}

// dropzone: click to browse (native button fires click on Enter and Space)
dropEl.addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => {
  const f = fileInput.files?.[0];
  if (f) handleFile(f);
  fileInput.value = ""; // allow re-selecting the same file
});

// global drag & drop shield + dropzone visual cue and event deduplication
bindDropzoneEvents(dropEl, window, handleFile);

// paste: explicit textarea render
pasteRender.addEventListener("click", () => {
  const text = pasteArea.value;
  if (text.trim()) {
    handleText(text);
  } else {
    showStatus("Please paste or enter CSV text first.", "error");
  }
});

pasteArea.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    pasteRender.click();
  }
});

// paste: anywhere on the page (unless typing into an input/textarea)
document.addEventListener("paste", (e) => {
  if (
    document.activeElement === pasteArea ||
    document.activeElement instanceof HTMLInputElement ||
    document.activeElement instanceof HTMLTextAreaElement ||
    (document.activeElement instanceof HTMLElement && document.activeElement.isContentEditable)
  ) {
    return;
  }
  const text = e.clipboardData?.getData("text/plain") || e.clipboardData?.getData("text");
  if (isTabularPaste(text)) {
    try {
      const parsed = parseCsv(text!);
      const detection = detectChart(parsed);
      e.preventDefault();
      fileLoadSeq++;
      render(parsed, undefined, { preDetected: detection });
      return;
    } catch {
      // Fall through to HTML table fallback below.
    }
  }
  const html = e.clipboardData?.getData("text/html");
  if (html) {
    const htmlTable = extractHtmlTable(html);
    if (htmlTable) {
      try {
        const parsed = parseRows(htmlTable.rows, { extractedTitle: htmlTable.extractedTitle });
        const detection = detectChart(parsed);
        e.preventDefault();
        fileLoadSeq++;
        render(parsed, undefined, { preDetected: detection });
      } catch {
        return;
      }
    }
  }
});

// sample data: one click to see a real chart without hunting for a CSV
const SAMPLES: Record<string, { csv: string; title: string }> = {
  line: { csv: sampleLine, title: "Monthly sales" },
  bar: { csv: sampleBar, title: "Fruit votes" },
  scatter: { csv: sampleScatter, title: "Height vs weight" },
};
for (const btn of sampleButtons) {
  btn.addEventListener("click", () => {
    const key = btn.dataset.sample ?? "";
    const sample = SAMPLES[key];
    if (sample) {
      handleText(sample.csv, sample.title, [], { sampleKey: key });
    }
  });
}

// ---- export -------------------------------------------------------------
presetSelect.addEventListener("change", () => {
  clearStatus();
  renderPreview();
});

dlPng.addEventListener(
  "click",
  withBusy(
    dlPng,
    "Rendering…",
    async () => {
      if (!state) return;
      const preset = currentPreset();
      const blob = await exportPng(
        state.parsed,
        state.detection,
        state.title,
        preset,
        currentTheme(),
        state.sortBars,
        state.highlightPeak
      );
      const slug = slugifyTitle(state.title);
      const name = `${slug}-${preset.id}.png`;
      // On a phone the share sheet is the only route to the camera roll, and the camera roll is
      // the only route into Instagram. Only "unavailable" falls back to a download — dismissing
      // the sheet is an answer, and downloading anyway would be the file-in-Files dead end this
      // exists to remove, delivered against the user's stated wish.
      if ((await shareFile(blob, name)) === "unavailable") downloadBlob(blob, name);
    },
    (err) => showStatus(`Export failed: ${err.message}`, "error")
  )
);

copyPngBtn.addEventListener(
  "click",
  withBusy(
    copyPngBtn,
    "Copying…",
    async () => {
      if (!state) return;
      await copyPngToClipboard(
        state.parsed,
        state.detection,
        state.title,
        currentPreset(),
        currentTheme(),
        state.sortBars,
        state.highlightPeak
      );
      showStatus("Copied PNG to clipboard.", "info");
    },
    (err) => showStatus(`Copy failed: ${err.message}`, "error")
  )
);

if (dlGif) {
  dlGif.addEventListener(
    "click",
    withBusy(
      dlGif,
      "Encoding GIF…",
      async () => {
        if (!state) return;
        const preset = currentPreset();
        // Yield a frame so the busy label paints before synchronous canvas/LZW encoding.
        await new Promise((r) => setTimeout(r, 16));
        const blob = exportGif(
          state.parsed,
          state.detection,
          state.title,
          preset,
          currentTheme(),
          state.sortBars,
          state.highlightPeak
        );
        const slug = slugifyTitle(state.title);
        const name = `${slug}-${preset.id}.gif`;
        if ((await shareFile(blob, name)) === "unavailable") downloadBlob(blob, name);
      },
      (err) => showStatus(`GIF export failed: ${err.message}`, "error")
    )
  );
}

dlSvg.addEventListener(
  "click",
  withBusy(
    dlSvg,
    "Rendering…",
    () => {
      if (!state) return;
      const preset = currentPreset();
      const blob = exportSvg(
        state.parsed,
        state.detection,
        state.title,
        preset,
        currentTheme(),
        state.sortBars,
        state.highlightPeak
      );
      const slug = slugifyTitle(state.title);
      downloadBlob(blob, `${slug}-${preset.id}.svg`);
    },
    (err) => showStatus(`Export failed: ${err.message}`, "error")
  )
);

// ---- offline ------------------------------------------------------------
// Precaches the built assets so the page works with the network down. It backs a claim the
// README makes, so it registers on every production load — but a failure here must never
// cost the user their chart, hence the silent catch.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  const registerSw = () => {
    void navigator.serviceWorker.register("./sw.js").catch(() => undefined);
  };
  if (document.readyState === "complete") registerSw();
  else window.addEventListener("load", registerSw);
}

// Initial sample chart render (silent, no scroll) so the page isn't an empty dropzone
if (!state) {
  handleText(SAMPLES.line.csv, SAMPLES.line.title, [], {
    silent: true,
    skipScroll: true,
    sampleKey: "line",
  });
}

// ---- dev-only test bridge (stripped from production build) ---------------
if (import.meta.env.DEV) {
  (window as Window & { __cs?: unknown }).__cs = {
    load: (text: string, title?: string) => handleText(text, title),
    loadFile: (file: File) => handleFile(file),
    decode: (buf: ArrayBuffer) => decodeUtf8(buf),
    state: () => state,
    setTheme: (id: string) => {
      currentThemeId = id;
      syncThemeButtons();
      renderPreview();
    },
    getTheme: () => currentThemeId,
    svgFor: (id: string) => {
      if (!state) return null;
      const p = PRESETS.find((x) => x.id === id) ?? PRESETS[0];
      return renderSvgString(
        state.parsed,
        state.detection,
        state.title,
        p,
        currentTheme(),
        state.sortBars,
        state.highlightPeak
      );
    },
    pngLenFor: async (id: string) => {
      if (!state) return null;
      const p = PRESETS.find((x) => x.id === id) ?? PRESETS[0];
      const blob = await exportPng(
        state.parsed,
        state.detection,
        state.title,
        p,
        currentTheme(),
        state.sortBars,
        state.highlightPeak
      );
      return blob.size;
    },
    gifLenFor: (id: string) => {
      if (!state) return null;
      const p = PRESETS.find((x) => x.id === id) ?? PRESETS[0];
      const blob = exportGif(
        state.parsed,
        state.detection,
        state.title,
        p,
        currentTheme(),
        state.sortBars,
        state.highlightPeak
      );
      return blob.size;
    },
  };
}
