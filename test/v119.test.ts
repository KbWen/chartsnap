// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildConfig } from "../src/chart";
import { parseCsv } from "../src/csv";
import { detectChart } from "../src/detect";
import { exportGif, exportGifBytes, gifDimensions, PRESETS, renderSvgString } from "../src/export";
import { lzwEncode, springEase } from "../src/gif";
import {
  ACCENTS,
  getTheme,
  isDarkTheme,
  resolveThemeWithAccent,
  THEMES,
} from "../src/themes";
import sampleBar from "../samples/fruit-votes.csv?raw";
import sampleLine from "../samples/monthly-sales.csv?raw";
import sampleScatter from "../samples/height-weight.csv?raw";

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function contrastHex(a: string, b: string): number {
  const lum = (hex: string) => {
    const [r, g, bl] = hexToRgb(hex).map((c) => {
      const v = c / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const la = lum(a);
  const lb = lum(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Independent GIF LZW decoder (minCodeSize = 8) to verify lossless bitstream round-trip. */
function lzwDecode(encoded: Uint8Array): Uint8Array {
  const minCodeSize = encoded[0];
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;

  // Unframe GIF sub-blocks into a contiguous bitstream
  const rawBytes: number[] = [];
  let pos = 1;
  while (pos < encoded.length) {
    const blockLen = encoded[pos++];
    if (blockLen === 0) break;
    for (let i = 0; i < blockLen; i++) rawBytes.push(encoded[pos++]);
  }

  let bitPos = 0;
  const readCode = (size: number): number => {
    let code = 0;
    for (let b = 0; b < size; b++) {
      const byteIdx = (bitPos + b) >> 3;
      const bitIdx = (bitPos + b) & 7;
      if (byteIdx < rawBytes.length && ((rawBytes[byteIdx] >> bitIdx) & 1)) {
        code |= 1 << b;
      }
    }
    bitPos += size;
    return code;
  };

  let dict: number[][] = [];
  const resetDict = () => {
    dict = [];
    for (let i = 0; i < clearCode; i++) dict[i] = [i];
    dict[clearCode] = [];
    dict[eoiCode] = [];
  };

  resetDict();
  let codeSize = minCodeSize + 1;
  const out: number[] = [];
  let prev: number[] | null = null;

  while (bitPos < rawBytes.length * 8) {
    const code = readCode(codeSize);
    if (code === clearCode) {
      resetDict();
      codeSize = minCodeSize + 1;
      prev = null;
      continue;
    }
    if (code === eoiCode) break;

    let entry: number[];
    if (code < dict.length && dict[code]) {
      entry = dict[code];
    } else if (code === dict.length && prev) {
      entry = [...prev, prev[0]];
    } else {
      throw new Error(`Invalid LZW code ${code} (dict len ${dict.length})`);
    }

    for (const px of entry) out.push(px);
    if (prev && dict.length < 4096) {
      dict.push([...prev, entry[0]]);
      if (dict.length === 1 << codeSize && codeSize < 12) {
        codeSize++;
      }
    }
    prev = entry;
  }

  return new Uint8Array(out);
}

/** Structural GIF89a binary parser checking header, GCT, loop extension, frames, and LZW streams. */
function parseGifStructure(bytes: Uint8Array) {
  const sig = String.fromCharCode(...bytes.slice(0, 6));
  expect(sig).toBe("GIF89a");
  const width = bytes[6] | (bytes[7] << 8);
  const height = bytes[8] | (bytes[9] << 8);
  const hasGct = Boolean(bytes[10] & 0x80);
  const gctSize = hasGct ? 1 << ((bytes[10] & 0x07) + 1) : 0;
  let pos = 13;
  const gct = bytes.slice(pos, pos + gctSize * 3);
  pos += gctSize * 3;

  let hasNetscapeLoop = false;
  const frames: { left: number; top: number; w: number; h: number; delayCs: number; decodedLen: number }[] = [];
  let pendingDelay = 0;

  while (pos < bytes.length) {
    const intro = bytes[pos++];
    if (intro === 0x3b) break; // Trailer
    if (intro === 0x21) {
      const label = bytes[pos++];
      if (label === 0xf9) {
        // Graphic Control Extension
        const blockSize = bytes[pos++];
        expect(blockSize).toBe(4);
        pendingDelay = bytes[pos + 1] | (bytes[pos + 2] << 8);
        pos += 4;
        expect(bytes[pos++]).toBe(0);
      } else if (label === 0xff) {
        const blockSize = bytes[pos++];
        const appId = String.fromCharCode(...bytes.slice(pos, pos + blockSize));
        if (appId === "NETSCAPE2.0") hasNetscapeLoop = true;
        pos += blockSize;
        while (bytes[pos] !== 0) pos += 1 + bytes[pos];
        pos++;
      } else {
        while (bytes[pos] !== 0) pos += 1 + bytes[pos];
        pos++;
      }
    } else if (intro === 0x2c) {
      const left = bytes[pos] | (bytes[pos + 1] << 8);
      const top = bytes[pos + 2] | (bytes[pos + 3] << 8);
      const w = bytes[pos + 4] | (bytes[pos + 5] << 8);
      const h = bytes[pos + 6] | (bytes[pos + 7] << 8);
      pos += 9; // descriptor + packed
      const lzwStart = pos;
      pos++; // minCodeSize
      while (bytes[pos] !== 0) pos += 1 + bytes[pos];
      pos++; // block terminator
      const decoded = lzwDecode(bytes.slice(lzwStart, pos));
      expect(decoded.length).toBe(w * h);
      frames.push({ left, top, w, h, delayCs: pendingDelay, decodedLen: decoded.length });
    } else {
      throw new Error(`Unexpected GIF introducer 0x${intro.toString(16)} at ${pos - 1}`);
    }
  }

  expect(bytes[bytes.length - 1]).toBe(0x3b);
  return { width, height, gct, hasNetscapeLoop, frames };
}

describe("v1.19 — obsidian dark theme, accent swatches, peak highlight & animated GIF89a export", () => {
  describe("1. Obsidian dark theme & contrast-safe accent swatches", () => {
    it("registers obsidian dark theme with verified dark luminance and high contrast", () => {
      const obs = getTheme("obsidian");
      expect(obs.id).toBe("obsidian");
      expect(isDarkTheme(obs)).toBe(true);
      expect(isDarkTheme(THEMES.editorial)).toBe(false);
      expect(contrastHex(obs.ink, obs.bg)).toBeGreaterThanOrEqual(7);
      expect(contrastHex(obs.muted, obs.bg)).toBeGreaterThanOrEqual(4.5);
    });

    it("every curated accent clears WCAG >= 4.5:1 on both light and dark backgrounds and deduplicates cleanly", () => {
      for (const theme of [THEMES.editorial, THEMES.corporate, THEMES.nordic, THEMES.obsidian]) {
        expect(resolveThemeWithAccent(theme, "default")).toBe(theme);
        for (const acc of ACCENTS) {
          if (acc.id === "default") continue;
          const resolved = resolveThemeWithAccent(theme, acc.id);
          const lead = resolved.palette[0];
          expect(
            contrastHex(lead, theme.bg),
            `${theme.id} + ${acc.id} (${lead})`
          ).toBeGreaterThanOrEqual(4.5);
          // All 6 series remain distinct (no duplicate hexes created)
          expect(new Set(resolved.palette.map((c) => c.toLowerCase())).size).toBe(6);
        }
      }
    });
  });

  describe("2. Single-series peak-bar emphasis", () => {
    it("highlights maximum bar(s) in accent and softens non-peak bars to WCAG-compliant muted neutral", () => {
      const parsed = parseCsv("fruit,votes\nApples,30\nBananas,52\nCherries,18\nMangoes,52");
      const det = detectChart(parsed);

      const cfgLight = buildConfig(parsed, det, {
        width: 1200,
        height: 675,
        theme: THEMES.editorial,
        highlightPeak: true,
      });
      expect(cfgLight.data.datasets[0].backgroundColor).toEqual([
        "#8c867a",
        "#155e4c",
        "#8c867a",
        "#155e4c",
      ]);

      const cfgDark = buildConfig(parsed, det, {
        width: 1200,
        height: 675,
        theme: THEMES.obsidian,
        highlightPeak: true,
      });
      expect(cfgDark.data.datasets[0].backgroundColor).toEqual([
        "#6b665e",
        "#34ad8a",
        "#6b665e",
        "#34ad8a",
      ]);

      // Exported SVG carries both peak accent and muted neutral colors
      const svg = renderSvgString(parsed, det, "Votes", PRESETS[0], THEMES.editorial, "none", true);
      expect(svg.toLowerCase()).toContain("#155e4c");
      expect(svg.toLowerCase()).toContain("#8c867a");

      // Multi-series bar ignores highlightPeak
      const multi = parseCsv("cat,a,b\nX,10,20\nY,30,15");
      const cfgMulti = buildConfig(multi, detectChart(multi), {
        width: 1200,
        height: 675,
        highlightPeak: true,
      });
      expect(typeof cfgMulti.data.datasets[0].backgroundColor).toBe("string");
    });
  });

  describe("3. GIF LZW encoder lossless round-trip & damped spring physics", () => {
    it("springEase starts at 0, overshoots physically (>1.0) mid-curve, and settles strictly on 1.0", () => {
      expect(springEase(0)).toBe(0);
      expect(springEase(1)).toBe(1);
      const samples = Array.from({ length: 100 }, (_, i) => springEase(i / 100, 0.68, 10.5));
      const peak = Math.max(...samples);
      expect(peak).toBeGreaterThan(1.03);
      expect(peak).toBeLessThan(1.12);
    });

    it("round-trips high-entropy pixel streams past 4096 LZW codes with 100% pixel fidelity", () => {
      // Deterministic pseudo-random stream > 12,000 bytes forces multiple 4096-entry dictionary resets
      const src = new Uint8Array(12_000);
      let seed = 1337;
      for (let i = 0; i < src.length; i++) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        src[i] = (seed >>> 16) & 0x3f;
      }
      const encoded = lzwEncode(src);
      const decoded = lzwDecode(encoded);
      expect(decoded.length).toBe(src.length);
      expect(decoded).toEqual(src);
    });
  });

  describe("4. Animated GIF89a chart exports across line, bar, horizontal bar, scatter & obsidian", () => {
    it("produces valid multi-frame looping GIF89a with exact dimensions, theme bg, and byte-determinism", () => {
      const preset = PRESETS[0]; // twitter 1200x675 -> 960x540
      const expectedDims = gifDimensions(preset);
      expect(expectedDims).toEqual({ width: 960, height: 540 });

      const cases: [string, string, typeof THEMES.editorial][] = [
        ["line", sampleLine, THEMES.editorial],
        ["bar", sampleBar, THEMES.obsidian],
        [
          "horizontal-bar",
          "Department,Headcount\nCustomer Success & Enterprise Support,48\nPlatform Infrastructure & Reliability,62\nProduct Design & User Research,29",
          THEMES.corporate,
        ],
        ["scatter", sampleScatter, THEMES.nordic],
      ];

      for (const [name, csv, theme] of cases) {
        const parsed = parseCsv(csv);
        const det = detectChart(parsed);
        const bytes1 = exportGifBytes(parsed, det, `Demo ${name}`, preset, theme);
        const info = parseGifStructure(bytes1);

        expect(info.width, name).toBe(expectedDims.width);
        expect(info.height, name).toBe(expectedDims.height);
        expect(info.hasNetscapeLoop, name).toBe(true);
        expect(info.frames.length, name).toBe(53);
        // Frame 0 holds 140ms beat on empty axes, animation runs at 50fps (2cs), final frame holds 2.0s (200cs)
        expect(info.frames[0].delayCs, name).toBe(14);
        expect(info.frames[1].delayCs, name).toBe(2);
        expect(info.frames[info.frames.length - 1].delayCs, name).toBe(200);

        // Theme background pinned at Global Color Table slot 0
        const [br, bg, bb] = hexToRgb(theme.bg);
        expect([info.gct[0], info.gct[1], info.gct[2]], `${name} bg RGB`).toEqual([br, bg, bb]);
      }

      // Byte-determinism check
      const pLine = parseCsv(sampleLine);
      const dLine = detectChart(pLine);
      const a = exportGifBytes(pLine, dLine, "Monthly sales", preset, THEMES.obsidian);
      const b = exportGifBytes(pLine, dLine, "Monthly sales", preset, THEMES.obsidian);
      expect(a).toEqual(b);

      // Blob wrapper returns image/gif
      const blob = exportGif(pLine, dLine, "Monthly sales", preset, THEMES.obsidian);
      expect(blob.type).toBe("image/gif");
      expect(blob.size).toBe(a.byteLength);
    });
  });

  describe("5. UI integration: obsidian theme, CSP-safe accent dots, peak toggle & GIF button", () => {
    it("wires obsidian theme, accent overrides, peak toggle, and Download GIF cleanly without inline styles", async () => {
      const html = readFileSync(resolve(__dirname, "../index.html"), "utf-8");
      // Strictly zero inline style= attributes on accent dots (CSP style-src 'self')
      expect(html).not.toMatch(/class="accent-btn"[^>]*style=/);
      expect(html).toContain('data-theme="obsidian"');
      expect(html).toContain('id="accent-toggle"');
      expect(html).toContain('id="peak-toggle"');
      expect(html).toContain('id="dl-gif"');

      document.documentElement.innerHTML = html;
      vi.resetModules();
      await import("../src/main");

      const accentToggle = document.getElementById("accent-toggle") as HTMLElement;
      const peakToggle = document.getElementById("peak-toggle") as HTMLButtonElement;
      const statusEl = document.getElementById("status") as HTMLParagraphElement;

      // Initial sample is Monthly sales (line) -> peak toggle hidden, light theme
      expect(accentToggle.dataset.dark).toBe("false");
      expect(peakToggle.hidden).toBe(true);

      // Switch to obsidian dark theme
      const obsBtn = document.querySelector<HTMLButtonElement>('.theme-btn[data-theme="obsidian"]')!;
      obsBtn.click();
      expect(accentToggle.dataset.dark).toBe("true");

      // Switch accent dot to crimson and verify stale status clears
      statusEl.textContent = "Copied PNG to clipboard.";
      const crimsonBtn = document.querySelector<HTMLButtonElement>(
        '.accent-btn[data-accent="crimson"]'
      )!;
      crimsonBtn.click();
      expect(crimsonBtn.getAttribute("aria-pressed")).toBe("true");
      expect(statusEl.textContent).toBe("");

      // Switch to Votes · bar -> peak toggle becomes visible and interactive
      const barChip = document.querySelector<HTMLButtonElement>('[data-sample="bar"]')!;
      barChip.click();
      expect(peakToggle.hidden).toBe(false);
      peakToggle.click();
      expect(peakToggle.getAttribute("aria-pressed")).toBe("true");
    });
  });
});
