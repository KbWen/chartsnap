// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildConfig } from "../src/chart";
import { parseCsv } from "../src/csv";
import { detectChart } from "../src/detect";
import { PRESETS, renderSvgString } from "../src/export";

function loadServiceWorker(opts: {
  cached?: Map<string, Response>;
  fetchImpl: (req: unknown) => Promise<Response>;
}) {
  const viteConfigSrc = readFileSync(resolve(__dirname, "../vite.config.ts"), "utf-8");
  const match = /function serviceWorkerSource[\s\S]*?return `([\s\S]*?)`;\s*\}/.exec(viteConfigSrc);
  if (!match) throw new Error("Could not extract serviceWorkerSource from vite.config.ts");

  const swScript = match[1]
    .replace("${version}", "v116test")
    .replace("${JSON.stringify(urls, null, 2)}", '["./", "./index.html"]');

  const store = opts.cached ?? new Map<string, Response>();
  const listeners: Record<string, (event: any) => void> = {};

  const mockSelf = {
    location: { origin: "https://example.com" },
    skipWaiting: () => Promise.resolve(),
    clients: { claim: () => Promise.resolve() },
    addEventListener: (type: string, cb: (event: any) => void) => {
      listeners[type] = cb;
    },
  };

  const cacheObj = {
    addAll: async () => undefined,
    put: vi.fn(async (key: string, res: Response) => {
      store.set(key, res);
    }),
  };

  const mockCaches = {
    open: vi.fn(async () => cacheObj),
    keys: async () => [],
    delete: async () => true,
    match: vi.fn(async (key: string | { url: string }) => {
      const k = typeof key === "string" ? key : key.url;
      return store.get(k);
    }),
  };

  new Function("self", "caches", "fetch", "Response", "URL", swScript)(
    mockSelf,
    mockCaches,
    opts.fetchImpl,
    Response,
    URL
  );

  return { listeners, store, cacheObj, mockCaches };
}

function htmlResponse(body: string, status = 200): Response {
  const res = new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
  Object.defineProperty(res, "type", { value: "basic", configurable: true });
  return res;
}

describe("v1.16 — Offline hanging-connection SW race", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("falls back to cached page after 3s on a hanging connection instead of stalling", async () => {
    vi.useFakeTimers();
    const cached = new Map<string, Response>([["./", htmlResponse("<html>cached</html>")]]);
    const neverFetch = () => new Promise<Response>(() => {});
    const { listeners } = loadServiceWorker({ cached, fetchImpl: neverFetch });

    let responsePromise: Promise<Response> | undefined;
    listeners.fetch({
      request: { method: "GET", url: "https://example.com/", mode: "navigate" },
      respondWith: (p: Promise<Response>) => {
        responsePromise = p;
      },
      waitUntil: () => undefined,
    });

    await vi.advanceTimersByTimeAsync(3000);
    const res = await responsePromise;
    expect(res).toBeInstanceOf(Response);
    expect(res?.status).toBe(200);
    expect(await res?.text()).toBe("<html>cached</html>");
  });

  it("refreshes cache via waitUntil when a slow network response arrives after the 3s timeout", async () => {
    vi.useFakeTimers();
    const cached = new Map<string, Response>([["./", htmlResponse("<html>old</html>")]]);
    let resolveNet!: (res: Response) => void;
    const slowFetch = () =>
      new Promise<Response>((resolve) => {
        resolveNet = resolve;
      });
    const { listeners, store, cacheObj } = loadServiceWorker({ cached, fetchImpl: slowFetch });

    let responsePromise: Promise<Response> | undefined;
    const waited: Promise<unknown>[] = [];
    listeners.fetch({
      request: { method: "GET", url: "https://example.com/", mode: "navigate" },
      respondWith: (p: Promise<Response>) => {
        responsePromise = p;
      },
      waitUntil: (p: Promise<unknown>) => {
        waited.push(p);
      },
    });

    await vi.advanceTimersByTimeAsync(3000);
    const served = await responsePromise;
    expect(await served?.text()).toBe("<html>old</html>");

    // Late 200 HTML response arrives after timeout
    resolveNet(htmlResponse("<html>fresh-v2</html>"));
    await Promise.all(waited);

    expect(cacheObj.put).toHaveBeenCalledTimes(2);
    expect(await store.get("./")?.text()).toBe("<html>fresh-v2</html>");
    expect(await store.get("./index.html")?.text()).toBe("<html>fresh-v2</html>");
  });

  it("falls back to cached page on 502 server error without poisoning the cache", async () => {
    const cachedRes = htmlResponse("<html>good-cache</html>");
    const cached = new Map<string, Response>([["./", cachedRes]]);
    const failingServer = async () => htmlResponse("Bad Gateway", 502);
    const { listeners, store, cacheObj } = loadServiceWorker({ cached, fetchImpl: failingServer });

    let responsePromise: Promise<Response> | undefined;
    const waited: Promise<unknown>[] = [];
    listeners.fetch({
      request: { method: "GET", url: "https://example.com/", mode: "navigate" },
      respondWith: (p: Promise<Response>) => {
        responsePromise = p;
      },
      waitUntil: (p: Promise<unknown>) => {
        waited.push(p);
      },
    });

    const served = await responsePromise;
    await Promise.all(waited);
    expect(served).toBe(cachedRes);
    expect(served?.status).toBe(200);
    expect(await served?.text()).toBe("<html>good-cache</html>");
    expect(cacheObj.put).not.toHaveBeenCalled();
    expect(store.get("./")).toBe(cachedRes);
  });

  it("waits for slow network on cold cache instead of returning a premature 503", async () => {
    vi.useFakeTimers();
    let resolveNet!: (res: Response) => void;
    const slowFetch = () =>
      new Promise<Response>((resolve) => {
        resolveNet = resolve;
      });
    const { listeners } = loadServiceWorker({ cached: new Map(), fetchImpl: slowFetch });

    let settled = false;
    let responsePromise: Promise<Response> | undefined;
    listeners.fetch({
      request: { method: "GET", url: "https://example.com/", mode: "navigate" },
      respondWith: (p: Promise<Response>) => {
        responsePromise = p.then((r) => {
          settled = true;
          return r;
        });
      },
      waitUntil: () => undefined,
    });

    await vi.advanceTimersByTimeAsync(3500);
    expect(settled).toBe(false);

    resolveNet(htmlResponse("<html>first-load</html>"));
    const res = await responsePromise;
    expect(res?.status).toBe(200);
    expect(await res?.text()).toBe("<html>first-load</html>");
  });
});

describe("v1.16 — Named-month impossible calendar dates", () => {
  it("rejects impossible named-month dates instead of rolling over into the next month", () => {
    const csv = [
      "label,value",
      "Feb 31, 2025,10",
      "31 Feb 2025,20",
      "Apr 31, 2025,30",
      "Feb 29, 2025,40",
      "Mon, 31 Feb 2025 10:00:00 GMT,50",
    ]
      .map((line, i) => {
        if (i === 0) return line;
        const idx = line.lastIndexOf(",");
        return `"${line.slice(0, idx)}",${line.slice(idx + 1)}`;
      })
      .join("\n");

    const parsed = parseCsv(csv);
    expect(parsed.columns[0].type).toBe("category");
    expect(parsed.columns[0].times.every((t) => Number.isNaN(t))).toBe(true);
  });

  it("keeps valid leap-year and normal named-month dates as a time axis", () => {
    const csv = [
      "date,value",
      '"Feb 29, 2024",10',
      "29 Feb 2024,20",
      '"Thu, 29 Feb 2024 09:00:00 GMT",30',
      "March 2024,40",
      "5 April 2024,50",
    ].join("\n");

    const parsed = parseCsv(csv);
    expect(parsed.columns[0].type).toBe("date");
    expect(parsed.columns[0].times.every((t) => !Number.isNaN(t))).toBe(true);
    const detection = detectChart(parsed);
    expect(detection.type).toBe("line");
    expect(detection.timeAxis).toBe(true);
  });
});

describe("v1.16 — Excel title row extraction with trailing blank columns", () => {
  it("extracts title row when Excel exports include a trailing blank column across the sheet", () => {
    const csv = [
      "Q3 Sales Report,,,",
      "Month,Revenue,Profit,",
      "Jan,100,20,",
      "Feb,200,40,",
    ].join("\n");

    const parsed = parseCsv(csv);
    expect(parsed.extractedTitle).toBe("Q3 Sales Report");
    expect(parsed.columns.filter((c) => c.type !== "empty").map((c) => c.name)).toEqual([
      "Month",
      "Revenue",
      "Profit",
    ]);
    expect(parsed.rowCount).toBe(2);
  });

  it("extracts title row for pivot year headers with a trailing blank column", () => {
    const csv = [
      "Annual Report,,,",
      "Region,2023,2024,",
      "North,10,20,",
      "South,15,25,",
    ].join("\n");

    const parsed = parseCsv(csv);
    expect(parsed.extractedTitle).toBe("Annual Report");
    expect(parsed.columns.filter((c) => c.type !== "empty").map((c) => c.name)).toEqual([
      "Region",
      "2023",
      "2024",
    ]);
    expect(parsed.rowCount).toBe(2);
  });

  it("still protects partially-blank headers when the blank sits inside active body width", () => {
    const csv1 = "item,\nApples,N/A\nPears,45";
    const p1 = parseCsv(csv1);
    expect(p1.extractedTitle).toBeUndefined();
    expect(p1.rowCount).toBe(2);

    const csv2 = "item,,\nApples,Pears,\nBananas,10,20";
    const p2 = parseCsv(csv2);
    expect(p2.extractedTitle).toBeUndefined();
    expect(p2.rowCount).toBe(2);
  });
});

describe("v1.16 — Time-axis single-pass sort & accurate showPoints", () => {
  it("shows point markers when >12 total rows collapse to <=12 valid timestamps and sorts all series", () => {
    const rows = [
      "date,a,b",
      "2025-10-01,100,200",
      "2025-01-01,10,20",
      ",15,25",
      "2025-02-01,20,40",
      "2025-03-01,30,60",
      "N/A,35,65",
      "2025-04-01,40,80",
      "2025-05-01,50,100",
      "2025-06-01,60,120",
      "2025-07-01,70,140",
      "2025-08-01,80,160",
      "2025-09-01,90,180",
      "-,95,190",
      ",99,199",
    ].join("\n");

    const parsed = parseCsv(rows);
    expect(parsed.rowCount).toBe(14);
    const detection = detectChart(parsed);
    expect(detection.type).toBe("line");
    expect(detection.timeAxis).toBe(true);

    const config = buildConfig(parsed, detection, { width: 1200, height: 675 });
    expect(config.data.datasets).toHaveLength(2);
    for (const ds of config.data.datasets) {
      const pts = ds.data as { x: number; y: number | null }[];
      expect(pts).toHaveLength(10);
      for (let i = 1; i < pts.length; i++) {
        expect(pts[i].x).toBeGreaterThanOrEqual(pts[i - 1].x);
      }
      expect((ds as { pointRadius?: number }).pointRadius).toBeGreaterThan(0);
    }

    const svg = renderSvgString(parsed, detection, "Sparse dates", PRESETS[0]);
    expect(svg).toContain("<svg");
  });

  it("keeps scalar pointRadius 0 when >12 valid timestamps have no isolated points", () => {
    const lines = ["date,value"];
    for (let d = 1; d <= 14; d++) {
      lines.push(`2025-01-${String(d).padStart(2, "0")},${d * 10}`);
    }
    const parsed = parseCsv(lines.join("\n"));
    const detection = detectChart(parsed);
    const config = buildConfig(parsed, detection, { width: 1200, height: 675 });
    expect((config.data.datasets[0] as { pointRadius?: number }).pointRadius).toBe(0);
  });
});
