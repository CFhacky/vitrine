// Run from the repository root after npm ci: node scripts/startup-browser.mjs
// Uses installed Chrome. Set VITRINE_BROWSER=chromium for Playwright's own browser.
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";

// Timings start at navigation after each browser restart. OS caches may remain warm.
// Local production CabinetApp fixture only. No server rendering or network traffic.
const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".startup-test-"));
const origin = "https://vitrine.test";
let browser;
try {
  await writeFile(join(dir, "library.css"), '@import "../src/styles.css"; @source "../src";');
  await writeFile(
    join(dir, "index.html"),
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="./entry.tsx"></script>',
  );
  await writeFile(
    join(dir, "entry.tsx"),
    `
    import "../src/styles.css";
    import {createRoot} from "react-dom/client";
    import {CabinetApp} from "../src/components/cabinet/app";
    createRoot(document.getElementById("root")!).render(<CabinetApp/>);
  `,
  );
  await writeFile(
    join(dir, "source.ts"),
    `
    export const gatherPage = async () => { throw new Error("Offline library test"); };
  `,
  );
  await build({
    root,
    build: {
      outDir: join(dir, "dist"),
      rollupOptions: { input: join(dir, "index.html") },
    },
    logLevel: "error",
    configFile: false,
    plugins: [tailwind(), react()],
    resolve: {
      alias: {
        "@/lib/gather.functions": join(dir, "source.ts"),
        "@": join(root, "src"),
      },
    },
  });
  const openBrowser = () =>
    chromium.launchPersistentContext(join(dir, "test-profile"), {
      channel: process.env.VITRINE_BROWSER || "chrome",
      headless: true,
      viewport: { width: 1280, height: 844 },
    });
  const errors = [];
  async function freshCabinet(seed = true) {
    const page = await browser.newPage();
    page.setDefaultTimeout(30000);
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (
        url.origin !== origin ||
        !(url.pathname === "/" || /^\/assets\/[A-Za-z0-9._-]+$/.test(url.pathname))
      )
        return route.abort();
      return route.fulfill({
        path: join(
          dir,
          "dist",
          url.pathname === "/" ? join(basename(dir), "index.html") : url.pathname,
        ),
      });
    });
    if (!seed) return page;
    await page.goto(origin);
    await page.waitForSelector('button[aria-label="Cabinet backup"]:enabled');
    return page;
  }
  const pages = Number(process.argv[2] ?? process.env.VITRINE_PAGES ?? 1000);
  const fixture = process.argv[3] ?? "compact";
  if (![50, 1000, 5000].includes(pages) || !["compact", "scan"].includes(fixture))
    throw Error("Usage: node scripts/startup-browser.mjs [50|1000|5000] [compact|scan]");
  const count = pages / 50;
  const runs = count === 100 ? 5 : 3;
  console.log("Fixture", pages, fixture);
  const readings = [];
  browser = await openBrowser();

  let p = await freshCabinet();
  console.log(
    "seed bytes",
    await p.evaluate(
      async ({ count, fixture }) => {
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open("vitrine");
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        try {
          const canvas = document.createElement("canvas");
          const large = fixture === "scan";
          canvas.width = large ? 1600 : 240;
          canvas.height = large ? 2400 : 360;
          const ctx = canvas.getContext("2d");
          const names = Array.from({ length: count }, (_, i) => "Book " + (i + 1));
          const rows = [];
          const im = ctx.createImageData(240, 360);
          let state = 42;
          for (let i = 0; i < im.data.length; i++) {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            im.data[i] = i % 4 === 3 ? 255 : state >>> 24;
          }
          if (large) {
            // Synthetic illustrated page, repeated noisy panels and white gutters.
            ctx.fillStyle = "#fff";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            for (let y = 120; y < 2100; y += 550) {
              for (const x of [60, 820]) {
                ctx.strokeRect(x, y, 700, 500);
                ctx.putImageData(im, x + 32, y + 50);
              }
            }
          } else ctx.putImageData(im, 0, 0);
          let total = 0;
          // Limit temporary blob handles. Each page is a separate stored Blob.
          const samples = [];
          for (let i = 0; large && i < 50; i++) {
            ctx.fillStyle = "#fff";
            ctx.fillRect(0, 0, 1600, 100);
            ctx.fillStyle = "#111";
            ctx.font = "48px serif";
            ctx.fillText("Scan " + (i + 1), 50, 65);
            samples.push(await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.78)));
          }
          for (let s = 1; s <= names.length; s++) {
            for (let n = 1; n <= 5; n++)
              for (let j = 1; j <= 10; j++) {
                const id = [s, n, j].join("-");
                ctx.fillStyle = ["#b5301d", "#1f6182", "#967420"][s % 3];
                ctx.fillRect(0, 0, 240, 60);
                ctx.fillStyle = "white";
                ctx.font = "16px serif";
                ctx.fillText(id, 20, 55);
                const blob = large
                  ? new Blob([samples[(n - 1) * 10 + j - 1]], { type: "image/jpeg" })
                  : await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.9));
                rows.push({
                  id,
                  shelfId: "s" + s,
                  title: "Chapter " + n + " image " + j,
                  artist: "",
                  notes: "",
                  tags: [],
                  sourcePage: "https://example.org/comic/book" + s + "-chapter-" + n + "/",
                  imageUrl: "https://example.org/" + s + "/" + n + "/" + j + ".jpg",
                  host: "example.org",
                  width: canvas.width,
                  height: canvas.height,
                  mime: "image/jpeg",
                  bytes: blob.size,
                  blob,
                  order: 100000 * n + j,
                  savedAt: n * 100 + j,
                });
              }
            const t = db.transaction(["shelves", "pieces"], "readwrite");
            t.objectStore("shelves").put({ id: "s" + s, name: names[s - 1], createdAt: s });
            rows.forEach((row) => t.objectStore("pieces").put(row));
            await new Promise((resolve, reject) => {
              t.oncomplete = resolve;
              t.onabort = () => reject(t.error);
            });
            total += rows.reduce((a, b) => a + b.bytes, 0);
            rows.length = 0;
          }
          return total;
        } finally {
          db.close();
        }
      },
      { count, fixture },
    ),
  );

  for (let i = 0; i < runs; i++) {
    await browser.close();
    browser = await openBrowser();
    p = await freshCabinet(false);
    await p.addInitScript(() => {
      // Each read records store, row count, start time and elapsed milliseconds.
      const m = (window.m = { reads: [], urls: 0, long: [] });
      const native = IDBObjectStore.prototype.getAll;
      IDBObjectStore.prototype.getAll = function (...args) {
        const start = performance.now(),
          q = native.apply(this, args);
        q.addEventListener("success", () => {
          const n = q.result.length;
          m.reads.push([this.name, n, Math.round(start), Math.round(performance.now() - start)]);
        });
        return q;
      };
      const create = URL.createObjectURL;
      URL.createObjectURL = function (...args) {
        m.urls++;
        return create.apply(this, args);
      };
      new PerformanceObserver((list) =>
        m.long.push(...list.getEntries().map((e) => Math.round(e.duration))),
      ).observe({ type: "longtask", buffered: true });
      new MutationObserver(() => {
        if (!m.volumes && document.querySelector(".vt-volume")) {
          m.volumes = Math.round(performance.now());
          requestAnimationFrame(() =>
            requestAnimationFrame(() => (m.frame = Math.round(performance.now()))),
          );
        }
      }).observe(document, { childList: true, subtree: true });
    });
    await p.goto(origin);
    await p.waitForFunction(() => window.m?.frame);
    const result = await p.evaluate(async () => {
      const painted = () =>
        new Promise((r) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => r(Math.round(performance.now()))),
          ),
        );
      const rendered = document.querySelectorAll(".vt-volume").length;
      await document.querySelector(".vt-cover img").decode();
      const gallery = await painted();
      const start = performance.now();
      document.querySelector(".vt-cta").click();
      while (!document.querySelector(".vr-pages img")) {
        if (performance.now() - start > 15000) throw Error("Reader did not open");
        await new Promise((r) => requestAnimationFrame(r));
      }
      await document.querySelector(".vr-pages img").decode();
      const readable = await painted();
      return {
        ...window.m,
        rendered,
        gallery,
        readable,
        readerDelay: Math.round(readable - start),
        longestTask: Math.max(0, ...window.m.long),
      };
    });
    const session = await browser.newCDPSession(p);
    const { usedSize } = await session.send("Runtime.getHeapUsage");
    result.usedJsHeapMiB = Math.round(usedSize / 1048576);
    await session.detach();
    const pages = result.reads.find((row) => row[0] === "pieces");
    assert.equal(pages?.[1], count * 50);
    assert.equal(result.rendered, count);
    readings.push({ ...result, readPages: pages[3] });
    console.log("Restart", i + 1, JSON.stringify(result));
  }
  assert.deepEqual(errors, []);
  const median = (field) => readings.map((row) => row[field]).sort((a, b) => a - b)[Math.floor(runs / 2)];
  console.log("Medians (ms except heap)", {
    gallery: median("gallery"),
    readable: median("readable"),
    readerDelay: median("readerDelay"),
    longestTask: median("longestTask"),
    usedJsHeapMiB: median("usedJsHeapMiB"),
    libraryDOM: median("volumes"),
    secondFrame: median("frame"),
    readPages: median("readPages"),
  });
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
