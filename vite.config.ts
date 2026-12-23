/// <reference types="vitest/config" />
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { defineConfig, type Plugin } from "vitest/config";

/** Every file the build produced, as posix paths relative to outDir. */
function builtFiles(dir: string, root = dir): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return builtFiles(full, root);
    return [relative(root, full).split(sep).join(posix.sep)];
  });
}

function serviceWorkerSource(version: string, urls: string[]): string {
  return `// Generated at build time by vite.config.ts — do not edit.
// Precaches the built assets so chartsnap loads and charts with the network down.
const CACHE = "chartsnap-${version}";
const ASSETS = ${JSON.stringify(urls, null, 2)};
const NAV_TIMEOUT_MS = 3000;

function isCacheableHtml(res) {
  if (!res || !res.ok) return false;
  if (res.type && res.type !== "basic") return false;
  const ct = res.headers && typeof res.headers.get === "function" ? res.headers.get("content-type") : null;
  return !ct || ct.toLowerCase().includes("text/html");
}

function cachedPage() {
  return caches.match("./").then((hit) => hit || caches.match("./index.html"));
}

function offlineNavResponse() {
  return new Response("Offline — chartsnap is not cached yet.", {
    status: 503,
    statusText: "Service Unavailable",
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

function refreshPageCache(res) {
  if (!isCacheableHtml(res) || typeof res.clone !== "function") return Promise.resolve();
  const c1 = res.clone();
  const c2 = res.clone();
  return caches
    .open(CACHE)
    .then((c) => {
      if (!c || typeof c.put !== "function") return undefined;
      return Promise.all([c.put("./", c1), c.put("./index.html", c2)]);
    })
    .catch(() => undefined);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;

  // Navigations go to the network first with a 3s timeout so a fresh deploy shows up on
  // normal connections while a hanging connection (VPN blackhole / lie-fi) falls back to the
  // cached page instead of stalling forever. A late-arriving valid HTML response still
  // refreshes the cache in the background via waitUntil. If both miss, return a 503 Response
  // so respondWith never resolves to undefined (which throws a browser TypeError).
  if (req.mode === "navigate") {
    const net = fetch(req);
    const bgRefresh = net.then((res) => refreshPageCache(res)).catch(() => undefined);
    if (event.waitUntil) event.waitUntil(bgRefresh);

    const navResponse = new Promise((resolve) => {
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };

      const timer = setTimeout(() => {
        cachedPage().then((hit) => {
          if (hit) done(hit);
        });
      }, NAV_TIMEOUT_MS);

      net.then(
        (res) => {
          if (res && res.ok) {
            done(res);
          } else {
            cachedPage().then((hit) => done(hit || res || offlineNavResponse()));
          }
        },
        () => {
          cachedPage().then((hit) => done(hit || offlineNavResponse()));
        }
      );
    });

    event.respondWith(navResponse);
    return;
  }

  // Assets are content-hashed, so a cache hit is always correct.
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then(
      (hit) =>
        hit ||
        fetch(req).catch(
          () =>
            new Response("Offline — asset not cached.", {
              status: 503,
              statusText: "Service Unavailable",
              headers: { "Content-Type": "text/plain; charset=utf-8" },
            })
        )
    )
  );
});
`;
}

/**
 * Version the cache by the CONTENT of everything precached, not by the hashed JS filename.
 *
 * The filename was a tempting proxy — it rotates whenever any imported code changes, CSS
 * included, since main.ts imports the stylesheet. But index.html is not content-hashed and
 * is imported by nothing, so a change to it alone (the copy, the footer link, a meta tag)
 * left sw.js byte-identical. The browser byte-compares sw.js to decide whether a worker is
 * new, saw no change, never re-precaches, and offline visitors stayed on the old page
 * indefinitely — the one class of user the worker exists for.
 *
 * Hashing content rather than mtimes keeps the build reproducible: same input, same sw.js.
 */
function precacheVersion(outDir: string, files: string[]): string {
  const h = createHash("sha256");
  for (const f of [...files].sort()) {
    h.update(f);
    h.update(readFileSync(join(outDir, f)));
  }
  return h.digest("hex").slice(0, 16);
}

/**
 * Emits sw.js listing the real build output. Written in closeBundle so every asset,
 * including index.html, already exists on disk — no hardcoded filenames to drift.
 */
function serviceWorker(): Plugin {
  let outDir = "dist";
  return {
    name: "chartsnap-service-worker",
    apply: "build",
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      const files = builtFiles(outDir).filter((f) => f !== "sw.js" && f !== "og.png");
      const urls = ["./", ...files.map((f) => `./${f}`)];
      writeFileSync(join(outDir, "sw.js"), serviceWorkerSource(precacheVersion(outDir, files), urls));
    },
  };
}

/**
 * Vite dev server injects CSS via inline <style> tags and connects via ws:// for HMR, both of
 * which are blocked by index.html's production CSP (`style-src 'self'; connect-src 'none'`).
 * Strip the CSP meta ONLY during `vite` dev serving (`apply: "serve"`) so `npm run dev` works
 * cleanly out of the box while `index.html` on disk and `dist/index.html` retain the full CSP.
 */
function devCspRelax(): Plugin {
  return {
    name: "chartsnap-dev-csp-relax",
    apply: "serve",
    transformIndexHtml(html) {
      return html.replace(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>/i, "");
    },
  };
}

// Relative base so the built site works from any path on GitHub Pages
// (e.g. https://<user>.github.io/chartsnap/) without hardcoding the repo name.
export default defineConfig({
  base: "./",
  plugins: [devCspRelax(), serviceWorker()],
  build: {
    target: "es2021",
  },
  test: {
    // Default to node; the SVG suite opts into jsdom via a file-level comment.
    environment: "node",
    include: ["test/**/*.test.ts"],
    testTimeout: 30000,
  },
});
