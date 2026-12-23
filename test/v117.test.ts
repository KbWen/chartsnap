// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildSrSummary, collectNotes, populateSrTable } from "../src/a11y";
import { buildConfig, wrapLabel } from "../src/chart";
import { cleanNumberString, detectBinaryFile, parseCsv } from "../src/csv";
import { detectChart } from "../src/detect";
import { PRESETS, renderSvgString } from "../src/export";
import sampleBar from "../samples/fruit-votes.csv?raw";

function parseSvgDoc(svg: string): Document {
  const normalized = svg.replace(
    /(<svg\b)([^>]*?)( xmlns:xlink="http:\/\/www\.w3\.org\/1999\/xlink")([^>]*?)\3/,
    "$1$2$3$4"
  );
  const doc = new DOMParser().parseFromString(normalized, "image/svg+xml");
  expect(doc.querySelector("parsererror")).toBeNull();
  return doc;
}

describe("v1.17 — holistic craft, data & UX polish, backlog & CVE cleanup", () => {
  describe("1. Binary file drop guard (detectBinaryFile)", () => {
    it("identifies Excel .xlsx/ZIP, legacy .xls, PDF, and image magic bytes", () => {
      const buf = (bytes: number[]) => new Uint8Array(bytes).buffer;
      expect(detectBinaryFile(buf([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]))).toMatch(/\.xlsx/i);
      expect(
        detectBinaryFile(buf([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))
      ).toMatch(/\.xls/i);
      expect(detectBinaryFile(buf([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]))).toMatch(
        /PDF/i
      );
      expect(
        detectBinaryFile(buf([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      ).toMatch(/image/i);
      expect(detectBinaryFile(buf([0xff, 0xd8, 0xff, 0xe0]))).toMatch(/image/i);
      expect(detectBinaryFile(buf([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toMatch(/image/i);
    });

    it("returns null for plain UTF-8 CSV and UTF-8 BOM CSV", () => {
      const enc = new TextEncoder();
      expect(detectBinaryFile(enc.encode("a,b\n1,2").buffer)).toBeNull();
      expect(detectBinaryFile(enc.encode("\uFEFF日期,營收\n2025-01-01,100").buffer)).toBeNull();
    });
  });

  describe("2. CJK calendar dates & YYYY/MM slash year-month dates", () => {
    it("parses YYYY年M月 and YYYY年M月D日 as validated local midnight time axes", () => {
      const ym = parseCsv("日期,營收\n2025年1月,100\n2025年2月,120\n2025年3月,140");
      const dYm = detectChart(ym);
      expect(dYm.type).toBe("line");
      expect(dYm.timeAxis).toBe(true);
      expect(new Date(ym.columns[0].times[0]).getMonth()).toBe(0);
      expect(new Date(ym.columns[0].times[1]).getMonth()).toBe(1);

      const ymd = parseCsv("日期,營收\n2025年1月5日,100\n2025年02月10日,120\n2025年3月15日,140");
      const dYmd = detectChart(ymd);
      expect(dYmd.type).toBe("line");
      expect(dYmd.timeAxis).toBe(true);
      expect(new Date(ymd.columns[0].times[1]).getDate()).toBe(10);

      // Impossible CJK calendar date must be rejected, not rolled into March
      const invalid = parseCsv("日期,營收\n2025年2月31日,100\n2025年4月31日,120");
      expect(invalid.columns[0].type).toBe("category");
    });

    it("parses YYYY/MM slash year-month dates as time axis and rejects invalid months", () => {
      const p = parseCsv("month,revenue\n2025/01,100\n2025/02,120\n2025/03,140");
      const d = detectChart(p);
      expect(d.type).toBe("line");
      expect(d.timeAxis).toBe(true);
      expect(new Date(p.columns[0].times[0]).getFullYear()).toBe(2025);
      expect(new Date(p.columns[0].times[0]).getMonth()).toBe(0);

      const bad = parseCsv("month,revenue\n2025/13,100\n2025/00,120");
      expect(bad.columns[0].type).toBe("category");
    });
  });

  describe("3. Space/NBSP & Swiss apostrophe thousands separators", () => {
    it("parses French/EU space-grouped numbers and Swiss apostrophe-grouped numbers", () => {
      const euSpace = parseCsv(
        'item,amount\nA,"1\u00A0234,50"\nB,"2\u00A0500,00"\nC,"1 234 567,25"'
      );
      expect(euSpace.columns[1].type).toBe("number");
      expect(euSpace.columns[1].nums).toEqual([1234.5, 2500, 1234567.25]);

      const swiss = parseCsv("item,amount\nA,CHF 1'234.50\nB,CHF 2\u2019500.00\nC,CHF 10'000.00");
      expect(swiss.columns[1].type).toBe("number");
      expect(swiss.columns[1].unit).toBe("CHF");
      expect(swiss.columns[1].nums).toEqual([1234.5, 2500, 10000]);
    });

    it("rejects non-3-digit space pairs and mixed separators (negative control)", () => {
      expect(cleanNumberString("2025 01").cleaned).toBe("2025 01");
      expect(cleanNumberString("10 20").cleaned).toBe("10 20");
      expect(cleanNumberString("1 234'567").cleaned).toBe("1 234'567");
      expect(cleanNumberString("1234 567").cleaned).toBe("1234 567");

      const p = parseCsv("code,val\n2025 01,10\n2025 02,20\n2025 03,30");
      expect(p.columns[0].type).toBe("category");
    });
  });

  describe("4. Summary-row peeling resilience & repeated category awareness", () => {
    it("peels trailing colon summaries, 總和/平均數, and pandas unnamed-index Total rows", () => {
      const colon = parseCsv("dept,cost\nEng,100\nSales,80\nTotal:,180");
      expect(colon.rowCount).toBe(2);
      expect(colon.notes.some((n) => n.includes("Excluded summary row"))).toBe(true);

      const zh = parseCsv("部門,金額\n研發,100\n業務,80\n總和：,180");
      expect(zh.rowCount).toBe(2);

      const indexed = parseCsv(",dept,cost\n0,Eng,100\n1,Sales,80\n,Total,180");
      expect(indexed.rowCount).toBe(2);
      expect(indexed.columns[1].raw).toEqual(["Eng", "Sales"]);

      // Negative control: ordinary company name starting with "Total" survives
      const company = parseCsv("company,rev\nShell,100\nBP,80\nTotalEnergies,95");
      expect(company.rowCount).toBe(3);
    });

    it("emits an honest non-aggregating note when categorical bar labels repeat", () => {
      const dup = parseCsv("region,sales\nNorth,100\nSouth,80\nNorth,150");
      const detDup = detectChart(dup);
      const notesDup = collectNotes(dup, detDup);
      expect(notesDup.some((n) => /appear more than once.*North/i.test(n))).toBe(true);

      const uniq = parseCsv(sampleBar);
      const detUniq = detectChart(uniq);
      expect(collectNotes(uniq, detUniq).some((n) => /appear more than once/i.test(n))).toBe(false);
    });
  });

  describe("5. Long title wrapping, long horizontal label wrapping & multi-day hourly ticks", () => {
    it("wraps long English and CJK titles cleanly while keeping short titles as plain strings", () => {
      expect(wrapLabel("Monthly sales", 40)).toBe("Monthly sales");
      const wrappedEn = wrapLabel(
        "Q3 2025 Global Regional Revenue Performance Across APAC EMEA and North America",
        42
      );
      expect(Array.isArray(wrappedEn)).toBe(true);
      expect((wrappedEn as string[]).length).toBeGreaterThanOrEqual(2);

      const wrappedZh = wrapLabel("二零二五年度亞太區各部門季度營運營收與獲利成長趨勢總覽", 30);
      expect(Array.isArray(wrappedZh)).toBe(true);
      expect((wrappedZh as string[]).length).toBeGreaterThanOrEqual(2);
    });

    it("renders long titles as multi-line <text> nodes across presets in SVG", () => {
      const csv =
        "Q3 2025 Global Regional Revenue Performance Across APAC EMEA and North America\nMonth,Revenue\n2025-01-01,100\n2025-02-01,120";
      const parsed = parseCsv(csv);
      const detection = detectChart(parsed);
      for (const preset of PRESETS) {
        const svg = renderSvgString(parsed, detection, parsed.extractedTitle!, preset);
        const doc = parseSvgDoc(svg);
        const titleTexts = [...doc.querySelectorAll("text")]
          .map((el) => el.textContent?.trim() ?? "")
          .filter((t) => /Q3 2025|APAC|North America/.test(t));
        expect(
          titleTexts.length,
          `expected multi-line wrapped title at ${preset.id}`
        ).toBeGreaterThanOrEqual(2);
      }
    });

    it("wraps 65+ char horizontal bar labels in SVG while keeping #sr-table single-line", () => {
      const longLabel =
        "Very satisfied with customer support response time and resolution quality";
      const csv = [
        "question,score",
        `${longLabel},85`,
        "Moderately satisfied with product onboarding documentation and examples,72",
        "Somewhat dissatisfied with billing invoice export formatting options,41",
      ].join("\n");
      const parsed = parseCsv(csv);
      const detection = detectChart(parsed);
      const svg = renderSvgString(parsed, detection, "Survey", PRESETS[0]);
      const doc = parseSvgDoc(svg);
      const allTexts = [...doc.querySelectorAll("text")].map((el) => el.textContent?.trim() ?? "");
      // Wrapped into multiple lines instead of one overflowing line
      expect(allTexts.includes(longLabel)).toBe(false);
      expect(allTexts.some((t) => t.startsWith("Very satisfied"))).toBe(true);
      expect(allTexts.some((t) => t.includes("resolution quality"))).toBe(true);

      // Accessible table keeps the original unmodified single-line label
      const cfg = buildConfig(parsed, detection, { title: "Survey", width: 1200, height: 675 });
      const table = document.createElement("table");
      const summary = document.createElement("p");
      populateSrTable(table, summary, cfg, detection, parsed, "Survey");
      expect(table.querySelector("tbody th")?.textContent).toBe(longLabel);
    });

    it("includes dates on multi-day sub-daily ticks while keeping same-day hourly ticks compact", () => {
      const multiDay = parseCsv(
        [
          "ts,val",
          "2025-01-01 09:00,10",
          "2025-01-01 12:00,20",
          "2025-01-01 15:00,15",
          "2025-01-02 09:00,12",
          "2025-01-02 12:00,25",
          "2025-01-02 15:00,18",
        ].join("\n")
      );
      const svgMulti = renderSvgString(multiDay, detectChart(multiDay), "Hourly", PRESETS[0]);
      const docMulti = parseSvgDoc(svgMulti);
      const textsMulti = [...docMulti.querySelectorAll("text")].map(
        (el) => el.textContent?.trim() ?? ""
      );
      expect(textsMulti.some((t) => /Jan 1,/.test(t))).toBe(true);
      expect(textsMulti.some((t) => /Jan 2,/.test(t))).toBe(true);

      const sameDay = parseCsv(
        ["ts,val", "2025-01-01 09:00,10", "2025-01-01 12:00,20", "2025-01-01 15:00,15"].join("\n")
      );
      const svgSame = renderSvgString(sameDay, detectChart(sameDay), "Same day", PRESETS[0]);
      const docSame = parseSvgDoc(svgSame);
      const textsSame = [...docSame.querySelectorAll("text")].map(
        (el) => el.textContent?.trim() ?? ""
      );
      expect(textsSame.some((t) => /^9(?::00)?\s?AM$/.test(t))).toBe(true);
      expect(textsSame.some((t) => /Jan 1,/.test(t))).toBe(false);
    });
  });

  describe("6. Opt-in categorical bar value sorting (backlog item)", () => {
    it("keeps CSV order by default and sorts high->low across config, SVG, and #sr-table when enabled", () => {
      const parsed = parseCsv(sampleBar);
      const detection = detectChart(parsed);

      const cfgDefault = buildConfig(parsed, detection, { width: 1200, height: 675 });
      expect(cfgDefault.data.labels).toEqual([
        "Apples",
        "Pears",
        "Cherries",
        "Bananas",
        "Grapes",
        "Mangoes",
      ]);

      const cfgSorted = buildConfig(parsed, detection, {
        width: 1200,
        height: 675,
        sortBars: "desc",
      });
      expect(cfgSorted.data.labels).toEqual([
        "Bananas",
        "Pears",
        "Mangoes",
        "Apples",
        "Grapes",
        "Cherries",
      ]);
      expect(cfgSorted.data.datasets[0].data).toEqual([52, 45, 39, 30, 27, 18]);

      const table = document.createElement("table");
      const summary = document.createElement("p");
      populateSrTable(table, summary, cfgSorted, detection, parsed, "Fruit votes");
      const srLabels = [...table.querySelectorAll("tbody th")].map((th) => th.textContent);
      expect(srLabels).toEqual(["Bananas", "Pears", "Mangoes", "Apples", "Grapes", "Cherries"]);

      // Deterministic SVG with sortBars: "desc"
      const svg1 = renderSvgString(parsed, detection, "Fruit votes", PRESETS[0], undefined, "desc");
      const svg2 = renderSvgString(parsed, detection, "Fruit votes", PRESETS[0], undefined, "desc");
      expect(svg1).toBe(svg2);
    });

    it("places NaN rows at the end and preserves tie order stably", () => {
      const parsed = parseCsv("item,val\nA,10\nB,\nC,30\nD,30\nE,5");
      const cfg = buildConfig(parsed, detectChart(parsed), {
        width: 1200,
        height: 675,
        sortBars: "desc",
      });
      expect(cfg.data.labels).toEqual(["C", "D", "A", "E", "B"]);
      expect(cfg.data.datasets[0].data).toEqual([30, 30, 10, 5, null]);
    });
  });

  describe("7. UI integration: inline title editing, bar sort toggle, stale status & dev CSP", () => {
    it("supports inline title editing, bar sort toggle, stale status clearing, and binary file rejection", async () => {
      const html = readFileSync(resolve(__dirname, "../index.html"), "utf-8");
      document.documentElement.innerHTML = html;

      vi.resetModules();
      await import("../src/main");

      const titleInput = document.getElementById("title-input") as HTMLInputElement;
      const chartTitle = document.getElementById("chart-title") as HTMLHeadingElement;
      const sortToggle = document.getElementById("sort-toggle") as HTMLElement;
      const statusEl = document.getElementById("status") as HTMLParagraphElement;
      const presetSelect = document.getElementById("preset") as HTMLSelectElement;
      const srTable = document.getElementById("sr-table") as HTMLTableElement;

      // Initial sample is Monthly sales (line) -> sort toggle hidden, title input populated
      expect(titleInput.value).toBe("Monthly sales");
      expect(sortToggle.hidden).toBe(true);

      // Inline title edit updates #chart-title, strips C0 chars, and clears stale status
      statusEl.textContent = "Copied PNG to clipboard.";
      statusEl.className = "status info";
      titleInput.value = "Q4 Revenue\u0000 Growth";
      titleInput.dispatchEvent(new Event("input", { bubbles: true }));
      expect(chartTitle.textContent).toBe("Q4 Revenue Growth");
      expect(statusEl.textContent).toBe("");

      // Switching chart type preserves user-edited custom title
      const barTypeBtn = document.querySelector<HTMLButtonElement>('.type-btn[data-type="bar"]')!;
      barTypeBtn.click();
      expect(chartTitle.textContent).toBe("Q4 Revenue Growth");
      expect(titleInput.value).toBe("Q4 Revenue Growth");

      // Clicking Votes · bar sample resets custom title and reveals sort toggle
      const barChip = document.querySelector<HTMLButtonElement>('[data-sample="bar"]')!;
      barChip.click();
      expect(titleInput.value).toBe("Fruit votes");
      expect(sortToggle.hidden).toBe(false);

      // Clicking "high -> low" reorders #sr-table and clears stale status
      statusEl.textContent = "Copied PNG to clipboard.";
      statusEl.className = "status info";
      const descBtn = document.querySelector<HTMLButtonElement>('.sort-btn[data-sort="desc"]')!;
      descBtn.click();
      expect(statusEl.textContent).toBe("");
      const firstRowLabel = srTable.querySelector("tbody tr th")?.textContent;
      expect(firstRowLabel).toBe("Bananas");

      // Changing theme or preset clears stale status
      statusEl.textContent = "Copied PNG to clipboard.";
      statusEl.className = "status info";
      const corpBtn = document.querySelector<HTMLButtonElement>(
        '.theme-btn[data-theme="corporate"]'
      )!;
      corpBtn.click();
      expect(statusEl.textContent).toBe("");

      statusEl.textContent = "Copied PNG to clipboard.";
      statusEl.className = "status info";
      presetSelect.value = "instagram";
      presetSelect.dispatchEvent(new Event("change", { bubbles: true }));
      expect(statusEl.textContent).toBe("");

      // Dropping an .xlsx (ZIP magic bytes) file resets state and shows actionable error
      const xlsxBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
      const fakeXlsx = new File([xlsxBytes], "report.xlsx", {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      });
      const cs = (window as Window & { __cs?: { loadFile(f: File): void; state(): unknown } }).__cs;
      cs?.loadFile(fakeXlsx);
      await vi.waitFor(() => {
        expect(statusEl.textContent).toMatch(/\.xlsx/i);
      });
      expect(cs?.state()).toBeNull();
      expect((document.getElementById("result") as HTMLElement).hidden).toBe(true);
    });

    it("keeps strict production CSP in index.html while vite.config.ts relaxes CSP only for dev serve", () => {
      const html = readFileSync(resolve(__dirname, "../index.html"), "utf-8");
      expect(html).toContain('http-equiv="Content-Security-Policy"');
      expect(html).toContain("connect-src 'none'");
      expect(html).toContain("style-src 'self'");

      const viteConfig = readFileSync(resolve(__dirname, "../vite.config.ts"), "utf-8");
      expect(viteConfig).toContain("devCspRelax");
      expect(viteConfig).toContain('apply: "serve"');
    });
  });

  describe("8. v1.17.1 multi-persona stress-test fixes", () => {
    it("preserves CJK magnitude normalization when Excel accounting zeros (NT$ -) appear in the same column", () => {
      const csv = [
        "2025上半年財務報表,,,",
        "月份,營收,成本,",
        "2025年1月,NT$ 120萬元,NT$ 80萬元,",
        "2025年2月,NT$ 0.8億元,NT$ 5000萬元,",
        "2025年3月,NT$ -,NT$ 40萬元,",
        "合計：,NT$ 8120萬元,NT$ 5120萬元,",
        "平均：,NT$ 2706萬元,NT$ 1706萬元,",
      ].join("\n");
      const parsed = parseCsv(csv);
      const detection = detectChart(parsed);
      expect(parsed.extractedTitle).toBe("2025上半年財務報表");
      expect(parsed.rowCount).toBe(3);
      expect(detection.type).toBe("line");
      expect(detection.timeAxis).toBe(true);

      // Revenue normalizes 0.8億元 -> 8000 (NT$萬元) and keeps NT$ - as 0 without breaking unit scale
      const revCol = parsed.columns[1];
      expect(revCol.unit).toBe("NT$萬元");
      expect(revCol.nums).toEqual([120, 8000, 0]);

      // Shared NT$萬元 unit across 營收 and 成本 -> no false mixed-unit warning
      const notes = collectNotes(parsed, detection);
      expect(notes.some((n) => /normalized to NT\$萬元/i.test(n))).toBe(true);
      expect(notes.some((n) => /read at face value/i.test(n))).toBe(false);
      expect(notes.some((n) => /Multi-series chart contains mixed units/i.test(n))).toBe(false);

      // Uniform CJK magnitude + accounting zero (no mixing) emits zero unit warnings
      const uniformWithZero = parseCsv("月份,營收\n2025年1月,NT$ 120萬元\n2025年2月,NT$ -\n2025年3月,NT$ 80萬元");
      expect(uniformWithZero.columns[1].unit).toBe("NT$萬元");
      expect(uniformWithZero.columns[1].nums).toEqual([120, 0, 80]);
      expect(uniformWithZero.notes).toEqual([]);
    });

    it("formats empty-title screen reader summaries cleanly without a leading colon", () => {
      const parsed = parseCsv(sampleBar);
      const detBar = detectChart(parsed);
      const cfgBar = buildConfig(parsed, detBar, { title: "", width: 1200, height: 675 });
      const summary = buildSrSummary("", detBar, cfgBar);
      expect(summary.startsWith(":")).toBe(false);
      expect(summary).toMatch(/^Bar chart with 6 categories/);

      const parsedLine = parseCsv("d,v\n2025-01-01,10\n2025-02-01,20");
      const detLine = detectChart(parsedLine);
      const cfgLine = buildConfig(parsedLine, detLine, { title: "   ", width: 1200, height: 675 });
      expect(buildSrSummary("   ", detLine, cfgLine)).toMatch(/^Line chart with 2 time points/);
    });

    it("caps paragraph-length titles and URL labels at 3 lines with ellipsis so the plot area survives", () => {
      const essay =
        "A very long executive dashboard summary title that keeps going on and on and on across multiple lines to verify whether Chart.js collapses the plot area or clips when someone pastes an entire paragraph into the inline title box";
      const wrapped = wrapLabel(essay, 40, 3);
      expect(Array.isArray(wrapped)).toBe(true);
      expect((wrapped as string[]).length).toBe(3);
      expect((wrapped as string[])[2].endsWith("…")).toBe(true);

      const parsed = parseCsv(sampleBar);
      const svg = renderSvgString(parsed, detectChart(parsed), essay, PRESETS[0]);
      const doc = parseSvgDoc(svg);
      const ellipsisNode = [...doc.querySelectorAll("text")].find((el) =>
        el.textContent?.includes("…")
      );
      expect(ellipsisNode).toBeDefined();
    });

    it("flags ROC CJK dates (114年1月) with an unread-date note instead of falling to text silently", () => {
      const roc = parseCsv("日期,銷售\n114年1月,100\n114年2月,120\n114年3月,140");
      expect(roc.columns[0].type).toBe("category");
      expect(roc.notes.some((n) => /114年1月/.test(n) && /YYYY-MM-DD/.test(n))).toBe(true);
    });
  });
});
