// Run from the repository root after npm ci: node scripts/startup-browser.mjs
// Uses installed Chrome. Set VITRINE_BROWSER=chromium for Playwright's own browser.
import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm, statfs, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";

// Snapshot of processes reported by this isolated Chromium instance. Shared
// resident pages are counted by each process, so include Linux PSS separately.
// Never infer process memory from the JS heap or report a partial sample.
async function processMemory(context) {
  let cdp;
  try {
    cdp = await context.browser().newBrowserCDPSession();
    const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
    const ids = [...new Set(processInfo.map(({ id }) => id))];
    assert.ok(ids.length > 0 && ids.every((id) => Number.isSafeInteger(id) && id > 0));
    const sum = (values) => Math.round(values.reduce((n, value) => n + value, 0) / 1024);
    if (process.platform === "linux") {
      const memory = await Promise.all(
        ids.map((id) => readFile("/proc/" + id + "/smaps_rollup", "utf8")),
      );
      const total = (pattern) => sum(memory.map((text) => Number(text.match(pattern)[1])));
      return {
        processes: ids.length,
        rssMiB: total(/^Rss:\s+(\d+)/m),
        pssMiB: total(/^Pss:\s+(\d+)/m),
      };
    }
    if (process.platform === "win32") {
      const { stdout } = await promisify(execFile)(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "(Get-Process -Id " + ids.join(",") + " -ErrorAction Stop).WorkingSet64",
        ],
        { timeout: 10000 },
      );
      const sizes = stdout.trim().split(/\s+/).map(Number);
      assert.ok(sizes.length === ids.length && sizes.every(Number.isFinite));
      return { processes: ids.length, workingSetMiB: sum(sizes.map((value) => value / 1024)) };
    }
    return { unavailable: process.platform };
  } catch (error) {
    return { unavailable: error.message };
  } finally {
    await cdp?.detach();
  }
}

// Timings start at navigation after each browser restart. OS caches may remain warm.
// Local production CabinetApp fixture only. No server rendering or network traffic.
const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".startup-test-"));
const origin = "https://vitrine.test";
let browser, profile;
const withText = process.argv.includes("--text");
const temporaryProfile = process.argv.includes("--tmp-profile");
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
  // Benchmark-only read path. Build a separate index from the synthetic
  // source, then fetch full records on first visible use. This intentionally
  // excludes migration, validation, writes and keeping the index up to date.
  await writeFile(
    join(dir, "indexed.ts"),
    `
    import { useSyncExternalStore } from "react";
    import * as real from "../src/lib/cabinet-store";
    import { sequencePieces } from "../src/lib/order";
    export * from "../src/lib/cabinet-store";
    const indexed = location.hash === "#metadata";
    const subscribers = new Set();
    let snapshot = real.getCabinetSnapshot();
    function refresh() {
      snapshot = {...snapshot};
      for (const publish of subscribers) publish();
    }
    function subscribe(fn) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    }
    export const useCabinet = indexed
      ? () => useSyncExternalStore(subscribe, () => snapshot)
      : real.useCabinet;
    const read = req => new Promise((resolve,reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    let db;
    async function loadIndex() {
      const [cabinet,index] = await Promise.all([
        read(indexedDB.open("vitrine")), read(indexedDB.open("bench-index"))
      ]);
      db = cabinet;
      const [shelves,metadata] = await Promise.all([
        read(db.transaction("shelves").objectStore("shelves").getAll()),
        read(index.transaction("metadata").objectStore("metadata").getAll()),
      ]);
      index.close();
      snapshot = {ready:true,error:null,shelves,pieces:sequencePieces(metadata).pieces};
      refresh();
    }
    export const bootCabinet = indexed ? loadIndex : real.bootCabinet;
    const cache = new Map();
    let frame;
    function requestPage(id) {
      if (!cache.has(id)) {
        cache.set(id, null);
        const tx = db.transaction("pieces");
        read(tx.objectStore("pieces").get(id)).then(row => {
          cache.set(id, URL.createObjectURL(row.blob));
          if (!frame) frame = requestAnimationFrame(() => { frame = null; refresh(); });
        });
      }
      return cache.get(id);
    }
    export const pieceObjectUrl = indexed ? requestPage : real.pieceObjectUrl;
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
        "@/lib/cabinet-store": join(dir, "indexed.ts"),
        "@/lib/gather.functions": join(dir, "source.ts"),
        "@": join(root, "src"),
      },
    },
  });
  const openBrowser = () =>
    chromium.launchPersistentContext(profile, {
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
  const mode = process.argv[4] ?? "full";
  if (
    ![50, 1000, 5000].includes(pages) ||
    !["compact", "scan", "mixed"].includes(fixture) ||
    !["full", "metadata", "compare"].includes(mode)
  )
    throw Error(
      "Usage: node scripts/startup-browser.mjs [50|1000|5000] [compact|scan|mixed] [full|metadata|compare] [--text] [--tmp-profile]",
    );
  // Keep the original space guard on the filesystem holding IndexedDB.
  // Never reuse an existing profile or accept one supplied by the caller.
  profile = await mkdtemp(join(temporaryProfile ? tmpdir() : dir, "vitrine-startup-"));
  const { bavail, bsize } = await statfs(profile);
  const required = pages * (fixture === "compact" ? 256 * 1024 : 1024 * 1024) + 1024 ** 3;
  if (bavail * bsize < required) throw Error("Insufficient free space for this fixture.");
  const count = pages / 50;
  const runs = count === 100 ? 5 : 3;
  console.log("Fixture", pages, fixture, mode, { withText, temporaryProfile });
  const modes = mode === "compare" ? ["full", "metadata"] : [mode];
  const readings = new Map(modes.map((name) => [name, []]));
  browser = await openBrowser();

  let p = await freshCabinet();
  console.log(
    "seed bytes",
    await p.evaluate(
      async ({ count, fixture, withText }) => {
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open("vitrine");
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const index = await new Promise((resolve, reject) => {
          const req = indexedDB.open("bench-index", 1);
          req.onupgradeneeded = () => req.result.createObjectStore("metadata", { keyPath: "id" });
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        try {
          const canvas = document.createElement("canvas");
          const large = fixture !== "compact";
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
          if (fixture === "scan") {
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
            // Portrait, spread, vertical strip, square and low-res scan.
            // Only these 50 synthetic templates are repeated across books.
            if (fixture === "mixed") {
              const [w, h] = [
                [1600, 2400],
                [2400, 1600],
                [900, 4000],
                [1400, 1400],
                [720, 1080],
              ][i % 5];
              canvas.width = w;
              canvas.height = h;
              ctx.fillStyle = i % 2 ? "#222" : "#faf5e9";
              ctx.fillRect(0, 0, w, h);
              const columns = w > 1600 ? 3 : w >= 1200 ? 2 : 1;
              const panel = w / columns;
              for (let y = 120; y < h - 360; y += 540) {
                for (let x = 0; x < w; x += panel) {
                  ctx.fillStyle = ["#854842", "#506f83", "#aca678", "#bc919c"][
                    ((y - 120) / 540 + i + x / panel) % 4
                  ];
                  ctx.fillRect(x + 20, y, panel - 40, 500);
                  ctx.putImageData(im, x + 40, y + 50);
                }
              }
            }
            ctx.fillStyle = "#fff";
            ctx.fillRect(0, 0, canvas.width, 100);
            ctx.fillStyle = "#111";
            ctx.font = "48px serif";
            ctx.fillText("Scan " + (i + 1), 50, 65);
            const quality = fixture === "mixed" ? 0.6 + (i % 7) * 0.05 : 0.78;
            samples.push({
              blob: await new Promise((r) => canvas.toBlob(r, "image/jpeg", quality)),
              width: canvas.width,
              height: canvas.height,
            });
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
                const sample = samples[(n - 1) * 10 + j - 1];
                const blob = sample
                  ? new Blob([sample.blob], { type: "image/jpeg" })
                  : await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.9));
                // Synthetic output layers exercise deserialization and search.
                // No OCR quality or visual alignment is inferred from these boxes.
                let layer;
                if (withText) {
                  const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
                  const digest = Array.from(new Uint8Array(hash), (byte) =>
                    byte.toString(16).padStart(2, "0"),
                  ).join("");
                  const boxes = Array.from({ length: 24 }, (_, i) => ({
                    text: i === 23 ? "Archive-" + id + "." : "Chapter",
                    x: (i % 4) / 4,
                    y: Math.floor(i / 4) / 6,
                    w: 0.2,
                    h: 0.1,
                  }));
                  layer = { sourceDigest: digest, pageText: { source: "ocr", digest, boxes } };
                }
                rows.push({
                  ...layer,
                  id,
                  shelfId: "s" + s,
                  title: "Chapter " + n + " image " + j,
                  artist: "",
                  notes: "",
                  tags: [],
                  sourcePage: "https://example.org/comic/book" + s + "-chapter-" + n + "/",
                  imageUrl: "https://example.org/" + s + "/" + n + "/" + j + ".jpg",
                  host: "example.org",
                  width: sample?.width ?? canvas.width,
                  height: sample?.height ?? canvas.height,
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
            const indexing = index.transaction("metadata", "readwrite");
            for (const { blob: _blob, ...metadata } of rows)
              indexing.objectStore("metadata").put(metadata);
            await new Promise((resolve, reject) => {
              indexing.oncomplete = resolve;
              indexing.onabort = () => reject(indexing.error);
            });
            total += rows.reduce((a, b) => a + b.bytes, 0);
            rows.length = 0;
          }
          return total;
        } finally {
          db.close();
          index.close();
        }
      },
      { count, fixture, withText },
    ),
  );

  // Alternate launch order and clear the benchmark's own resume state. Every
  // run must measure the same opening image and the next distinct image.
  for (let i = 0; i < runs; i++) {
    for (const name of i % 2 ? modes.slice().reverse() : modes) {
      await browser.close();
      browser = await openBrowser();
      p = await freshCabinet(false);
      await p.addInitScript(() => {
        localStorage.removeItem("vitrine-progress");
        // Each read records store, row count, start time and elapsed milliseconds.
        const m = (window.m = { reads: [], urls: 0, pageGets: 0, long: [] });
        const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (...args) {
          if (this.name === "pieces") m.pageGets++;
          return get.apply(this, args);
        };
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
      await p.goto(origin + "/#" + name);
      await p.waitForFunction(() => window.m?.frame);
      const result = await p.evaluate(async () => {
        const painted = () =>
          new Promise((r) =>
            requestAnimationFrame(() =>
              requestAnimationFrame(() => r(Math.round(performance.now()))),
            ),
          );
        const rendered = document.querySelectorAll(".vt-volume").length;
        const waitForImage = async (selector, previous) => {
          const deadline = performance.now() + 15000;
          for (;;) {
            const image = document.querySelector(selector);
            if (image?.src && image.src !== previous) {
              await image.decode();
              return image;
            }
            if (performance.now() > deadline) throw Error("Missing image " + selector);
            await new Promise((r) => requestAnimationFrame(r));
          }
        };
        await waitForImage(".vt-volume:first-child .vt-cover img");
        const gallery = await painted();
        const start = performance.now();
        document.querySelector(".vt-cta").click();
        const first = await waitForImage(".vr-pages img");
        const readable = await painted();
        const turn = performance.now();
        document.querySelector('button[aria-label="Next page"]').click();
        const second = await waitForImage(".vr-pages img", first.src);
        const turned = await painted();
        const visible = [first.alt, second.alt];
        return {
          ...window.m,
          rendered,
          gallery,
          readable,
          visible,
          nextPage: Math.round(turned - turn),
          readerDelay: Math.round(readable - start),
          longestTask: Math.max(0, ...window.m.long),
        };
      });
      const session = await browser.newCDPSession(p);
      const { usedSize } = await session.send("Runtime.getHeapUsage");
      result.usedJsHeapMiB = Math.round(usedSize / 1048576);
      await session.detach();
      result.memory = await processMemory(browser);
      const read = result.reads.find((row) => row[0] === (name === "full" ? "pieces" : "metadata"));
      assert.equal(read?.[1], count * 50);
      if (name === "metadata") {
        assert.ok(result.pageGets > 0 && result.pageGets < pages);
        assert.equal(
          result.reads.some((row) => row[0] === "pieces"),
          false,
        );
      }
      assert.equal(result.rendered, count);
      assert.deepEqual(result.visible, ["Chapter 1 image 1", "Chapter 1 image 2"]);
      if (withText) {
        const { measureSearch } = await import("./startup-search.mjs");
        Object.assign(result, await measureSearch(p, pages, count));
        result.searchPssMiB = (await processMemory(browser)).pssMiB;
      }
      readings.get(name).push({ ...result, readPages: read[3] });
      console.log("Restart", i + 1, name, JSON.stringify(result));
    }
  }
  assert.deepEqual(errors, []);
  for (const [name, data] of readings) {
    const median = (field) => {
      const values = data.map((row) => row[field] ?? row.memory[field]);
      return values.every(Number.isFinite)
        ? values.sort((a, b) => a - b)[Math.floor(runs / 2)]
        : null;
    };
    const fields = [
      "gallery",
      "readable",
      "readerDelay",
      "nextPage",
      "longestTask",
      "usedJsHeapMiB",
      "rssMiB",
      "pssMiB",
      "workingSetMiB",
      "volumes",
      "frame",
      "readPages",
      ...(withText ? ["openSearch", "findPage", "jump", "searchPssMiB"] : []),
    ];
    console.log(
      "Medians",
      name,
      "(ms except memory)",
      Object.fromEntries(fields.map((field) => [field, median(field)])),
    );
  }
} finally {
  try {
    await browser?.close();
  } finally {
    try {
      if (profile) await rm(profile, { recursive: true, force: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
