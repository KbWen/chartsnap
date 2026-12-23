// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { isTabularPaste } from "../src/a11y";
import { decodeFileBytes, parseCsv, parseRows } from "../src/csv";
import { detectChart } from "../src/detect";
import { PRESETS, renderSvgString } from "../src/export";
import { extractHtmlTable, extractJsonTable, extractMarkdownOrAsciiTable } from "../src/ingest";
import { isZipBuffer, parseXlsxBuffer, XlsxError } from "../src/xlsx";

/**
 * Minimal ZIP builder for real-world .xlsx test fixtures.
 * Supports both STORE (method 0) and DEFLATE (method 8), plus optional data-descriptor mode
 * (local header compressedSize = 0, real size only in Central Directory) as Excel writes.
 */
function buildZip(
  files: Record<string, string>,
  opts: { deflate?: boolean; dataDescriptor?: boolean } = {}
): ArrayBuffer {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBytes = enc.encode(name);
    const rawBytes = enc.encode(content);
    const compBytes = opts.deflate ? new Uint8Array(deflateRawSync(rawBytes)) : rawBytes;
    const method = opts.deflate ? 8 : 0;

    // Local file header (30 bytes + name)
    const lh = new Uint8Array(30 + nameBytes.length);
    const lhv = new DataView(lh.buffer);
    lhv.setUint32(0, 0x04034b50, true);
    lhv.setUint16(4, 20, true);
    lhv.setUint16(6, opts.dataDescriptor ? 0x08 : 0, true);
    lhv.setUint16(8, method, true);
    lhv.setUint32(18, opts.dataDescriptor ? 0 : compBytes.length, true);
    lhv.setUint32(22, opts.dataDescriptor ? 0 : rawBytes.length, true);
    lhv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);

    // Optional 16-byte data descriptor after payload
    const dd = opts.dataDescriptor ? new Uint8Array(16) : new Uint8Array(0);
    if (opts.dataDescriptor) {
      const ddv = new DataView(dd.buffer);
      ddv.setUint32(0, 0x08074b50, true);
      ddv.setUint32(8, compBytes.length, true);
      ddv.setUint32(12, rawBytes.length, true);
    }

    // Central Directory header (46 bytes + name)
    const cd = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(cd.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, opts.dataDescriptor ? 0x08 : 0, true);
    cdv.setUint16(10, method, true);
    cdv.setUint32(20, compBytes.length, true);
    cdv.setUint32(24, rawBytes.length, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);

    localParts.push(lh, compBytes, dd);
    cdParts.push(cd);
    offset += lh.length + compBytes.length + dd.length;
  }

  const cdSize = cdParts.reduce((n, p) => n + p.length, 0);
  const eocd = new Uint8Array(22);
  const eocdv = new DataView(eocd.buffer);
  eocdv.setUint32(0, 0x06054b50, true);
  eocdv.setUint16(8, cdParts.length, true);
  eocdv.setUint16(10, cdParts.length, true);
  eocdv.setUint32(12, cdSize, true);
  eocdv.setUint32(16, offset, true);

  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of [...localParts, ...cdParts, eocd]) {
    out.set(part, at);
    at += part.length;
  }
  return out.buffer;
}

describe("v1.18 — universal zero-dependency document ingestion", () => {
  describe("1. Native .xlsx Excel workbook reader (DEFLATE, data descriptors, dates, percents, multi-sheet)", () => {
    function buildSampleXlsx(opts: { deflate?: boolean; dataDescriptor?: boolean } = {}) {
      // Serial 45658 = 2025-01-01, 45689 = 2025-02-01, 45717 = 2025-03-01 (1900 system)
      return buildZip(
        {
          "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8"?>
            <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
                      xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
              <sheets>
                <sheet name="HiddenMeta" sheetId="1" state="hidden" r:id="rId1"/>
                <sheet name="Q1 Metrics" sheetId="2" r:id="rId2"/>
                <sheet name="RawLog" sheetId="3" r:id="rId3"/>
              </sheets>
            </workbook>`,
          "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8"?>
            <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
              <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
              <Relationship Id="rId2" Target="worksheets/sheet2.xml"/>
              <Relationship Id="rId3" Target="worksheets/sheet3.xml"/>
            </Relationships>`,
          "xl/sharedStrings.xml": `<?xml version="1.0" encoding="UTF-8"?>
            <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
              <si><t>月份</t><rPh sb="0" eb="2"><t>げつぶん</t></rPh></si>
              <si><r><t>Gross </t></r><r><t>Margin</t></r></si>
              <si><t>Total</t></si>
            </sst>`,
          "xl/styles.xml": `<?xml version="1.0" encoding="UTF-8"?>
            <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
              <numFmts count="1">
                <numFmt numFmtId="164" formatCode="yyyy/mm/dd"/>
              </numFmts>
              <cellXfs count="3">
                <xf numFmtId="0"/>
                <xf numFmtId="164"/>
                <xf numFmtId="10"/>
              </cellXfs>
            </styleSheet>`,
          "xl/worksheets/sheet1.xml": `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>ignored</t></is></c></row></sheetData></worksheet>`,
          "xl/worksheets/sheet2.xml": `<?xml version="1.0" encoding="UTF-8"?>
            <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
              <sheetData>
                <row r="1">
                  <c r="A1" t="s"><v>0</v></c>
                  <c r="B1" t="s"><v>1</v></c>
                  <c r="C1" t="inlineStr"><is><t>Revenue</t></is></c>
                </row>
                <row r="2">
                  <c r="A2" s="1"><v>45658</v></c>
                  <c r="B2" s="2"><v>0.425</v></c>
                  <c r="C2"><v>12000</v></c>
                </row>
                <row r="3">
                  <c r="A3" s="1"><v>45689</v></c>
                  <c r="B3" s="2"><v>0.46</v></c>
                  <c r="C3"><v>15500</v></c>
                </row>
                <row r="4">
                  <c r="A4" s="1"><v>45717</v></c>
                  <c r="B4" s="2"><v>0.51</v></c>
                  <c r="C4"><v>18900</v></c>
                </row>
                <row r="5">
                  <c r="A5" t="s"><v>2</v></c>
                  <c r="C5"><v>46400</v></c>
                </row>
              </sheetData>
            </worksheet>`,
          "xl/worksheets/sheet3.xml": `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>`,
        },
        opts
      );
    }

    it("reads deflated .xlsx with data descriptors, skips hidden sheet & <rPh> furigana, converts dates & percents, and peels Total", async () => {
      const buf = buildSampleXlsx({ deflate: true, dataDescriptor: true });
      expect(isZipBuffer(buf)).toBe(true);

      const xlsx = await parseXlsxBuffer(buf);
      expect(xlsx.sheetName).toBe("Q1 Metrics");
      expect(xlsx.notes.some((n) => /3 sheets.*Q1 Metrics/.test(n))).toBe(true);

      const parsed = parseRows(xlsx.rows, { notes: xlsx.notes });
      const detection = detectChart(parsed);
      expect(detection.type).toBe("line");
      expect(detection.timeAxis).toBe(true);
      // Shared string 0 must be "月份" without furigana "げつぶん"
      expect(parsed.columns[0].name).toBe("月份");
      expect(parsed.columns[0].raw).toEqual(["2025-01-01", "2025-02-01", "2025-03-01"]);
      // Percentage format scaled x100 with "%" unit
      expect(parsed.columns[1].name).toBe("Gross Margin");
      expect(parsed.columns[1].unit).toBe("%");
      expect(parsed.columns[1].nums).toEqual([42.5, 46, 51]);
      // Revenue numbers intact and Total row peeled
      expect(parsed.columns[2].name).toBe("Revenue");
      expect(parsed.columns[2].nums).toEqual([12000, 15500, 18900]);
      expect(parsed.rowCount).toBe(3);

      // Exports clean valid SVG
      const svg = renderSvgString(parsed, detection, "Q1 Metrics", PRESETS[0]);
      expect(svg).toContain("<svg");
      expect(svg).toContain("Jan 2025");
    });

    it("rejects non-Excel ZIP archives with an actionable XlsxError", async () => {
      const nonExcelZip = buildZip({ "hello.txt": "not a workbook" }, { deflate: true });
      await expect(parseXlsxBuffer(nonExcelZip)).rejects.toThrow(XlsxError);
    });
  });

  describe("2. Markdown tables & SQL/ASCII box tables", () => {
    it("extracts ChatGPT/Notion Markdown tables with headings, **bold** cells, and **Total** peeling", () => {
      const md = [
        "# Q1 Revenue Breakdown",
        "",
        "Here are the quarterly numbers:",
        "",
        "| Month | Revenue | Expenses |",
        "| --- | ---: | ---: |",
        "| `2025-01` | **$12,000** | $8,000 |",
        "| `2025-02` | **$13,500** | $8,200 |",
        "| `2025-03` | **$15,000** | $9,100 |",
        "| **Total** | **$40,500** | **$25,300** |",
      ].join("\n");

      expect(isTabularPaste(md)).toBe(true);
      const parsed = parseCsv(md);
      const det = detectChart(parsed);
      expect(parsed.extractedTitle).toBe("Q1 Revenue Breakdown");
      expect(det.type).toBe("line");
      expect(det.timeAxis).toBe(true);
      expect(parsed.rowCount).toBe(3);
      expect(parsed.columns[1].unit).toBe("$");
      expect(parsed.columns[1].nums).toEqual([12000, 13500, 15000]);
    });

    it("extracts SQL / CLI ASCII box tables (+---+---+) without failing", () => {
      const sql = [
        "+--------+-------+",
        "| fruit  | votes |",
        "+--------+-------+",
        "| Apples |    30 |",
        "| Pears  |    45 |",
        "| Grapes |    27 |",
        "+--------+-------+",
      ].join("\n");

      expect(isTabularPaste(sql)).toBe(true);
      const parsed = parseCsv(sql);
      const det = detectChart(parsed);
      expect(det.type).toBe("bar");
      expect(parsed.columns[0].raw).toEqual(["Apples", "Pears", "Grapes"]);
      expect(parsed.columns[1].nums).toEqual([30, 45, 27]);
    });

    it("does not false-trigger on ordinary prose containing a single pipe", () => {
      expect(extractMarkdownOrAsciiTable("Option A | Option B\nJust a note")).toBeNull();
    });
  });

  describe("3. JSON arrays, wrapped datasets, 2D arrays & NDJSON", () => {
    it("parses minified JSON array of objects, wrapped { title, data }, 2D arrays, and NDJSON", () => {
      const arrJson =
        '[{"month":"2025-01","revenue":12000,"expenses":8000},{"month":"2025-02","revenue":13500,"expenses":8200}]';
      expect(isTabularPaste(arrJson)).toBe(true);
      const p1 = parseCsv(arrJson);
      expect(detectChart(p1).type).toBe("line");
      expect(p1.columns[1].nums).toEqual([12000, 13500]);

      const wrapped = JSON.stringify({
        title: "API Latency",
        data: [
          { region: "US", ms: 42 },
          { region: "EU", ms: 68 },
          { region: "APAC", ms: 95 },
        ],
      });
      const p2 = parseCsv(wrapped);
      expect(p2.extractedTitle).toBe("API Latency");
      expect(detectChart(p2).type).toBe("bar");
      expect(p2.columns[1].nums).toEqual([42, 68, 95]);

      const ndjson = '{"item":"A","val":10}\n{"item":"B","val":25}\n{"item":"C","val":18}';
      const p3 = parseCsv(ndjson);
      expect(detectChart(p3).type).toBe("bar");
      expect(p3.columns[1].nums).toEqual([10, 25, 18]);

      const arr2d = '[["Fruit","Votes"],["Apples",30],["Pears",45]]';
      const p4 = parseCsv(arr2d);
      expect(p4.columns[1].nums).toEqual([30, 45]);
    });

    it("rejects non-tabular JSON cleanly", () => {
      expect(extractJsonTable("[1, 2, 3]")).toBeNull();
      expect(extractJsonTable("{broken")).toBeNull();
      expect(extractJsonTable('{"hello":"world"}')).toBeNull();
    });
  });

  describe("4. HTML <table> clipboard extractor", () => {
    it("extracts table rows & caption safely from HTML clipboard while neutralizing scripts", () => {
      const html = `
        <html><body>
          <script>window.__xss = true;</script>
          <table>
            <caption>Quarterly Users</caption>
            <thead><tr><th>Quarter</th><th>Users</th></tr></thead>
            <tbody>
              <tr><td>2025-Q1</td><td>1,200</td></tr>
              <tr><td>2025-Q2</td><td>1,850</td></tr>
            </tbody>
          </table>
        </body></html>
      `;
      const extracted = extractHtmlTable(html);
      expect(extracted).not.toBeNull();
      expect(extracted!.extractedTitle).toBe("Quarterly Users");
      const parsed = parseRows(extracted!.rows, { extractedTitle: extracted!.extractedTitle });
      const det = detectChart(parsed);
      expect(det.type).toBe("line");
      expect(det.quarterAxis).toBe(true);
      expect(parsed.columns[1].nums).toEqual([1200, 1850]);
    });
  });

  describe("5. Excel sep=;, # comment headers, multi-line preambles & UTF-16LE/BE BOM", () => {
    it("strips Excel sep=; directive without using 'sep=' as the chart title", () => {
      const csv = "sep=;\nMonth;Revenue\n2025-01;1200\n2025-02;1500\n2025-03;1800";
      const parsed = parseCsv(csv);
      expect(parsed.extractedTitle).toBeUndefined();
      expect(parsed.columns.map((c) => c.name)).toEqual(["Month", "Revenue"]);
      expect(parsed.columns[1].nums).toEqual([1200, 1500, 1800]);
    });

    it("strips leading # comment lines while preserving #,name,val CSV headers", () => {
      const ga = "# Exported from Analytics\n# Date range: Q1 2025\ndate,visits\n2025-01-01,100\n2025-02-01,150";
      const pGa = parseCsv(ga);
      expect(detectChart(pGa).type).toBe("line");
      expect(pGa.columns[1].nums).toEqual([100, 150]);

      const rankCsv = "#,team,score\n1,Alpha,90\n2,Beta,85";
      const pRank = parseCsv(rankCsv);
      expect(pRank.columns[0].name).toBe("#");
      expect(pRank.rowCount).toBe(2);
    });

    it("skips multi-line single-column Excel report preambles and adopts line 0 as title", () => {
      const report = [
        "Q1 Sales Report",
        "Generated: 2025-04-01",
        "Currency: USD",
        "",
        "Month,Revenue,Profit",
        "2025-01,1000,200",
        "2025-02,1200,260",
        "2025-03,1500,340",
      ].join("\n");
      const parsed = parseCsv(report);
      expect(parsed.extractedTitle).toBe("Q1 Sales Report");
      expect(detectChart(parsed).type).toBe("line");
      expect(parsed.columns.map((c) => c.name)).toEqual(["Month", "Revenue", "Profit"]);
      expect(parsed.rowCount).toBe(3);
    });

    it("decodes UTF-16LE and UTF-16BE BOM text files natively without mojibake", () => {
      const src = "月份\t營收\n2025-01\t100\n2025-02\t200\n";
      const le = new Uint8Array(2 + src.length * 2);
      le[0] = 0xff;
      le[1] = 0xfe;
      for (let i = 0; i < src.length; i++) {
        const code = src.charCodeAt(i);
        le[2 + i * 2] = code & 0xff;
        le[3 + i * 2] = code >> 8;
      }
      const resLe = decodeFileBytes(le.buffer);
      expect(resLe.looksNonUtf8).toBe(false);
      const parsedLe = parseCsv(resLe.text);
      expect(parsedLe.columns[0].name).toBe("月份");
      expect(parsedLe.columns[1].name).toBe("營收");
      expect(parsedLe.columns[1].nums).toEqual([100, 200]);

      const be = new Uint8Array(2 + src.length * 2);
      be[0] = 0xfe;
      be[1] = 0xff;
      for (let i = 0; i < src.length; i++) {
        const code = src.charCodeAt(i);
        be[2 + i * 2] = code >> 8;
        be[3 + i * 2] = code & 0xff;
      }
      const resBe = decodeFileBytes(be.buffer);
      expect(resBe.looksNonUtf8).toBe(false);
      expect(parseCsv(resBe.text).columns[0].name).toBe("月份");
    });
  });

  describe("6. End-to-end UI integration: real .xlsx file upload & HTML table clipboard paste", () => {
    it("loads a real .xlsx file through main.ts and pastes an HTML table via document paste", async () => {
      const html = readFileSync(resolve(__dirname, "../index.html"), "utf-8");
      document.documentElement.innerHTML = html;

      vi.resetModules();
      await import("../src/main");

      const cs = (
        window as Window & {
          __cs?: { loadFile(f: File): void; state(): { title: string; parsed: { rowCount: number } } | null };
        }
      ).__cs;

      const xlsxBuf = buildZip(
        {
          "xl/workbook.xml": `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>`,
          "xl/_rels/workbook.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
          "xl/worksheets/sheet1.xml": `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="B1" t="inlineStr"><is><t>Count</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Cats</t></is></c><c r="B2"><v>14</v></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>Dogs</t></is></c><c r="B3"><v>22</v></c></row></sheetData></worksheet>`,
        },
        { deflate: true }
      );
      const file = new File([xlsxBuf], "pet-survey.xlsx", {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      });
      cs?.loadFile(file);

      await vi.waitFor(() => {
        expect(cs?.state()?.title).toBe("pet-survey");
      });
      expect(cs?.state()?.parsed.rowCount).toBe(2);

      // Global paste with HTML table only (no plain text tabular data)
      const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as Event & {
        clipboardData?: { getData(type: string): string };
      };
      pasteEvent.clipboardData = {
        getData: (type: string) =>
          type === "text/html"
            ? "<table><caption>Web Stats</caption><tr><th>Day</th><th>Hits</th></tr><tr><td>Mon</td><td>120</td></tr><tr><td>Tue</td><td>180</td></tr></table>"
            : "Mon 120 Tue 180",
      };
      document.dispatchEvent(pasteEvent);

      expect(cs?.state()?.title).toBe("Web Stats");
      expect(cs?.state()?.parsed.rowCount).toBe(2);
    });
  });
});
