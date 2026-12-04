// @vitest-environment jsdom
//
// v1.15 — property-based regression suite covering all 7 empirically verified backlog fixes:
// 1. Excel accounting zero ($ -, NT$ -, € -, - €, ¥ —)
// 2. Unicode minus sign U+2212 (−10, −5.5, −$20, 1.5e−3)
// 3. Leading-dot decimals (.312, -.25, $.99, .5%, .5e-2)
// 4. CJK visual label width for horizontal bars (SVG label survival)
// 5. Isolated non-null points on >12-row line charts (config + SVG geometry)
// 6. Multi-year daily/weekly time-axis tick labels include year (SVG text)
// 7. Ragged 1-column row 0 header survival vs. true report title extraction
import { describe, expect, it } from "vitest";
import { buildConfig } from "../src/chart";
import { cleanNumberString, isMissingValue, parseCsv } from "../src/csv";
import { detectChart } from "../src/detect";
import { PRESETS, renderSvgString } from "../src/export";

function svgTexts(svg: string): string[] {
  let seenXlink = false;
  const normalized = svg.replace(/\s+xmlns:xlink="[^"]*"/g, (m) =>
    seenXlink ? "" : ((seenXlink = true), m)
  );
  const doc = new DOMParser().parseFromString(normalized, "image/svg+xml");
  expect(doc.querySelector("parsererror")).toBeNull();
  return Array.from(doc.querySelectorAll("text")).map((el) => (el.textContent ?? "").trim());
}

describe("v1.15 — Real-world numeric, CJK & sparse-chart fidelity", () => {
  describe("1. Excel accounting zero ($ -, NT$ -, € -, - €, ¥ —)", () => {
    it("parses prefix and suffix accounting zeros as 0 while preserving currency units", () => {
      const csv = [
        "Item,USD,TWD,EUR_Trail",
        "A,$ 100,NT$ 500,100 €",
        "B,$ -,NT$ -,- €",
        "C,$ 200,NT$ —,200 €",
        "D,$ –,NT$ -,- €",
        "E,$ 300,NT$ 900,300 €",
      ].join("\n");
      const p = parseCsv(csv);
      expect(p.columns[1].type).toBe("number");
      expect(p.columns[1].nums).toEqual([100, 0, 200, 0, 300]);
      expect(p.columns[1].unit).toBe("$");

      expect(p.columns[2].type).toBe("number");
      expect(p.columns[2].nums).toEqual([500, 0, 0, 0, 900]);
      expect(p.columns[2].unit).toBe("NT$");

      expect(p.columns[3].type).toBe("number");
      expect(p.columns[3].nums).toEqual([100, 0, 200, 0, 300]);
      expect(p.columns[3].unit).toBe("€");
    });

    it("supports CJK magnitude accounting zero (NT$ - 萬元, — 元) and keeps guards intact", () => {
      expect(cleanNumberString("NT$ - 萬元")).toEqual({ cleaned: "0", unit: "NT$萬元" });
      expect(cleanNumberString("— 元")).toEqual({ cleaned: "0", unit: "元" });
      expect(cleanNumberString("¥ —")).toEqual({ cleaned: "0", unit: "¥" });

      // Bare dashes without currency remain missing values (NaN), not 0
      expect(cleanNumberString("-")).toEqual({ cleaned: "" });
      expect(cleanNumberString("—")).toEqual({ cleaned: "" });
      expect(cleanNumberString("\u2212")).toEqual({ cleaned: "" });

      // Malformed / percent / tickers must NOT become 0
      for (const bad of ["($ -)", "-$ -", "- %", "-%", "$AAPL", "$(AAPL)"]) {
        expect(cleanNumberString(bad).cleaned).toBe(bad);
      }
    });
  });

  describe("2. Unicode minus sign U+2212", () => {
    it("parses U+2212 negatives across plain, currency, scientific, and leading-dot forms", () => {
      const csv = [
        "Label,Delta",
        "Revenue \u2212 Cost,\u221210",
        "Q2 \u2212 Q1,\u22125.5",
        "Q3,\u2212$20",
        "Q4,$\u221230",
        "Q5,\u22121.5e\u22122",
      ].join("\n");
      const p = parseCsv(csv);
      expect(p.columns[1].type).toBe("number");
      expect(p.columns[1].nums).toEqual([-10, -5.5, -20, -30, -0.015]);
      // Category labels keep their original U+2212 typography untouched
      expect(p.columns[0].raw[0]).toBe("Revenue \u2212 Cost");
    });

    it("treats standalone U+2212 as missing and rejects double Unicode minus", () => {
      expect(isMissingValue("\u2212")).toBe(true);
      expect(cleanNumberString("\u2212\u2212500").cleaned).toBe("\u2212\u2212500");
    });
  });

  describe("3. Leading-dot decimals", () => {
    it("parses .312, -.25, $.99, .5%, (.25), .5e-2 and classifies column as number", () => {
      const csv = [
        "Player,AVG,Price,Rate",
        "A,.312,$.99,.5%",
        "B,.289,$.45,1.2%",
        "C,-.25,($.75),.5e-2%",
        "D,\u2212.15,$.10,.25%",
      ].join("\n");
      const p = parseCsv(csv);
      expect(p.columns[1].type).toBe("number");
      expect(p.columns[1].nums).toEqual([0.312, 0.289, -0.25, -0.15]);
      expect(p.columns[2].type).toBe("number");
      expect(p.columns[2].nums).toEqual([0.99, 0.45, -0.75, 0.1]);
      expect(p.columns[2].unit).toBe("$");
      expect(p.columns[3].type).toBe("number");
      expect(p.columns[3].nums).toEqual([0.5, 1.2, 0.005, 0.25]);
      expect(p.columns[3].unit).toBe("%");
    });

    it("rejects bare dots and malformed dot sequences", () => {
      for (const bad of [".", "..", "-.", "+.", ".1.2", ".,5"]) {
        expect(cleanNumberString(bad).cleaned).toBe(bad);
      }
    });
  });

  describe("4. CJK visual label width for horizontal bars", () => {
    const cjkLongCsv = [
      "門市,營收",
      "台北市信義區松仁路旗艦店,120",
      "新北市板橋區文化路直營店,95",
      "台中市西屯區市政路旗艦店,110",
      "高雄市左營區博愛路直營店,88",
      "桃園市中壢區中正路直營店,76",
      "台南市東區中華東路直營店,82",
    ].join("\n");

    it("switches 12-char CJK categories to horizontal bars and preserves all 6 labels in SVG", () => {
      const p = parseCsv(cjkLongCsv);
      const d = detectChart(p);
      expect(d.type).toBe("bar");
      const cfg = buildConfig(p, d, { width: 1200, height: 675 });
      expect(cfg.options?.indexAxis).toBe("y");

      for (const preset of [PRESETS[0], PRESETS[1]]) {
        const svg = renderSvgString(p, d, "門市營收", preset);
        const texts = svgTexts(svg);
        for (const label of p.columns[0].raw) {
          expect(texts).toContain(label);
        }
      }
    });

    it("keeps short CJK labels (<=4 bars of 2-3 chars) vertical", () => {
      const shortCjk = "區域,營收\n北部,120\n中部,95\n南部,110\n東部,88";
      const p = parseCsv(shortCjk);
      const d = detectChart(p);
      const cfg = buildConfig(p, d, { width: 1200, height: 675 });
      expect(cfg.options?.indexAxis).toBeUndefined();
    });
  });

  describe("5. Isolated non-null points on >12-row line charts", () => {
    it("gives isolated points a visible pointRadius across time, numeric-X, and categorical lines", () => {
      // Time-axis line: 15 rows, index 0 isolated (followed by N/A), index 7 isolated (surrounded by N/A),
      // index 14 isolated (preceded by N/A), indices 2-4 connected.
      const timeRows = ["Date,Val"];
      for (let i = 0; i < 15; i++) {
        const vals: Record<number, string> = {
          0: "25",
          1: "N/A",
          2: "30",
          3: "40",
          4: "35",
          5: "N/A",
          6: "N/A",
          7: "80",
          8: "N/A",
          9: "N/A",
          10: "50",
          11: "55",
          12: "60",
          13: "N/A",
          14: "90",
        };
        timeRows.push(`2025-01-${String(i + 1).padStart(2, "0")},${vals[i]}`);
      }
      const pTime = parseCsv(timeRows.join("\n"));
      const dTime = detectChart(pTime);
      const cfgTime = buildConfig(pTime, dTime, { width: 1200, height: 675 });
      const prTime = (cfgTime.data.datasets[0] as { pointRadius: number | number[] }).pointRadius;
      expect(Array.isArray(prTime)).toBe(true);
      const arr = prTime as number[];
      expect(arr[0]).toBeGreaterThan(0);
      expect(arr[7]).toBeGreaterThan(0);
      expect(arr[14]).toBeGreaterThan(0);
      expect(arr[2]).toBe(0);
      expect(arr[3]).toBe(0);
      expect(arr[4]).toBe(0);

      // Verify isolated point actually draws extra geometry in exported SVG vs. when it is N/A
      const svgWithPoint = renderSvgString(pTime, dTime, "Isolated", PRESETS[0]);
      const pNoIsolated = parseCsv(timeRows.join("\n").replace(",80", ",N/A"));
      const svgWithoutPoint = renderSvgString(pNoIsolated, detectChart(pNoIsolated), "Isolated", PRESETS[0]);
      const pathCount = (s: string) => (s.match(/<path\b/g) ?? []).length;
      expect(pathCount(svgWithPoint)).toBeGreaterThan(pathCount(svgWithoutPoint));

      // Continuous numeric-X forced line (>12 rows)
      const numRows = ["Dose,Resp"];
      for (let i = 0; i < 15; i++) {
        const y = i === 7 ? "80" : i >= 5 && i <= 9 ? "N/A" : String(10 + i);
        numRows.push(`${i + 1},${y}`);
      }
      const pNum = parseCsv(numRows.join("\n"));
      const cfgNum = buildConfig(pNum, detectChart(pNum, "line"), { width: 1200, height: 675 });
      const prNum = (cfgNum.data.datasets[0] as { pointRadius: number | number[] }).pointRadius;
      expect(Array.isArray(prNum)).toBe(true);
      expect((prNum as number[])[7]).toBeGreaterThan(0);
      expect((prNum as number[])[0]).toBe(0);

      // Categorical forced line (>12 rows)
      const catRows = ["Step,Score"];
      for (let i = 0; i < 15; i++) {
        const y = i === 7 ? "80" : i >= 5 && i <= 9 ? "N/A" : String(10 + i);
        catRows.push(`S${i + 1},${y}`);
      }
      const pCat = parseCsv(catRows.join("\n"));
      const cfgCat = buildConfig(pCat, detectChart(pCat, "line"), { width: 1200, height: 675 });
      const prCat = (cfgCat.data.datasets[0] as { pointRadius: number | number[] }).pointRadius;
      expect(Array.isArray(prCat)).toBe(true);
      expect((prCat as number[])[7]).toBeGreaterThan(0);
    });

    it("keeps scalar pointRadius: 0 when >12-row line has no isolated points", () => {
      const rows = ["Date,Val"];
      for (let i = 1; i <= 15; i++) rows.push(`2025-01-${String(i).padStart(2, "0")},${i * 10}`);
      const p = parseCsv(rows.join("\n"));
      const cfg = buildConfig(p, detectChart(p), { width: 1200, height: 675 });
      expect((cfg.data.datasets[0] as { pointRadius: unknown }).pointRadius).toBe(0);
    });
  });

  describe("6. Multi-year daily/weekly time-axis labels", () => {
    it("includes 4-digit years on multi-year weekly SVG ticks across presets", () => {
      const rows = ["Date,Visits"];
      const dt = new Date(2024, 0, 1);
      for (let i = 0; i < 104; i++) {
        const y = dt.getFullYear();
        const m = String(dt.getMonth() + 1).padStart(2, "0");
        const d = String(dt.getDate()).padStart(2, "0");
        rows.push(`${y}-${m}-${d},${100 + i}`);
        dt.setDate(dt.getDate() + 7);
      }
      const p = parseCsv(rows.join("\n"));
      const d = detectChart(p);
      for (const preset of [PRESETS[0], PRESETS[1]]) {
        const svg = renderSvgString(p, d, "Weekly Visits", preset);
        const texts = svgTexts(svg);
        expect(texts.some((t) => /\b2024\b/.test(t))).toBe(true);
        expect(texts.some((t) => /\b2025\b/.test(t))).toBe(true);
      }
    });

    it("keeps compact 'MMM d' without year for single-year weekly series", () => {
      const rows = ["Date,Visits"];
      const dt = new Date(2025, 0, 1);
      for (let i = 0; i < 20; i++) {
        const m = String(dt.getMonth() + 1).padStart(2, "0");
        const d = String(dt.getDate()).padStart(2, "0");
        rows.push(`2025-${m}-${d},${100 + i}`);
        dt.setDate(dt.getDate() + 7);
      }
      const p = parseCsv(rows.join("\n"));
      const d = detectChart(p);
      const svg = renderSvgString(p, d, "Weekly Visits", PRESETS[0]);
      const texts = svgTexts(svg);
      expect(texts.some((t) => /^[A-Z][a-z]{2} \d{1,2}$/.test(t))).toBe(true);
      expect(texts.some((t) => /\b2025\b/.test(t))).toBe(false);
    });
  });

  describe("7. Ragged 1-column row 0 header survival", () => {
    it("preserves both data rows for 'item\\nApples,30\\nPears,45' without promoting row 1 to header", () => {
      const p = parseCsv("item\nApples,30\nPears,45");
      expect(p.extractedTitle).toBeUndefined();
      expect(p.columns.map((c) => c.name)).toEqual(["item", "Column 2"]);
      expect(p.rowCount).toBe(2);
      expect(p.columns[0].raw).toEqual(["Apples", "Pears"]);
      expect(p.columns[1].nums).toEqual([30, 45]);
    });

    it("still extracts true single-line report titles and pivot year headers", () => {
      const report = parseCsv("Q3 Sales Report\nMonth,Revenue\nJan,100\nFeb,200");
      expect(report.extractedTitle).toBe("Q3 Sales Report");
      expect(report.columns.map((c) => c.name)).toEqual(["Month", "Revenue"]);
      expect(report.rowCount).toBe(2);

      const pivot = parseCsv("2025 Sales\nRegion,2023,2024,2025\nNorth,10,20,30\nSouth,15,25,35");
      expect(pivot.extractedTitle).toBe("2025 Sales");
      expect(pivot.columns.map((c) => c.name)).toEqual(["Region", "2023", "2024", "2025"]);
      expect(pivot.rowCount).toBe(2);
    });

    it("ignores stray trailing empty commas on body rows", () => {
      const p = parseCsv("Month,Sales\nJan,100,\nFeb,200");
      expect(p.columns.map((c) => c.name)).toEqual(["Month", "Sales"]);
      expect(p.rowCount).toBe(2);
    });
  });
});
