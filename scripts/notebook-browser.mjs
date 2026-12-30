// Run from the repository root after npm ci: node scripts/notebook-browser.mjs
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
const dir = await mkdtemp(join(root, ".notebook-test-"));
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
  browser = await chromium.launch({
    channel: process.env.VITRINE_BROWSER || "chrome",
    headless: true,
  });
  const errors = [];
  async function freshCabinet() {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 844 },
      acceptDownloads: true,
    });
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
    await page.goto(origin);
    await page.waitForSelector('button[aria-label="Cabinet backup"]:enabled');
    return page;
  }
  const button = (page, name) =>
    page.getByRole("button", { name, exact: true });
  const p = await freshCabinet();
  await p.evaluate(async () => {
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
      const names = ["Ash & Iron", "The Blue Orchard", "The Long Crossing"];
      const rows = [];
      for (let s = 1; s <= names.length; s++) {
        for (let n = 1; n <= 8; n++)
          for (let j = 1; j <= 6; j++) {
            const id = [s, n, j].join("-");
            ctx.fillStyle = ["#b5301d", "#1f6182", "#967420"][s - 1];
            ctx.fillRect(0, 0, 240, 360);
            ctx.fillStyle = "white";
            ctx.font = "16px serif";
            ctx.fillText(id, 20, 55);
            const blob = await new Promise((r) => canvas.toBlob(r));
            rows.push({
              id,
              shelfId: "s" + s,
              title: "Chapter " + n + " image " + j,
              artist: "",
              notes: "",
              tags: [],
              sourcePage:
                "https://example.org/comic/book" + s + "-chapter-" + n + "/",
              imageUrl: "https://example.org/" + s + "/" + n + "/" + j + ".png",
              host: "example.org",
              width: 240,
              height: 360,
              mime: "image/png",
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
    } finally {
      db.close();
    }
  });
  await p.reload();
  await p.locator(".vt-volume").first().waitFor();
  assert.equal(await p.locator(".vt-volume").count(), 3);

  await p.setViewportSize({ width: 320, height: 700 });
  await button(p, "Start reading").click();
  const zoomCheck = async (percent) => {
    assert.equal(await button(p, "Reset zoom").textContent(), percent + "%");
    assert.equal(await p.locator(".vr-tools").first().evaluate(el=>el.scrollWidth <= el.clientWidth), true);
    const metrics = await p.locator(".vr-stage").evaluate(el => ({
      overflow: el.scrollWidth > el.clientWidth,
      scale: el.querySelector("img").getBoundingClientRect().width / el.clientWidth,
      pan: el.scrollLeft,
    }));
    assert.equal(metrics.overflow, percent > 100);
    return metrics;
  };
  await button(p, "Reading settings").click();
  await button(p, "Zoom in").click();
  const mobile = await zoomCheck(125);
  assert.ok(mobile.scale > 1.2 && mobile.pan > 0);
  await button(p, "Zoom out").click();
  await zoomCheck(100);
  await button(p, "Zoom in").click();
  await button(p, "Reset zoom").click();
  await zoomCheck(100);
  await button(p, "Done").click();
  await p.setViewportSize({ width:1280, height:844 });
  await p.keyboard.press("=");
  await p.keyboard.press("+");
  const desktop = await zoomCheck(150);
  await p.keyboard.press("Shift+ArrowRight");
  assert.ok((await zoomCheck(150)).pan > desktop.pan);
  await p.keyboard.press("-");
  await zoomCheck(125);
  await p.keyboard.press("0");
  await zoomCheck(100);
  await button(p, "Reading settings").click();
  await p.getByLabel("Layout").selectOption("spread");
  await button(p, "Done").click();
  await button(p,"Next page").click();
  await button(p,"Zoom in").click();
  await zoomCheck(125);
  assert.equal(await p.locator(".vr-pages img").count(),2);
  await button(p,"Reset zoom").click();
  await button(p,"Previous page").click();
  await button(p,"Reading settings").click();
  await p.getByLabel("Layout").selectOption("scroll");
  await button(p, "Done").click();
  await button(p,"Zoom in").click();
  await button(p,"Zoom in").click();
  await zoomCheck(150);
  assert.equal(await p.locator(".vr-pages img").count(),6);
  await button(p,"Reset zoom").click();
  await button(p,"Reading settings").click();
  await p.getByLabel("Layout").selectOption("single");
  await button(p, "Done").click();
  await p.setViewportSize({ width: 320, height: 700 });
  console.log("PASS mobile zoom settings, desktop shortcuts and keyboard panning, facing and continuous zoom.");
  await button(p, "Notebook").click();
  await p.getByLabel("Page note").fill("Weathervane");
  await p.getByLabel("Tags", { exact: true }).fill("tower, Night, tower");
  await button(p, "Save note").click();
  await p.getByText("Note saved.", { exact: true }).waitFor();
  const [download] = await Promise.all([
    p.waitForEvent("download"),
    button(p, "Export all as Markdown").click(),
  ]);
  const content = await (
    await import("node:fs/promises")
  ).readFile(await download.path(), "utf8");
  assert.ok(
    content.includes("Weathervane") && content.includes("tower, Night"),
  );
  await button(p, "Close notebook").click();
  for(let n=0;n<6;n++) await button(p,"Next page").click();
  await p.locator(".vr h2").filter({ hasText: "Chapter 2" }).waitFor();
  await button(p, "Next page").click();
  await p.reload();
  await button(p, "Resume").click();
  await button(p, "Notebook").click();
  await p.getByLabel("Search bookmarks and notes").fill("night");
  await p.locator(".vn-entry").first().click();
  await p.getByText("1 of 6", { exact: true }).waitFor();
  await p.locator(".vr h2").filter({ hasText: "Chapter 1" }).waitFor();
  assert.equal(
    await button(p, "Bookmark").getAttribute("aria-pressed"),
    "true",
  );
  await button(p, "Notebook").click();
  assert.equal(await p.getByLabel("Page note").inputValue(), "Weathervane");
  assert.deepEqual(errors, []);
  console.log("PASS save, bookmark, export, reload, search, jump.");
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
