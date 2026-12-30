// Run from the repository root after npm ci: node scripts/text-search-browser.mjs
// Uses installed Chrome. Set VITRINE_BROWSER=chromium for Playwright's own browser.
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".text-search-test-"));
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
  // Exercise the cancellation boundary deterministically without a language model.
  await writeFile(
    join(dir, "ocr.ts"),
    `
    export async function recognizePage(current, signal, progress) {
      progress("Recognizing " + current.id);
      await new Promise((_,reject)=>signal.addEventListener("abort", ()=>{
        window.cancellations = (window.cancellations || 0) + 1;
        reject(signal.reason);
      }, {once:true}));
    }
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
        "@/lib/local-ocr": join(dir, "ocr.ts"),
        "@/lib/gather.functions": join(dir, "source.ts"),
        "@": join(root, "src"),
      },
    },
  });
  browser = await chromium.launch({
    channel: process.env.VITRINE_BROWSER || "chrome",
    headless: true,
  });
  const errors = [];
  async function freshCabinet(options = {}) {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 844 },
      acceptDownloads: true,
      ...options,
    });
    page.setDefaultTimeout(10000);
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
    await page.goto(origin);
    await page.waitForSelector('button[aria-label="Cabinet backup"]:enabled');
    return page;
  }
  const button = (page, name) => page.getByRole("button", { name, exact: true });
  const p = await freshCabinet();
  await p.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("vitrine");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const canvas = document.createElement("canvas");
    canvas.width = 240;
    canvas.height = 360;
    const ctx = canvas.getContext("2d");
    const pages = [];
    for (const series of ["Ash", "Orchard"]) {
      for (let chapter = 1; chapter <= 2; chapter++)
        for (let i = 1; i <= 5; i++) {
          const id = series + chapter + i;
          const target = id === "Orchard23";
          const stale = id === "Ash13";
          const words = target || stale ? ["Red", "fox"] : ["Blue", "hare"];
          ctx.fillStyle = "#f9f4e6";
          ctx.fillRect(0, 0, 240, 360);
          ctx.fillStyle = "#213028";
          ctx.font = "18px serif";
          words.forEach((word, index) => ctx.fillText(word, 24 + 60 * index, 94));
          ctx.fillText(id, 24, 230);
          const blob = await new Promise((resolve) => canvas.toBlob(resolve));
          const digest = Array.from(
            new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())),
            (b) => b.toString(16).padStart(2, "0"),
          ).join("");
          pages.push({
            id,
            shelfId: series,
            title: id,
            artist: "",
            tags: [],
            notes: "",
            sourcePage: "https://example.org/" + series + "-chapter-" + chapter + "/",
            imageUrl: "https://example.org/" + id + ".png",
            host: "example.org",
            width: 240,
            height: 360,
            mime: "image/png",
            blob,
            bytes: blob.size,
            savedAt: chapter * 100 + i,
            order: chapter * 100 + i,
            sourceDigest: digest,
            pageText:
              i === 1 && chapter === 1
                ? undefined
                : {
                    digest: stale ? "0".repeat(64) : digest,
                    source: target ? "ocr" : "pdf",
                    boxes: words.map((text, index) => ({
                      text,
                      x: 0.1 + 0.25 * index,
                      y: 0.2,
                      w: 0.2,
                      h: 0.08,
                    })),
                  },
          });
        }
    }
    const t = db.transaction(["shelves", "pieces"], "readwrite");
    for (const id of ["Ash", "Orchard"])
      t.objectStore("shelves").put({ id, name: id, createdAt: 1 });
    pages.forEach((page) => t.objectStore("pieces").put(page));
    await new Promise((resolve, reject) => {
      t.oncomplete = resolve;
      t.onabort = () => reject(t.error);
    });
    db.close();
  });
  await p.reload();
  await p.setViewportSize({ width: 320, height: 700 });
  await button(p, "Start reading").click();
  assert(await p.locator("header.vr-tools").evaluate((el) => el.scrollWidth <= el.clientWidth));
  const search = button(p, "Search page text");
  const panel = p.getByRole("dialog", { name: "Search page text" });
  const query = panel.getByRole("searchbox", { name: "Find words or a phrase" });
  await search.click();
  await query.waitFor();
  assert(await query.evaluate((el) => el === document.activeElement));
  await panel.getByText("17 pages indexed").waitFor();
  await button(panel, "Recognize this page").click();
  await panel.getByText(/Recognizing .*11/).waitFor();
  await button(panel, "Cancel recognition").click();
  await panel.getByText("Recognition cancelled.").waitFor();
  await button(panel, "Recognize this page").click();
  await p.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  await p.waitForFunction(() => window.cancellations === 2);
  await p.waitForFunction(
    () => document.activeElement?.getAttribute("aria-label") === "Search page text",
  );
  await search.click();
  await query.fill("blue");
  const hits = panel.getByRole("listitem");
  assert.equal(await hits.count(), 12);
  await button(panel, "Show more pages").click();
  assert.equal(await hits.count(), 16);
  await query.fill("RED   FOX");
  assert.equal(await hits.count(), 1);
  assert.equal(await panel.locator("mark").textContent(), "Red fox");
  await panel.getByRole("button", { name: /Preview highlights on Orchard/ }).click();
  await panel.getByRole("img").evaluate((img) => img.decode());
  for (const width of [320, 1280]) {
    await p.setViewportSize({ width, height: 700 });
    assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth));
    const offsets = await panel.locator(".vt-search-image").evaluate((el) => {
      const rect = el.querySelector("img").getBoundingClientRect();
      return Array.from(el.querySelectorAll("span"), (span) => {
        const box = span.getBoundingClientRect();
        return [
          (box.left - rect.left) / rect.width,
          (box.top - rect.top) / rect.height,
          box.width / rect.width,
          box.height / rect.height,
        ].map((value) => Math.round(value * 100));
      });
    });
    assert.deepEqual(offsets, [
      [10, 20, 20, 8],
      [35, 20, 20, 8],
    ]);
  }
  await panel.getByRole("button", { name: /Open page · Orchard · Chapter 2 · p. 3/ }).click();
  await panel.waitFor({ state: "hidden" });
  await p
    .locator(".vr h2")
    .filter({ hasText: /Orchard.*Chapter 2/ })
    .waitFor();
  assert.match(await p.locator(".vr output").textContent(), /^3/);
  await search.click();
  await panel.getByText("This page · OCR").waitFor();
  assert.equal(await button(panel, "Recognize this page").count(), 0);
  await query.fill("Blue hare");
  await panel.getByRole("button", { name: /Open page · Ash · Chapter 1 · p. 2/ }).click();
  await p
    .locator(".vr h2")
    .filter({ hasText: /Ash.*Chapter 1/ })
    .waitFor();
  assert.match(await p.locator(".vr output").textContent(), /^2/);
  assert.deepEqual(errors, []);
  console.log(
    "PASS offline PDF/OCR search, stale exclusion, pagination, aligned highlights, keyboard focus, cross-series navigation and mocked OCR cancellation.",
  );
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
