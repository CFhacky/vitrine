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
  await writeFile(
    join(dir, "library.css"),
    '@import "../src/styles.css"; @source "../src";',
  );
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
    page.setDefaultTimeout(10000);
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (
        url.origin !== origin ||
        !(
          url.pathname === "/" ||
          /^\/assets\/[A-Za-z0-9._-]+$/.test(url.pathname)
        )
      )
        return route.abort();
      return route.fulfill({
        path: join(
          dir,
          "dist",
          url.pathname === "/"
            ? join(basename(dir), "index.html")
            : url.pathname,
        ),
      });
    });
    if (!seed) return page;
    await page.goto(origin);
    await page.waitForSelector('button[aria-label="Cabinet backup"]:enabled');
    return page;
  }
  const count = process.env.VITRINE_PAGES === "5000" ? 100 : 20;
  const runs = count === 100 ? 5 : 3;
  const readings = [];
  browser = await openBrowser();

  let p = await freshCabinet();
  console.log(
    "seed bytes",
    await p.evaluate(async (count) => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open("vitrine");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 240;
        canvas.height = 360;
        const ctx = canvas.getContext("2d");
        const names = Array.from(
          { length: count },
          (_, i) => "Book " + (i + 1),
        );
        const rows = [];
        const im = ctx.createImageData(240, 360);
        let state = 42;
        for (let i = 0; i < im.data.length; i++) {
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
          im.data[i] = i % 4 === 3 ? 255 : state >>> 24;
        }
        ctx.putImageData(im, 0, 0);
        for (let s = 1; s <= names.length; s++) {
          for (let n = 1; n <= 5; n++)
            for (let j = 1; j <= 10; j++) {
              const id = [s, n, j].join("-");
              ctx.fillStyle = ["#b5301d", "#1f6182", "#967420"][s % 3];
              ctx.fillRect(0, 0, 240, 60);
              ctx.fillStyle = "white";
              ctx.font = "16px serif";
              ctx.fillText(id, 20, 55);
              const blob = await new Promise((r) =>
                canvas.toBlob(r, "image/jpeg", 0.9),
              );
              rows.push({
                id,
                shelfId: "s" + s,
                title: "Chapter " + n + " image " + j,
                artist: "",
                notes: "",
                tags: [],
                sourcePage:
                  "https://example.org/comic/book" + s + "-chapter-" + n + "/",
                imageUrl:
                  "https://example.org/" + s + "/" + n + "/" + j + ".jpg",
                host: "example.org",
                width: 240,
                height: 360,
                mime: "image/jpeg",
                bytes: blob.size,
                blob,
                order: 100000 * n + j,
                savedAt: n * 100 + j,
              });
            }
        }
        const t = db.transaction(["shelves", "pieces"], "readwrite");
        names.forEach((name, index) =>
          t
            .objectStore("shelves")
            .put({ id: "s" + (index + 1), name, createdAt: index + 1 }),
        );
        rows.forEach((row) => t.objectStore("pieces").put(row));
        await new Promise((resolve, reject) => {
          t.oncomplete = resolve;
          t.onabort = () => reject(t.error);
        });
        return rows.reduce((a, b) => a + b.bytes, 0);
      } finally {
        db.close();
      }
    }, count),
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
          m.reads.push([
            this.name,
            n,
            Math.round(start),
            Math.round(performance.now() - start),
          ]);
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
            requestAnimationFrame(
              () => (m.frame = Math.round(performance.now())),
            ),
          );
        }
      }).observe(document, { childList: true, subtree: true });
    });
    await p.goto(origin);
    await p.waitForFunction(() => window.m?.frame);
    await p.waitForTimeout(300);
    const result = await p.evaluate(() => ({
      ...window.m,
      rendered: document.querySelectorAll(".vt-volume").length,
    }));
    const pages = result.reads.find((row) => row[0] === "pieces");
    assert.equal(pages?.[1], count * 50);
    assert.equal(result.rendered, count);
    readings.push({ ...result, readPages: pages[3] });
    console.log("Restart", i + 1, JSON.stringify(result));
  }
  assert.deepEqual(errors, []);
  const median = (field) =>
    readings.map((row) => row[field]).sort((a, b) => a - b)[Math.floor(runs / 2)];
  console.log("Median (ms)", {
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
