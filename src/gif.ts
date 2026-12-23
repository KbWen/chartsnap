import { Chart, type ChartConfiguration } from "chart.js";
import { buildConfig } from "./chart";
import { getTheme } from "./themes";
import type { BarSortMode, ChartTheme, Detection, ExportPreset, ParsedCsv } from "./types";

/**
 * Pure TypeScript, zero-dependency animated GIF89a exporter.
 *
 * - Palette-seeded 5-bit color quantizer pins exact theme colors (bg, ink, muted, grid,
 *   and all 6 series colors) into the Global Color Table so backgrounds and strokes never
 *   shift, while reserving remaining slots for smooth anti-aliased edge shades.
 * - Flat-array LZW encoder (zero per-pixel string allocations) with dirty-rectangle
 *   delta cropping between frames so steady titles/axes/gridlines cost near-zero bytes.
 * - Editorial ease-out animations with locked scales (scales never wobble mid-animation):
 *   Line = horizontal sweep reveal; Bar = staggered rise from zero; Scatter = progressive reveal.
 */

const MAX_GIF_DIM = 960;
const ANIM_FRAMES = 52;
const START_DELAY_CS = 14; // 140ms calm beat on empty axes before motion starts
const FRAME_DELAY_CS = 2; // 20ms = 50 fps (silky smooth across all modern browsers & viewers)
const HOLD_DELAY_CS = 200; // 2.0s hold on the final settled chart

function hexToRgb(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mixHex(fg: string, bg: string, alpha: number): string | null {
  const a = hexToRgb(fg);
  const b = hexToRgb(bg);
  if (!a || !b) return null;
  const ch = (x: number, y: number) =>
    Math.max(0, Math.min(255, Math.round(x * alpha + y * (1 - alpha))))
      .toString(16)
      .padStart(2, "0");
  return `#${ch(a[0], b[0])}${ch(a[1], b[1])}${ch(a[2], b[2])}`;
}

/** Build a 256-color Global Color Table seeded with exact theme colors + weighted 5-bit centroids. */
function buildColorTable(
  rgba: Uint8ClampedArray,
  pinnedHexes: string[]
): { palette: Uint8Array; lookup: Int16Array } {
  const palette = new Uint8Array(256 * 3);
  const pinned: [number, number, number][] = [];
  const seenKey = new Set<number>();

  for (const hex of pinnedHexes) {
    const rgb = hexToRgb(hex);
    if (!rgb) continue;
    const key = (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    pinned.push(rgb);
    if (pinned.length >= 32) break;
  }

  let count = 0;
  for (const [r, g, b] of pinned) {
    palette[count * 3] = r;
    palette[count * 3 + 1] = g;
    palette[count * 3 + 2] = b;
    count++;
  }

  // 5-bit RGB histogram (32 x 32 x 32 = 32768 buckets) with exact RGB sums for sharp anti-aliasing.
  const BUCKETS = 32768;
  const counts = new Uint32Array(BUCKETS);
  const sumR = new Uint32Array(BUCKETS);
  const sumG = new Uint32Array(BUCKETS);
  const sumB = new Uint32Array(BUCKETS);

  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const idx = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    counts[idx]++;
    sumR[idx] += r;
    sumG[idx] += g;
    sumB[idx] += b;
  }

  // Collect populated buckets and sort deterministically by descending frequency (ties by index).
  const active: number[] = [];
  for (let i = 0; i < BUCKETS; i++) {
    if (counts[i] > 0) active.push(i);
  }
  active.sort((a, b) => counts[b] - counts[a] || a - b);

  for (const bIdx of active) {
    if (count >= 256) break;
    const c = counts[bIdx];
    const r = Math.round(sumR[bIdx] / c);
    const g = Math.round(sumG[bIdx] / c);
    const b = Math.round(sumB[bIdx] / c);
    const key = (r << 16) | (g << 8) | b;
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    palette[count * 3] = r;
    palette[count * 3 + 1] = g;
    palette[count * 3 + 2] = b;
    count++;
  }

  const lookup = new Int16Array(BUCKETS).fill(-1);
  // Pre-seed exact 5-bit buckets for pinned colors so exact theme colors map instantaneously.
  for (let i = 0; i < count; i++) {
    const r = palette[i * 3];
    const g = palette[i * 3 + 1];
    const b = palette[i * 3 + 2];
    const bIdx = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    if (lookup[bIdx] === -1) lookup[bIdx] = i;
  }

  return { palette, lookup };
}

function nearestColor(
  r: number,
  g: number,
  b: number,
  palette: Uint8Array,
  paletteCount: number
): number {
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < paletteCount; i++) {
    const dr = r - palette[i * 3];
    const dg = g - palette[i * 3 + 1];
    const db = b - palette[i * 3 + 2];
    const dist = dr * dr * 2 + dg * dg * 4 + db * db;
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
      if (dist === 0) break;
    }
  }
  return best;
}

function quantizeFrame(
  rgba: Uint8ClampedArray,
  palette: Uint8Array,
  lookup: Int16Array
): Uint8Array {
  const n = rgba.length >> 2;
  const out = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    const bIdx = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let idx = lookup[bIdx];
    if (idx === -1) {
      idx = nearestColor(r, g, b, palette, 256);
      lookup[bIdx] = idx;
    }
    out[i] = idx;
  }
  return out;
}

/** Flat-array GIF LZW encoder (minCodeSize = 8). Produces sub-block-framed bytes. */
export function lzwEncode(pixels: Uint8Array): Uint8Array {
  const MIN_CODE_SIZE = 8;
  const CLEAR_CODE = 1 << MIN_CODE_SIZE; // 256
  const EOI_CODE = CLEAR_CODE + 1; // 257
  const MAX_DICT = 4096;
  const HT_SIZE = 8192;
  const HT_MASK = HT_SIZE - 1;

  const htKeys = new Int32Array(HT_SIZE).fill(-1);
  const htVals = new Int32Array(HT_SIZE);

  // Output byte accumulator with GIF 255-byte sub-block framing.
  const blocks: number[] = [MIN_CODE_SIZE];
  const sub = new Uint8Array(255);
  let subLen = 0;
  let bitBuf = 0;
  let bitCount = 0;

  const flushSub = () => {
    if (subLen > 0) {
      blocks.push(subLen);
      for (let i = 0; i < subLen; i++) blocks.push(sub[i]);
      subLen = 0;
    }
  };

  const emit = (code: number, size: number) => {
    bitBuf |= code << bitCount;
    bitCount += size;
    while (bitCount >= 8) {
      sub[subLen++] = bitBuf & 0xff;
      bitBuf >>>= 8;
      bitCount -= 8;
      if (subLen === 255) flushSub();
    }
  };

  let codeSize = MIN_CODE_SIZE + 1; // 9
  let nextCode = EOI_CODE + 1; // 258

  emit(CLEAR_CODE, codeSize);
  if (pixels.length === 0) {
    emit(EOI_CODE, codeSize);
  } else {
    let prefix = pixels[0];
    for (let i = 1; i < pixels.length; i++) {
      const k = pixels[i];
      const key = (prefix << 8) | k;
      let slot = ((prefix << 4) ^ k) & HT_MASK;
      let found = false;
      while (htKeys[slot] !== -1) {
        if (htKeys[slot] === key) {
          prefix = htVals[slot];
          found = true;
          break;
        }
        slot = (slot + 1) & HT_MASK;
      }
      if (!found) {
        emit(prefix, codeSize);
        if (nextCode < MAX_DICT) {
          htKeys[slot] = key;
          htVals[slot] = nextCode++;
          if (nextCode > 1 << codeSize && codeSize < 12) {
            codeSize++;
          }
        } else {
          emit(CLEAR_CODE, codeSize);
          htKeys.fill(-1);
          nextCode = EOI_CODE + 1;
          codeSize = MIN_CODE_SIZE + 1;
        }
        prefix = k;
      }
    }
    emit(prefix, codeSize);
    emit(EOI_CODE, codeSize);
  }

  if (bitCount > 0) {
    sub[subLen++] = bitBuf & 0xff;
  }
  flushSub();
  blocks.push(0); // block terminator
  return new Uint8Array(blocks);
}

/** Assemble quantized frames into a complete looping GIF89a binary with dirty-rect deltas. */
export function encodeGif89a(
  width: number,
  height: number,
  palette: Uint8Array,
  frames: { pixels: Uint8Array; delayCs: number }[]
): Uint8Array {
  const chunks: Uint8Array[] = [];

  // Header + Logical Screen Descriptor (13 bytes)
  const header = new Uint8Array(13);
  header.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0); // "GIF89a"
  header[6] = width & 0xff;
  header[7] = (width >> 8) & 0xff;
  header[8] = height & 0xff;
  header[9] = (height >> 8) & 0xff;
  header[10] = 0xf7; // Global Color Table flag=1, 8-bit color res, 256 colors
  header[11] = 0; // Background color index
  header[12] = 0; // Pixel aspect ratio
  chunks.push(header);

  // Global Color Table (768 bytes)
  chunks.push(palette);

  // NETSCAPE2.0 Application Extension (infinite loop)
  chunks.push(
    new Uint8Array([
      0x21, 0xff, 0x0b,
      0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
      0x03, 0x01, 0x00, 0x00, 0x00,
    ])
  );

  let prev: Uint8Array | null = null;
  for (const frame of frames) {
    const cur = frame.pixels;
    let left = 0;
    let top = 0;
    let bw = width;
    let bh = height;
    let rectPixels = cur;

    if (prev) {
      let minX = width;
      let minY = height;
      let maxX = -1;
      let maxY = -1;
      for (let y = 0; y < height; y++) {
        const rowOff = y * width;
        for (let x = 0; x < width; x++) {
          if (cur[rowOff + x] !== prev[rowOff + x]) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (maxX < minX) {
        // Frame identical to previous: emit minimal 1x1 patch
        left = 0;
        top = 0;
        bw = 1;
        bh = 1;
        rectPixels = new Uint8Array([cur[0]]);
      } else {
        left = minX;
        top = minY;
        bw = maxX - minX + 1;
        bh = maxY - minY + 1;
        if (bw !== width || bh !== height) {
          rectPixels = new Uint8Array(bw * bh);
          for (let y = 0; y < bh; y++) {
            const srcStart = (top + y) * width + left;
            rectPixels.set(cur.subarray(srcStart, srcStart + bw), y * bw);
          }
        }
      }
    }

    // Graphic Control Extension (8 bytes): disposal=1 (keep previous canvas)
    const gce = new Uint8Array([
      0x21,
      0xf9,
      0x04,
      0x04,
      frame.delayCs & 0xff,
      (frame.delayCs >> 8) & 0xff,
      0x00,
      0x00,
    ]);
    chunks.push(gce);

    // Image Descriptor (10 bytes)
    const desc = new Uint8Array([
      0x2c,
      left & 0xff,
      (left >> 8) & 0xff,
      top & 0xff,
      (top >> 8) & 0xff,
      bw & 0xff,
      (bw >> 8) & 0xff,
      bh & 0xff,
      (bh >> 8) & 0xff,
      0x00,
    ]);
    chunks.push(desc);

    chunks.push(lzwEncode(rectPixels));
    prev = cur;
  }

  chunks.push(new Uint8Array([0x3b])); // GIF Trailer

  const totalLen = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(totalLen);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** Scale preset dimensions down to a snappy GIF-friendly size while keeping aspect ratio. */
export function gifDimensions(preset: ExportPreset): { width: number; height: number } {
  const k = Math.min(1, MAX_GIF_DIM / Math.max(preset.width, preset.height));
  return {
    width: Math.max(160, Math.round(preset.width * k)),
    height: Math.max(160, Math.round(preset.height * k)),
  };
}

const easeInOutCubic = (t: number): number =>
  t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2;
const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/**
 * Closed-form underdamped harmonic spring response (m·x'' + c·x' + k·(x - 1) = 0)
 * normalized so springEase(0) === 0 and springEase(1) === 1 exactly, with natural
 * physical impulse, subtle overshoot (~4–8%), and elastic settle.
 */
export function springEase(t: number, zeta = 0.7, omega = 10.5): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const wd = omega * Math.sqrt(1 - zeta * zeta);
  const ratio = zeta / Math.sqrt(1 - zeta * zeta);
  const raw = (u: number) =>
    1 - Math.exp(-zeta * omega * u) * (Math.cos(wd * u) + ratio * Math.sin(wd * u));
  return raw(t) / raw(1);
}

function gifConfig(
  parsed: ParsedCsv,
  detection: Detection,
  title: string,
  preset: ExportPreset,
  width: number,
  height: number,
  theme: ChartTheme,
  sortBars?: BarSortMode,
  highlightPeak?: boolean
): ChartConfiguration {
  const config = buildConfig(parsed, detection, {
    title,
    width,
    height,
    basis: preset.width,
    animate: false,
    theme,
    sortBars,
    highlightPeak,
  });
  config.options = {
    ...config.options,
    responsive: false,
    maintainAspectRatio: false,
    devicePixelRatio: 1,
    animation: false,
    events: [],
  };
  return config;
}

/**
 * Render an editorial animated GIF89a Blob of the chart (100% browser-local, deterministic).
 */
export function exportGifBytes(
  parsed: ParsedCsv,
  detection: Detection,
  title: string,
  preset: ExportPreset,
  theme?: ChartTheme,
  sortBars?: BarSortMode,
  highlightPeak?: boolean
): Uint8Array {
  const activeTheme = theme ?? getTheme();
  const { width, height } = gifDimensions(preset);
  const haloHexes = activeTheme.palette
    .map((c) => mixHex(c, activeTheme.bg, 0.26))
    .filter((c): c is string => Boolean(c));
  const pinnedColors = [
    activeTheme.bg,
    activeTheme.ink,
    activeTheme.muted,
    activeTheme.grid,
    ...activeTheme.palette,
    ...haloHexes,
    "#8c867a",
    "#6b665e",
  ];

  const finalCanvas = document.createElement("canvas");
  finalCanvas.width = width;
  finalCanvas.height = height;
  const workCanvas = document.createElement("canvas");
  workCanvas.width = width;
  workCanvas.height = height;

  let finalChart: Chart | null = null;
  let animChart: Chart | null = null;

  try {
    // 1. Render final settled chart to capture exact locked scales, chartArea, and color table.
    const finalCfg = gifConfig(
      parsed,
      detection,
      title,
      preset,
      width,
      height,
      activeTheme,
      sortBars,
      highlightPeak
    );
    finalChart = new Chart(finalCanvas, finalCfg);
    const finalCtx = finalCanvas.getContext("2d")!;
    const finalRgba = finalCtx.getImageData(0, 0, width, height).data;
    const { palette, lookup } = buildColorTable(finalRgba, pinnedColors);
    const finalPixels = quantizeFrame(finalRgba, palette, lookup);

    const xScale = finalChart.scales.x;
    const yScale = finalChart.scales.y;
    const area = finalChart.chartArea;
    const workCtx = workCanvas.getContext("2d")!;

    const frames: { pixels: Uint8Array; delayCs: number }[] = [];

    if (detection.type === "line") {
      // Render empty steady axes/title/legend once, then reveal finalCanvas left-to-right.
      const baseCfg = gifConfig(
        parsed,
        detection,
        title,
        preset,
        width,
        height,
        activeTheme,
        sortBars,
        highlightPeak
      );
      for (const ds of baseCfg.data.datasets) {
        (ds as { borderColor?: string }).borderColor = "rgba(0,0,0,0)";
        (ds as { pointBackgroundColor?: string }).pointBackgroundColor = "rgba(0,0,0,0)";
        (ds as { pointRadius?: number }).pointRadius = 0;
      }
      const scales = baseCfg.options?.scales as Record<string, Record<string, unknown>> | undefined;
      if (scales?.x && xScale && typeof xScale.min === "number" && typeof xScale.max === "number") {
        scales.x.min = xScale.min;
        scales.x.max = xScale.max;
      }
      if (scales?.y && yScale && typeof yScale.min === "number" && typeof yScale.max === "number") {
        scales.y.min = yScale.min;
        scales.y.max = yScale.max;
      }

      const baseCanvas = document.createElement("canvas");
      baseCanvas.width = width;
      baseCanvas.height = height;
      try {
        animChart = new Chart(baseCanvas, baseCfg);
        const baseRgba = baseCanvas.getContext("2d")!.getImageData(0, 0, width, height).data;
        frames.push({ pixels: quantizeFrame(baseRgba, palette, lookup), delayCs: START_DELAY_CS });

        // Extract exact plotted pixel trajectories per series so a live kinetic tracer dot
        // can ride right along the tip of each curve as it draws across the plot area.
        const seriesPaths: { color: string; pts: { x: number; y: number }[] }[] = [];
        for (let s = 0; s < finalChart.data.datasets.length; s++) {
          const meta = finalChart.getDatasetMeta(s);
          const color = String(
            (finalChart.data.datasets[s] as { borderColor?: string }).borderColor ??
              activeTheme.palette[s % activeTheme.palette.length]
          );
          const pts: { x: number; y: number }[] = [];
          for (const el of meta.data) {
            const pt = el as unknown as { x?: number; y?: number; skip?: boolean };
            if (!pt.skip && typeof pt.x === "number" && typeof pt.y === "number" && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
              pts.push({ x: pt.x, y: pt.y });
            }
          }
          pts.sort((a, b) => a.x - b.x);
          if (pts.length >= 2) seriesPaths.push({ color, pts });
        }

        const pad = 14;
        const clipLeft = Math.max(0, area.left - pad);
        const clipTop = Math.max(0, area.top - pad);
        const clipH = area.bottom - area.top + pad * 2;
        const spanX = Math.max(1, area.right - area.left);
        const dotR = Math.max(4, Math.round(width * 0.0055));
        const haloR = Math.max(9, Math.round(width * 0.013));

        for (let f = 1; f < ANIM_FRAMES; f++) {
          const p = easeInOutCubic(f / ANIM_FRAMES);
          const headX = area.left + spanX * p;

          workCtx.clearRect(0, 0, width, height);
          workCtx.drawImage(baseCanvas, 0, 0);
          workCtx.save();
          workCtx.beginPath();
          workCtx.rect(clipLeft, clipTop, Math.max(0, headX - clipLeft), clipH);
          workCtx.clip();
          workCtx.drawImage(finalCanvas, 0, 0);
          workCtx.restore();

          // Kinetic pen-tip bead + soft halo riding the interpolated head of each series curve.
          const tipEnv = clamp01(p * 10) * clamp01((1 - p) * 7);
          if (tipEnv > 0.02) {
            for (const sp of seriesPaths) {
              const pts = sp.pts;
              if (headX < pts[0].x || headX > pts[pts.length - 1].x) continue;
              let headY: number | null = null;
              for (let k = 0; k < pts.length - 1; k++) {
                const a = pts[k];
                const b = pts[k + 1];
                if (headX >= a.x && headX <= b.x) {
                  const seg = b.x - a.x;
                  headY = seg > 0 ? a.y + ((headX - a.x) / seg) * (b.y - a.y) : a.y;
                  break;
                }
              }
              if (headY === null) continue;

              workCtx.save();
              // Soft halo ring
              workCtx.globalAlpha = 0.26 * tipEnv;
              workCtx.fillStyle = sp.color;
              workCtx.beginPath();
              workCtx.arc(headX, headY, haloR * (0.75 + 0.25 * tipEnv), 0, Math.PI * 2);
              workCtx.fill();

              // Crisp leading bead with background halo border for contrast on crossings
              workCtx.globalAlpha = tipEnv;
              workCtx.fillStyle = sp.color;
              workCtx.strokeStyle = activeTheme.bg;
              workCtx.lineWidth = 2;
              workCtx.beginPath();
              workCtx.arc(headX, headY, dotR * (0.7 + 0.3 * tipEnv), 0, Math.PI * 2);
              workCtx.fill();
              workCtx.stroke();
              workCtx.restore();
            }
          }

          const rgba = workCtx.getImageData(0, 0, width, height).data;
          frames.push({ pixels: quantizeFrame(rgba, palette, lookup), delayCs: FRAME_DELAY_CS });
        }
      } finally {
        animChart?.destroy();
        animChart = null;
        baseCanvas.width = 0;
        baseCanvas.height = 0;
      }
    } else if (detection.type === "bar") {
      // Staggered rise from zero with locked numeric axis.
      const animCfg = gifConfig(
        parsed,
        detection,
        title,
        preset,
        width,
        height,
        activeTheme,
        sortBars,
        highlightPeak
      );
      const isHoriz = (animCfg.options as { indexAxis?: string })?.indexAxis === "y";
      const scales = animCfg.options?.scales as Record<string, Record<string, unknown>> | undefined;
      const valScale = isHoriz ? xScale : yScale;
      const valScaleCfg = isHoriz ? scales?.x : scales?.y;
      if (valScaleCfg && valScale && typeof valScale.min === "number" && typeof valScale.max === "number") {
        valScaleCfg.min = valScale.min;
        valScaleCfg.max = valScale.max;
      }

      const origSeries = animCfg.data.datasets.map((ds) => [...(ds.data as (number | null)[])]);
      const barCount = Math.max(1, origSeries[0]?.length ?? 1);
      const valMin = typeof valScale?.min === "number" ? valScale.min : -Infinity;
      const valMax = typeof valScale?.max === "number" ? valScale.max : Infinity;
      const peakVal =
        highlightPeak && origSeries.length === 1
          ? Math.max(...origSeries[0].filter((x): x is number => x !== null))
          : null;
      animChart = new Chart(workCanvas, animCfg);

      for (let f = 0; f < ANIM_FRAMES; f++) {
        const t = f / ANIM_FRAMES;
        for (let s = 0; s < origSeries.length; s++) {
          const orig = origSeries[s];
          const dsData = animChart.data.datasets[s].data as (number | null)[];
          for (let i = 0; i < orig.length; i++) {
            const v = orig[i];
            if (v === null) {
              dsData[i] = null;
            } else if (f === 0) {
              dsData[i] = 0;
            } else {
              const isPeak = peakVal !== null && v === peakVal;
              const baseDelay = barCount > 1 ? (i / (barCount - 1)) * 0.28 : 0;
              const delay = isPeak ? Math.min(0.36, baseDelay + 0.05) : baseDelay;
              const local = clamp01((t - delay) / (1 - delay));
              // Underdamped harmonic spring: snappy launch + subtle physical overshoot + elastic settle.
              const spring = isPeak ? springEase(local, 0.62, 11.2) : springEase(local, 0.7, 10.5);
              const rawVal = v * spring;
              dsData[i] = Math.min(valMax, Math.max(valMin, rawVal));
            }
          }
        }
        animChart.update("none");
        const rgba = workCtx.getImageData(0, 0, width, height).data;
        frames.push({
          pixels: quantizeFrame(rgba, palette, lookup),
          delayCs: f === 0 ? START_DELAY_CS : FRAME_DELAY_CS,
        });
      }
    } else {
      // Scatter: left-to-right progressive point reveal with locked X & Y scales.
      const animCfg = gifConfig(
        parsed,
        detection,
        title,
        preset,
        width,
        height,
        activeTheme,
        sortBars,
        highlightPeak
      );
      const scales = animCfg.options?.scales as Record<string, Record<string, unknown>> | undefined;
      if (scales?.x && xScale && typeof xScale.min === "number" && typeof xScale.max === "number") {
        scales.x.min = xScale.min;
        scales.x.max = xScale.max;
      }
      if (scales?.y && yScale && typeof yScale.min === "number" && typeof yScale.max === "number") {
        scales.y.min = yScale.min;
        scales.y.max = yScale.max;
      }

      const origPoints = [...((animCfg.data.datasets[0]?.data ?? []) as { x: number; y: number }[])].sort(
        (a, b) => a.x - b.x || a.y - b.y
      );
      const baseRadius = (animCfg.data.datasets[0] as { pointRadius?: number })?.pointRadius ?? 5;
      animChart = new Chart(workCanvas, animCfg);
      const ptCount = Math.max(1, origPoints.length);

      const ySpan =
        yScale && typeof yScale.max === "number" && typeof yScale.min === "number"
          ? yScale.max - yScale.min
          : 0;
      const yLift = ySpan * 0.06;

      for (let f = 0; f < ANIM_FRAMES; f++) {
        const t = f / ANIM_FRAMES;
        const radii: number[] = [];
        const pts: { x: number; y: number }[] = [];
        for (let i = 0; i < origPoints.length; i++) {
          const orig = origPoints[i];
          if (f === 0) {
            radii.push(0);
            pts.push({ x: orig.x, y: orig.y - yLift });
          } else {
            const delay = ptCount > 1 ? (i / (ptCount - 1)) * 0.42 : 0;
            const local = clamp01((t - delay) / (1 - delay));
            // Tactile spring pop on both vertical rise and bead radius (1.07x pop -> 1.0x settle).
            const eased = springEase(local, 0.62, 11.5);
            radii.push(Math.max(0, baseRadius * eased));
            pts.push({ x: orig.x, y: orig.y - yLift * (1 - eased) });
          }
        }
        animChart.data.datasets[0].data = pts;
        (animChart.data.datasets[0] as { pointRadius?: number[] }).pointRadius = radii;
        animChart.update("none");
        const rgba = workCtx.getImageData(0, 0, width, height).data;
        frames.push({
          pixels: quantizeFrame(rgba, palette, lookup),
          delayCs: f === 0 ? START_DELAY_CS : FRAME_DELAY_CS,
        });
      }
    }

    // Final crisp settled frame held for 1.8 seconds before looping.
    frames.push({ pixels: finalPixels, delayCs: HOLD_DELAY_CS });

    return encodeGif89a(width, height, palette, frames);
  } finally {
    animChart?.destroy();
    finalChart?.destroy();
    workCanvas.width = 0;
    workCanvas.height = 0;
    finalCanvas.width = 0;
    finalCanvas.height = 0;
  }
}

export function exportGif(
  parsed: ParsedCsv,
  detection: Detection,
  title: string,
  preset: ExportPreset,
  theme?: ChartTheme,
  sortBars?: BarSortMode,
  highlightPeak?: boolean
): Blob {
  const bytes = exportGifBytes(parsed, detection, title, preset, theme, sortBars, highlightPeak);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy], { type: "image/gif" });
}
