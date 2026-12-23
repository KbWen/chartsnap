/**
 * Zero-dependency, 100% browser-local Excel (.xlsx) workbook reader.
 *
 * Uses ZIP Central Directory parsing + native Web Streams DecompressionStream("deflate-raw")
 * + DOMParser. Only decompresses the XML entries needed to read the first visible worksheet
 * (workbook, rels, sharedStrings, styles, sheet1), ignoring media/drawings and guarding
 * against zip bombs.
 */

const MAX_ZIP_ENTRIES = 2000;
const MAX_ENTRY_BYTES = 50 * 1024 * 1024; // 50 MB per XML entry

export class XlsxError extends Error {}

export interface XlsxResult {
  rows: string[][];
  notes: string[];
  sheetName?: string;
}

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

/** True when the buffer starts with a ZIP local header or empty-archive EOCD signature. */
export function isZipBuffer(buffer: ArrayBuffer): boolean {
  const b = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 4));
  return (
    b.length >= 4 &&
    b[0] === 0x50 &&
    b[1] === 0x4b &&
    (b[2] === 0x03 || b[2] === 0x05) &&
    (b[3] === 0x04 || b[3] === 0x06)
  );
}

/**
 * Parse ZIP Central Directory entries from an ArrayBuffer.
 * Reading the Central Directory (rather than walking local headers) handles Excel/LibreOffice
 * archives written with data descriptors where local header compressedSize is 0.
 */
function readZipEntries(buffer: ArrayBuffer): Map<string, ZipEntry> {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const len = bytes.length;
  if (len < 22) {
    throw new XlsxError(
      "That file isn't a valid Excel (.xlsx) workbook — save or export it as .xlsx or CSV."
    );
  }

  // Locate End of Central Directory (PK\x05\x06) scanning backwards within max comment length (64 KiB).
  const minPos = Math.max(0, len - 65557);
  let eocd = -1;
  for (let i = len - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen === len) {
        eocd = i;
        break;
      }
    }
  }
  if (eocd < 0) {
    throw new XlsxError(
      "That file isn't a valid Excel (.xlsx) workbook — save or export it as .xlsx or CSV."
    );
  }

  const entryCount = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new XlsxError("That archive has too many entries to inspect safely — export as CSV.");
  }
  if (cdOffset + cdSize > len) {
    throw new XlsxError("That .xlsx archive appears truncated or corrupted.");
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const entries = new Map<string, ZipEntry>();
  let pos = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > len || view.getUint32(pos, true) !== 0x02014b50) break;
    const method = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);
    const rawName = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    const normName = rawName.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
    entries.set(normName, {
      name: normName,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function inflateRawBounded(compressed: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "function") {
    throw new XlsxError(
      "This browser cannot decompress .xlsx files natively — please export as CSV."
    );
  }
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const writeDone = writer
    .write(copy)
    .then(() => writer.close())
    .catch(() => undefined);
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new XlsxError("Worksheet XML exceeds the 50 MB safety limit — export as CSV.");
        }
        chunks.push(value);
      }
    }
    await writeDone;
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

async function readEntryText(buffer: ArrayBuffer, entry: ZipEntry): Promise<string> {
  if (entry.uncompressedSize > MAX_ENTRY_BYTES) {
    throw new XlsxError("Worksheet XML exceeds the 50 MB safety limit — export as CSV.");
  }
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const off = entry.localHeaderOffset;
  if (off + 30 > bytes.length || view.getUint32(off, true) !== 0x04034b50) {
    throw new XlsxError("Corrupted .xlsx entry header.");
  }
  const nameLen = view.getUint16(off + 26, true);
  const extraLen = view.getUint16(off + 28, true);
  const dataStart = off + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.length) {
    throw new XlsxError("Truncated .xlsx entry payload.");
  }
  const payload = bytes.subarray(dataStart, dataEnd);
  let raw: Uint8Array;
  if (entry.method === 0) {
    raw = payload;
  } else if (entry.method === 8) {
    raw = await inflateRawBounded(payload, MAX_ENTRY_BYTES);
  } else {
    throw new XlsxError(`Unsupported ZIP compression method (${entry.method}) in .xlsx file.`);
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(raw);
}

function parseXml(xml: string): Document {
  if (typeof DOMParser === "undefined") {
    throw new XlsxError("XML parser unavailable in this environment.");
  }
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.querySelector("parsererror")) {
    throw new XlsxError("Malformed XML inside .xlsx workbook.");
  }
  return doc;
}

function elementsByLocalName(root: Document | Element, local: string): Element[] {
  const out: Element[] = [];
  const nodes = root.getElementsByTagName("*");
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    if (el.localName === local || el.tagName.replace(/^[^:]+:/, "") === local) {
      out.push(el);
    }
  }
  return out;
}

/** Convert Excel column letters (e.g. "A" -> 0, "Z" -> 25, "AA" -> 26). */
function colRefToIndex(ref: string): number {
  const letters = /^[A-Za-z]+/.exec(ref)?.[0]?.toUpperCase();
  if (!letters) return -1;
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

/** Extract shared strings while explicitly ignoring phonetic furigana (<rPh>) runs. */
function parseSharedStrings(xml: string): string[] {
  const doc = parseXml(xml);
  const items = elementsByLocalName(doc, "si");
  return items.map((si) => {
    let text = "";
    const walk = (node: Element) => {
      for (let i = 0; i < node.children.length; i++) {
        const ch = node.children[i];
        const local = ch.localName || ch.tagName.replace(/^[^:]+:/, "");
        if (local === "rPh" || local === "phoneticPr") continue;
        if (local === "t") text += ch.textContent ?? "";
        else walk(ch);
      }
    };
    walk(si);
    return text;
  });
}

type CellStyleKind = "date" | "percent" | "other";

const BUILTIN_DATE_FMTS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 50, 51, 52, 53, 54,
  55, 56, 57, 58,
]);
const BUILTIN_PERCENT_FMTS = new Set([9, 10]);

function classifyFormatCode(code: string): CellStyleKind {
  // Strip quoted strings, bracketed color/locale tokens, and escaped characters.
  const cleaned = code
    .replace(/"[^"]*"/g, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\\./g, "");
  if (cleaned.includes("%")) return "percent";
  if (/[ymd]/i.test(cleaned)) return "date";
  return "other";
}

function parseStyles(xml: string): CellStyleKind[] {
  const doc = parseXml(xml);
  const customFmts = new Map<number, string>();
  for (const nf of elementsByLocalName(doc, "numFmt")) {
    const id = Number(nf.getAttribute("numFmtId"));
    const code = nf.getAttribute("formatCode") ?? "";
    if (Number.isFinite(id)) customFmts.set(id, code);
  }
  const cellXfs = elementsByLocalName(doc, "cellXfs")[0];
  if (!cellXfs) return [];
  const xfs = elementsByLocalName(cellXfs, "xf");
  return xfs.map((xf) => {
    const numFmtId = Number(xf.getAttribute("numFmtId") ?? "0");
    if (BUILTIN_DATE_FMTS.has(numFmtId)) return "date";
    if (BUILTIN_PERCENT_FMTS.has(numFmtId)) return "percent";
    const code = customFmts.get(numFmtId);
    return code ? classifyFormatCode(code) : "other";
  });
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Format an Excel numeric date serial (1900 or 1904 system) into an unambiguous ISO string. */
function excelSerialToIso(serial: number, date1904: boolean): string {
  if (!Number.isFinite(serial) || serial < 0 || serial >= 2958466) return String(serial);
  let baseUtc: number;
  if (date1904) {
    baseUtc = Date.UTC(1904, 0, 1);
  } else {
    // 1900 date system: Lotus 1-2-3 erroneously treated 1900 as a leap year (serial 60 = Feb 29).
    // For serial >= 61, epoch is 1899-12-30; for serial 1..59, epoch is 1899-12-31.
    baseUtc = serial >= 60 ? Date.UTC(1899, 11, 30) : Date.UTC(1899, 11, 31);
  }
  const ms = baseUtc + Math.round(serial * 86_400_000);
  const d = new Date(ms);
  const dateStr = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  const hh = d.getUTCHours();
  const mm = d.getUTCMinutes();
  const ss = d.getUTCSeconds();
  if (hh === 0 && mm === 0 && ss === 0) return dateStr;
  return `${dateStr} ${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
}

function resolveSheetPath(
  workbookXml: string,
  relsXml: string | null,
  entries: Map<string, ZipEntry>
): { path: string; sheetName: string; totalSheets: number; date1904: boolean } {
  const wbDoc = parseXml(workbookXml);
  const wbPr = elementsByLocalName(wbDoc, "workbookPr")[0];
  const date1904 = wbPr?.getAttribute("date1904") === "1" || wbPr?.getAttribute("date1904") === "true";

  const sheets = elementsByLocalName(wbDoc, "sheet");
  const totalSheets = sheets.length;
  const targetSheet =
    sheets.find((s) => {
      const st = s.getAttribute("state");
      return st !== "hidden" && st !== "veryHidden";
    }) ?? sheets[0];

  const sheetName = targetSheet?.getAttribute("name") ?? "Sheet1";
  const relId =
    targetSheet?.getAttribute("r:id") ??
    targetSheet?.getAttributeNS(
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
      "id"
    );

  if (relsXml && relId) {
    const relsDoc = parseXml(relsXml);
    for (const rel of elementsByLocalName(relsDoc, "Relationship")) {
      if (rel.getAttribute("Id") === relId) {
        const target = (rel.getAttribute("Target") ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
        const resolved = target.toLowerCase().startsWith("xl/")
          ? target.toLowerCase()
          : `xl/${target.replace(/^\.\//, "")}`.toLowerCase();
        if (entries.has(resolved)) {
          return { path: resolved, sheetName, totalSheets, date1904 };
        }
      }
    }
  }

  // Fallback to first worksheet entry if rels were omitted or non-standard.
  const fallback =
    entries.get("xl/worksheets/sheet1.xml")?.name ??
    [...entries.keys()].find((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k));
  if (!fallback) {
    throw new XlsxError("No worksheet found inside that .xlsx file.");
  }
  return { path: fallback, sheetName, totalSheets: Math.max(1, totalSheets), date1904 };
}

function parseWorksheet(
  xml: string,
  sharedStrings: string[],
  styles: CellStyleKind[],
  date1904: boolean
): string[][] {
  const doc = parseXml(xml);
  const sheetData = elementsByLocalName(doc, "sheetData")[0];
  if (!sheetData) return [];

  const rowEls = elementsByLocalName(sheetData, "row");
  const rows: string[][] = [];

  for (const rowEl of rowEls) {
    const cellEls = elementsByLocalName(rowEl, "c");
    const row: string[] = [];
    let nextCol = 0;

    for (const c of cellEls) {
      const ref = c.getAttribute("r") ?? "";
      const colIdx = ref ? colRefToIndex(ref) : nextCol;
      if (colIdx < 0) continue;
      nextCol = colIdx + 1;

      const t = c.getAttribute("t") ?? "";
      const sIdx = Number(c.getAttribute("s") ?? "-1");
      const styleKind: CellStyleKind = sIdx >= 0 && sIdx < styles.length ? styles[sIdx] : "other";

      let value = "";
      if (t === "s") {
        const vEl = elementsByLocalName(c, "v")[0];
        const idx = Number(vEl?.textContent ?? "");
        value = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : "";
      } else if (t === "inlineStr") {
        const ts = elementsByLocalName(c, "t");
        value = ts.map((el) => el.textContent ?? "").join("");
      } else if (t === "b") {
        const vEl = elementsByLocalName(c, "v")[0];
        value = vEl?.textContent === "1" ? "TRUE" : "FALSE";
      } else if (t === "str" || t === "e") {
        const vEl = elementsByLocalName(c, "v")[0];
        value = vEl?.textContent ?? "";
      } else {
        // Numeric (default) or formula cached value
        const vEl = elementsByLocalName(c, "v")[0];
        const rawText = (vEl?.textContent ?? "").trim();
        if (rawText !== "") {
          const num = Number(rawText);
          if (Number.isFinite(num) && styleKind === "date") {
            value = excelSerialToIso(num, date1904);
          } else if (Number.isFinite(num) && styleKind === "percent") {
            value = `${Number((num * 100).toPrecision(12))}%`;
          } else {
            value = rawText;
          }
        }
      }

      while (row.length <= colIdx) row.push("");
      row[colIdx] = value;
    }

    if (row.some((cell) => cell.trim() !== "")) {
      rows.push(row);
    }
  }

  return rows;
}

/**
 * Parse an `.xlsx` workbook ArrayBuffer into a 2D array of cell strings plus any
 * multi-sheet notes. Rejects non-Excel ZIP archives cleanly.
 */
export async function parseXlsxBuffer(buffer: ArrayBuffer): Promise<XlsxResult> {
  const entries = readZipEntries(buffer);
  const wbEntry = entries.get("xl/workbook.xml");
  if (!wbEntry) {
    throw new XlsxError(
      "That ZIP archive doesn't contain an Excel workbook (.xlsx) — drop a .xlsx, .csv, .tsv, .json, or .md file."
    );
  }

  const workbookXml = await readEntryText(buffer, wbEntry);
  const relsEntry = entries.get("xl/_rels/workbook.xml.rels");
  const relsXml = relsEntry ? await readEntryText(buffer, relsEntry) : null;

  const { path, sheetName, totalSheets, date1904 } = resolveSheetPath(workbookXml, relsXml, entries);
  const sheetEntry = entries.get(path);
  if (!sheetEntry) {
    throw new XlsxError("Could not locate the first worksheet in that .xlsx workbook.");
  }

  const ssEntry = entries.get("xl/sharedstrings.xml");
  const stylesEntry = entries.get("xl/styles.xml");

  const [sheetXml, ssXml, stylesXml] = await Promise.all([
    readEntryText(buffer, sheetEntry),
    ssEntry ? readEntryText(buffer, ssEntry) : Promise.resolve(null),
    stylesEntry ? readEntryText(buffer, stylesEntry) : Promise.resolve(null),
  ]);

  const sharedStrings = ssXml ? parseSharedStrings(ssXml) : [];
  const styles = stylesXml ? parseStyles(stylesXml) : [];
  const rows = parseWorksheet(sheetXml, sharedStrings, styles, date1904);

  if (rows.length < 2) {
    throw new XlsxError("Need a header row plus at least one data row in the Excel sheet.");
  }

  const notes: string[] = [];
  if (totalSheets > 1) {
    notes.push(`Workbook has ${totalSheets} sheets — showing first sheet “${sheetName}”.`);
  }

  return { rows, notes, sheetName };
}
