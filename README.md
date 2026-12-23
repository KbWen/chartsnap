# chartsnap

Turn a CSV into a chart you can post, without uploading it anywhere.

Drop a CSV, Excel (`.xlsx`), TSV, JSON, or Markdown table — chartsnap guesses a chart from your columns, and you download a PNG, animated GIF, or SVG
sized for slides, social media, or an A4 page — or copy the PNG straight to your clipboard.
It all runs in the browser, so your data never touches a server.

**Live:** https://kbwen.github.io/chartsnap/

![A chartsnap line chart of weekly commits with a two-week gap, deep green line on a warm background](docs/hero.png)

## Why it exists

You've got a small spreadsheet and want one good-looking chart for a post or a doc.
The usual options are all a bit annoying: Excel looks like Excel, Datawrapper and
Flourish want a login and put SVG behind a paywall, RAWGraphs makes you map every axis
by hand, and pasting company numbers into a chatbot means they've left your laptop.

chartsnap keeps it local and boring: drop, chart, download. Nothing uploads, it works
offline once loaded, and the same CSV gives you the same chart every time on your machine.
SVG export is free.

## Try it

Open the [live version](https://kbwen.github.io/chartsnap/), or run it locally:

```bash
npm install
npm run dev
```

No CSV to hand? There are sample buttons on the page.

![Loading a CSV in chartsnap and switching between line, bar, and scatter](docs/demo.gif)

## How it picks a chart

It looks at what's in each column:

| Your data                          | Chart        |
| ---------------------------------- | ------------ |
| a date or quarter column           | line         |
| 4-digit years under a `year` header | line, by year |
| text categories + numbers          | bar (horizontal if labels are long or numerous) |
| two or more number columns         | scatter (or line with continuous numeric X-axis) |
| a single number column             | bar, by row  |

Extra number columns become extra series, up to six — if any don't fit, the chart says
which. When category labels are long or numerous, chartsnap automatically renders horizontal
bars so category names stay readable and are never drawn anonymously without labels.
Guessed wrong? There's a line / bar / scatter switch under the chart, an optional
`as-is` / `high → low` order toggle on categorical bars, and an inline title field so you
can tweak the chart title before downloading or copying. If you switch a two-number scatter
plot to `line`, it keeps a continuous numeric X-axis with proportional spacing rather than
flattening values onto arbitrary discrete categories.

### Curated business themes

Visual themes give your chart the right tone for where it's being shared — designed without synthetic gradients, glowing neons, or AI design clichés:

![Curated business themes: Editorial, Corporate Slate, and Nordic Minimal](docs/themes-preview.png)

- **Editorial** (default) — warm paper background (`#fffdf8`) with deep pine lead (`#155e4c`) and warm ochre accents. Quiet authority and thoughtful editorial reporting, inspired by *The Financial Times* and *The Economist*.
- **Corporate Slate** — crisp pure white (`#ffffff`) with classic navy lead (`#0f4c81`) and balanced slate tones. Confident, clean presentation tailored for boardrooms, investor memos, and executive decks.
- **Nordic Minimal** — cool stone background (`#fafaf9`) with pitch charcoal lead (`#18181b`) and graphite rules. Restrained modern precision, tuned to match tools like Linear and contemporary technical analytics.
- **Obsidian Dark** — warm charcoal dark paper (`#171614`) with luminous jade lead (`#34ad8a`) and warm ivory ink (`#f3efe6`). Built for dark slide decks and dark-mode social feeds without harsh neon glare.
- **Accent swatches & peak highlight** — pick from 6 contrast-safe lead accents (auto-adapted for light and dark themes), or toggle `highlight peak` on single-series bar charts to spotlight the top bar while softening the rest.

Every theme palette is mathematically verified:
- **WCAG 1.4.11 graphical contrast** $\ge 3:1$ against its canvas background across rounding boundaries.
- **Color vision deficiency (CVD) safety**: Machado 2009 simulation guarantees pairwise $\Delta E00 \ge 15.0$ for protanopia and deuteranopia, and $\Delta E00 \ge 9.0$ for tritanopia (~4× JND).

### Export presets

Pick a size and download, or copy straight to your clipboard in one click. PNG, animated GIF, and SVG — all free, no watermark, saved with descriptive slugified filenames based on your chart title or source file. SVG exports declare responsive `viewBox` coordinates for lossless scaling in Figma, Keynote, Illustrator, and responsive web layouts; animated GIF exports encode silky 50 fps spring-physics animations (kinetic line tracer dot + halo, staggered elastic bar wave, spring scatter float-in + 2.0s hold) natively in the browser with zero backend.

- **Slide 16:9** — 1920 × 1080 (presentations, Keynote, PowerPoint, Google Slides)
- **Twitter card** — 1200 × 675
- **Instagram post** — 1080 × 1080
- **Instagram story** — 1080 × 1920
- **A4 print** — 3508 × 2480 (300 DPI, landscape)

- **1-click Copy PNG**: copies the rendered chart directly to your clipboard for instant pasting into Slack, Notion, docs, or slide decks without file-picker detours.

## What it handles

Messy real-world spreadsheet exports:
- **Currencies, percentages, and accounting numbers**: `$`, `€`, `£`, `¥`, `NT$`, `HK$`, `S$`, `₩`, `₹`, and `%` are stripped cleanly so numbers parse as numbers, while units are preserved on the series label. Accounting negatives in parentheses like `(500)` parse as negative numbers (`-500`), Excel accounting zeros (`$ -`, `NT$ -`, `- €`) parse as `0`, Unicode minus (`−10`) and leading-dot decimals (`.312`, `$.99`) parse natively.
- **CJK magnitude normalization**: columns mixing `億元`, `萬元`, `千元`, or `元` (and bare `億`/`萬`/`千`) are scaled to the column's dominant unit, so mixed magnitudes chart on an honest shared scale without 10,000× distortion.
- **Excel title rows & summary footers**: a single-cell title row across row 1 is extracted as the chart's title rather than choking column detection. Trailing summary rows (`Total`, `合計`, `Grand Total`, `Average`) are excluded so totals never double-count the series or dwarf the data.
- **Numbers**: quoted commas, US and European numbers (`1,234.56` and `1.234,56`, decided per column), plus space/NBSP (`1 234,50`) and Swiss apostrophe (`1'234.50`) thousands grouping.
- **Dates**: `2025-01-05`, `2025.01.05` (year-first dot dates), `2025-01`, `2025/01`, `2025/01/05`, CJK dates (`2025年1月`, `2025年1月5日`), quarters (`2025-Q1`, `2025 Q1`, `Q1 2025`), `2025-01-01T09:30:00Z` (and with an offset), `2025-01-01 09:30`, `March 2025`, `5 January 2025`, `Jan 5, 2025`, and 4-digit years under a `year` header. Bare calendar dates mean the same day in every timezone; multi-day sub-daily series include dates on ticks.
- **Excel `.xlsx` workbooks & multi-format docs**: drop `.xlsx` workbooks directly (read natively in-browser with zero extra dependencies — handles dates, `%` formats, shared strings, and multi-sheet notes), paste or drop **Markdown tables** (ChatGPT / Notion / GitHub / Obsidian), **JSON / NDJSON** arrays, **SQL/ASCII box tables**, or copy an **HTML `<table>`** straight from any webpage or doc.
- **Excel report preambles, `sep=;` & `#` comments**: strips Excel `sep=;` directives, leading `#` comment lines (GA, Prometheus), and multi-line single-column report headers automatically while adopting the first line as your chart title.
- **Long titles & labels**: long chart titles and long horizontal bar labels wrap cleanly onto multiple lines (capped at 3 lines so extreme text never crushes the chart).
- **UTF-16 Unicode Text**: Excel "Unicode Text" (UTF-16LE / UTF-16BE BOM) decodes cleanly without mojibake.
- **Blank cells & large files**: blank cells are drawn as gaps; files over 1,000 rows are min-max downsampled after full-dataset classification to preserve peaks, lows, and number/unit format detection, with an explanatory note.
- **Encoding fallbacks**: Big5 or Latin-1 exports still chart, with an honest note explaining why labels came out as `�` and to re-save as UTF-8. It won't refuse your file: it can't reliably tell a whole mis-encoded export from two stray bytes in a good one, so it says what it saw and lets you decide.

Dates chartsnap does not read: anything ambiguous — `01/02/2025`, `Jan-25`, `114/01/05` — is treated as text rather than guessed at, because the guesses were silently wrong (`Jan-25` used to chart as 25 January **2001**).

It works offline once you've loaded it — a service worker keeps the page and its assets on your machine. A dead or hanging connection falls back to that cached copy (after a 3-second network timeout, with background cache refresh if the network answers later); a captive portal that immediately answers 200 with its own login page will still win.

On the same machine and browser, the same CSV produces the same chart, down to identical bytes in the exported PNG and SVG. Across machines it won't: `system-ui` resolves to a different font per OS, and the label positions are measured from it. If a numeric column doesn't fit on the chart, it says which.

Accessible by design: the dropzone is a keyboard-interactive button, chart titles exist in the DOM as real headings, charts include an accessible summary and synchronized data table for screen readers, and notes/status are permanent live regions.

## What it isn't

- Not a chart builder. No manual axis/field mapping UI — if you need to wire things up by hand, [RAWGraphs](https://github.com/rawgraphs/rawgraphs-app) does that well.
- No dashboards, accounts, or saved state.
- Editable axis labels aren't in yet (you can edit the chart title inline before exporting).
- A lone `3.850` is genuinely ambiguous — 3.85, or 3850 with a European thousands dot? It's read as 3.85 and the chart tells you so. Nothing in the column can settle it.
- It charts rows as they are — it doesn't sum or group-by aggregate raw rows.
- Multi-series charts are tuned for color and color vision deficiency (CVD: protanopia/deuteranopia safe), not black-and-white print: distinguishing six series in pure grayscale on social presets would require high-contrast monochrome patterns or harsh lightness steps that break the muted palette.

## Under the hood

Vite and vanilla TypeScript, [Chart.js](https://www.chartjs.org/) for drawing, [PapaParse](https://www.papaparse.com/) for the CSV, and [canvas2svg](https://github.com/gliffy/canvas2svg) for the vector export. No backend; it ships as static files to GitHub Pages. Zero analytics, zero cookies, zero third-party scripts.

`npm test` runs 700 tests across 32 suites, covering native `.xlsx` workbook parsing, Markdown/SQL/JSON/HTML table ingestion, animated GIF89a + LZW round-trip verification, dark theme & accent swatch contrast/CVD tripwires, peak-bar highlighting, column auto-detection, extrema-preserving min-max downsampling, horizontal bar label preservation, continuous numeric X-axes, time-axis synchronization, CJK dates & magnitude scaling, space/apostrophe thousands parsing, multi-line title/label wrapping, bar sorting, inline title editing, UTF-16LE/BE BOM decoding, responsive SVG serialization, negative controls, zero-trust prototype pollution defense, offline SW timeout resilience, keyboard velocity, and multi-target PNG exports.

## License

MIT © [KbWen](https://github.com/KbWen)
