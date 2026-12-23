/**
 * Pure-TS multi-format tabular document extractors:
 * - JSON arrays of objects, wrapped datasets ({ data: [...] }), 2D arrays, and NDJSON (.jsonl)
 * - GitHub-Flavored Markdown tables (including ChatGPT / Notion / Obsidian prose + heading)
 * - SQL / CLI ASCII box tables (+---+---+)
 * - HTML <table> clipboard snippets (Wikipedia, Notion, Confluence, Google Docs, Word)
 *
 * Every extractor returns plain `rows: string[][]` (plus optional extractedTitle) so all
 * downstream type inference, number/date cleaning, CJK scaling, summary-row peeling, and
 * min-max downsampling remain 100% shared with CSV/TSV.
 */

export interface ExtractedTable {
  rows: string[][];
  extractedTitle?: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isPrimitive(v: unknown): v is string | number | boolean {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function objectsToRows(objs: Record<string, unknown>[]): string[][] | null {
  if (objs.length === 0) return null;
  // Collect keys in insertion order that carry at least one primitive value.
  const keyOrder: string[] = [];
  const hasPrimitive = new Set<string>();
  for (const obj of objs) {
    for (const [k, v] of Object.entries(obj)) {
      if (!keyOrder.includes(k)) keyOrder.push(k);
      if (isPrimitive(v)) hasPrimitive.add(k);
    }
  }
  const cols = keyOrder.filter((k) => hasPrimitive.has(k));
  if (cols.length === 0) return null;

  const rows: string[][] = [cols];
  for (const obj of objs) {
    rows.push(
      cols.map((k) => {
        const v = obj[k];
        if (v == null || !isPrimitive(v)) return "";
        return String(v);
      })
    );
  }
  return rows;
}

function array2dToRows(arr: unknown[][]): string[][] | null {
  if (arr.length < 2) return null;
  const rows = arr.map((r) => r.map((cell) => (cell == null ? "" : String(cell))));
  return rows.some((r) => r.length >= 2) ? rows : null;
}

const WRAPPER_KEYS = ["data", "rows", "items", "records", "results", "values", "series", "entries"];

/**
 * Parse JSON arrays of objects, wrapped datasets (`{ title, data: [...] }`), 2D arrays,
 * or NDJSON / JSONL (`{...}\n{...}`). Returns null when input is not tabular JSON.
 */
export function extractJsonTable(text: string): ExtractedTable | null {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (!trimmed || (trimmed[0] !== "[" && trimmed[0] !== "{")) return null;

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      if (parsed.length > 0 && parsed.every(isPlainObject)) {
        const rows = objectsToRows(parsed);
        return rows && rows.length >= 2 ? { rows } : null;
      }
      if (parsed.length >= 2 && parsed.every(Array.isArray)) {
        const rows = array2dToRows(parsed);
        return rows ? { rows } : null;
      }
      return null;
    }

    if (isPlainObject(parsed)) {
      const titleCandidate =
        typeof parsed.title === "string" && parsed.title.trim()
          ? parsed.title.trim()
          : typeof parsed.name === "string" && parsed.name.trim()
            ? parsed.name.trim()
            : undefined;

      const candidateKeys = [
        ...WRAPPER_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(parsed, k)),
        ...Object.keys(parsed).filter((k) => !WRAPPER_KEYS.includes(k)),
      ];
      for (const k of candidateKeys) {
        const val = parsed[k];
        if (!Array.isArray(val) || val.length === 0) continue;
        if (val.every(isPlainObject)) {
          const rows = objectsToRows(val);
          if (rows && rows.length >= 2) return { rows, extractedTitle: titleCandidate };
        } else if (val.length >= 2 && val.every(Array.isArray)) {
          const rows = array2dToRows(val);
          if (rows) return { rows, extractedTitle: titleCandidate };
        }
      }
      return null;
    }
  } catch {
    // Fall through to NDJSON check below.
  }

  // NDJSON / JSONL: multiple lines each containing a JSON object.
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2 || !lines.every((l) => l.startsWith("{") && l.endsWith("}"))) {
    return null;
  }
  const objs: Record<string, unknown>[] = [];
  for (const line of lines) {
    try {
      const v: unknown = JSON.parse(line);
      if (!isPlainObject(v)) return null;
      objs.push(v);
    } catch {
      return null;
    }
  }
  const rows = objectsToRows(objs);
  return rows && rows.length >= 2 ? { rows } : null;
}

const MD_SEPARATOR_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/;
const ASCII_BORDER_RE = /^\s*\+(?:[-=]+\+)+\s*$/;

function cleanMarkdownCell(raw: string): string {
  let t = raw.replace(/\\\|/g, "|").trim();
  // Strip outer Markdown emphasis / inline code (common in ChatGPT/Notion tables: **Total**, `$1,200`).
  for (let pass = 0; pass < 2; pass++) {
    if (
      (t.startsWith("**") && t.endsWith("**") && t.length > 4) ||
      (t.startsWith("__") && t.endsWith("__") && t.length > 4)
    ) {
      t = t.slice(2, -2).trim();
    } else if (
      (t.startsWith("`") && t.endsWith("`") && t.length > 2) ||
      (t.startsWith("*") && t.endsWith("*") && t.length > 2 && !t.slice(1, -1).includes("*"))
    ) {
      t = t.slice(1, -1).trim();
    } else {
      break;
    }
  }
  return t;
}

function splitPipeRow(line: string, cleanMd: boolean): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);

  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "|") {
      cur += "\\|";
      i++;
    } else if (s[i] === "|") {
      cells.push(cleanMd ? cleanMarkdownCell(cur) : cur.trim());
      cur = "";
    } else {
      cur += s[i];
    }
  }
  cells.push(cleanMd ? cleanMarkdownCell(cur) : cur.trim());
  return cells;
}

/**
 * Extract a GitHub-Flavored Markdown table or a SQL / CLI ASCII box table (`+---+---+`).
 * Tolerates surrounding prose in `.md` docs and adopts a preceding `# Heading` as title.
 */
export function extractMarkdownOrAsciiTable(text: string): ExtractedTable | null {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);

  // 1. SQL / CLI ASCII box table (+---+---+)
  const borderIndices: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (ASCII_BORDER_RE.test(lines[i])) borderIndices.push(i);
  }
  if (borderIndices.length >= 2) {
    const start = borderIndices[0];
    const end = borderIndices[borderIndices.length - 1];
    const rows: string[][] = [];
    for (let i = start; i <= end; i++) {
      const l = lines[i].trim();
      if (!l || ASCII_BORDER_RE.test(l)) continue;
      if (l.startsWith("|") && l.endsWith("|")) {
        const cells = splitPipeRow(l, false);
        if (cells.length >= 2) rows.push(cells);
      }
    }
    if (rows.length >= 2) return { rows };
  }

  // 2. GitHub-Flavored Markdown table (header + | --- | --- | + >= 1 body row)
  for (let i = 1; i < lines.length; i++) {
    if (!MD_SEPARATOR_RE.test(lines[i])) continue;
    const headerLine = lines[i - 1];
    if (!headerLine || !headerLine.includes("|")) continue;
    const headerCells = splitPipeRow(headerLine, true);
    if (headerCells.length < 2) continue;

    const bodyRows: string[][] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j].trim();
      if (!l || !l.includes("|")) break;
      if (MD_SEPARATOR_RE.test(l)) continue;
      const cells = splitPipeRow(l, true);
      if (cells.length >= 2) bodyRows.push(cells);
    }
    if (bodyRows.length === 0) continue;

    // Look back up to 4 lines for a Markdown heading above the table.
    let extractedTitle: string | undefined;
    for (let k = i - 2; k >= Math.max(0, i - 5); k--) {
      const prev = lines[k].trim();
      if (!prev) continue;
      const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(prev);
      if (heading) {
        extractedTitle = cleanMarkdownCell(heading[1]);
        break;
      }
    }

    return { rows: [headerCells, ...bodyRows], extractedTitle };
  }

  return null;
}

/**
 * Extract the largest HTML `<table>` from clipboard `text/html` using a detached DOMParser
 * (inert — scripts never execute). Handles copied tables from Wikipedia, Notion, Google Docs,
 * Confluence, and Word.
 */
export function extractHtmlTable(html: string): ExtractedTable | null {
  if (!html || !/<table[\s>]/i.test(html) || typeof DOMParser === "undefined") return null;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const tables = [...doc.querySelectorAll("table")];
  if (tables.length === 0) return null;

  let bestRows: string[][] | null = null;
  let bestTitle: string | undefined;
  let bestScore = 0;

  for (const table of tables) {
    const trs = [...table.querySelectorAll("tr")];
    const rows: string[][] = [];
    for (const tr of trs) {
      // Only direct cells of this row (avoid duplicating cells from nested layout tables).
      const cells = [...tr.children].filter(
        (el) => el.tagName === "TD" || el.tagName === "TH"
      );
      if (cells.length === 0) continue;
      const row: string[] = [];
      for (const cell of cells) {
        const text = (cell.textContent ?? "").replace(/\s+/g, " ").trim();
        const span = Math.min(50, Math.max(1, Number(cell.getAttribute("colspan") ?? "1") || 1));
        row.push(text);
        for (let s = 1; s < span; s++) row.push("");
      }
      if (row.some((c) => c !== "")) rows.push(row);
    }
    const maxCols = rows.reduce((m, r) => Math.max(m, r.length), 0);
    if (rows.length >= 2 && maxCols >= 2) {
      const score = rows.length * maxCols;
      if (score > bestScore) {
        bestScore = score;
        bestRows = rows;
        const cap = table.querySelector("caption")?.textContent?.replace(/\s+/g, " ").trim();
        bestTitle = cap || undefined;
      }
    }
  }

  return bestRows ? { rows: bestRows, extractedTitle: bestTitle } : null;
}
