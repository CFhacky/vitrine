// Run from the repository root after npm ci: node scripts/library-browser.mjs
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
const dir = await mkdtemp(join(root, ".library-test-"));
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
  async function snapshot(page) {
    return page.evaluate(async () => {
      const request = (req) =>
        new Promise((resolve, reject) => {
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
      const db = await request(indexedDB.open("vitrine"));
      try {
        const rows = await request(
          db.transaction("pieces").objectStore("pieces").getAll(),
        );
        const shelves = await request(
          db.transaction("shelves").objectStore("shelves").getAll(),
        );
        const pages = await Promise.all(
          rows.map(async (row) => ({
            id: row.id,
            shelfId: row.shelfId,
            title: row.title,
            order: row.order,
            digest: Array.from(
              new Uint8Array(
                await crypto.subtle.digest(
                  "SHA-256",
                  await row.blob.arrayBuffer(),
                ),
              ),
            ),
          })),
        );
        return {
          shelves,
          pages,
          studio: localStorage.getItem("vitrine-studio-v1"),
          notes: localStorage.getItem("vitrine-notebook-v1"),
          cover: localStorage.getItem("vitrine-covers"),
          theme: localStorage.getItem("vitrine-theme"),
          progress: JSON.parse(
            localStorage.getItem("vitrine-progress") || "{}",
          ),
        };
      } finally {
        db.close();
      }
    });
  }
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
            // Distinct dimensions let us check the physical PDF order.
            canvas.width = 240 + j;
            ctx.fillStyle = ["#b5301d", "#1f6182", "#967420"][s - 1];
            ctx.fillRect(0, 0, canvas.width, 360);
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
              width: canvas.width,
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
  for (const view of ["Gallery view", "List view"]) {
    await button(p, view).click();
    for (const width of [320, 360, 390, 430, 768, 800, 1280]) {
      await p.setViewportSize({ width, height: 844 });
      const dimensions = await p.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        display: getComputedStyle(
          document.querySelector(".vt-chapter .truncate") || document.body,
        ).display,
        labels: Array.from(
          document.querySelectorAll(".vt-chapter .truncate"),
          (el) => [el.clientWidth, el.scrollWidth],
        ),
      }));
      assert.equal(dimensions.scroll, width, view + " overflow at " + width);
      if (view === "List view") {
        assert.equal(dimensions.labels.length, 24);
        assert.ok(
          dimensions.labels.every(([w, full]) => w > 0 && w >= full),
          "Chapter labels clipped at " + width + JSON.stringify(dimensions),
        );
      }
    }
  }
  console.log(
    "PASS gallery and list across seven widths (320 to 1280), all 24 chapter labels visible.",
  );
  await button(p, "Gallery view").click();
  await button(p, "Studio").click();
  await p.getByLabel("Volume title").fill("Volume Zero");
  await button(p, "Add Chapter 1").click();
  await button(p, "Add Chapter 2").click();
  await button(p, "Move Chapter 2 up").click();
  const beforeStudio = await snapshot(p);
  const arrange = "Arrange pages in Chapter 2";
  await p.setViewportSize({width:320,height:720});
  await button(p, arrange).click();
  await button(p, "Page 3, original 3").click();
  assert.ok(await p.locator(".vs-sheet").evaluate(el => el.scrollWidth <= el.clientWidth));
  await button(p, "Earlier").click();
  await button(p, "Page 2, original 3").waitFor();
  await button(p, "Undo").click();
  await button(p, "Page 3, original 3").waitFor();
  await p.getByLabel("Position", { exact:true }).fill("1");
  await button(p, "Move").click();
  await button(p, "Page 1, original 3").waitFor();
  await button(p, "Apply order").click();
  await p.getByLabel("PDF paper").selectOption("Letter");
  await p.getByLabel("Orientation").selectOption("landscape");
  await p.getByLabel("Minimum margin").selectOption("15");
  await p.getByText(/Lowest estimated resolution 49 ppi/).waitFor();
  assert.ok(await p.locator(".vs-window").evaluate(el => el.scrollWidth <= el.clientWidth));
  await p.setViewportSize({width:1280,height:844});
  await button(p, arrange).click();
  await button(p, "Library order").click();
  await button(p, "Page 1, original 1").waitFor();
  await button(p, "Cancel").click();
  await button(p, "Save volume").click();
  const orderedIds = [3,1,2,4,5,6].map(j => "1-2-" + j);
  assert.deepEqual(JSON.parse((await snapshot(p)).studio)[0].items[0].pageOrder, orderedIds);
  await p.reload();
  await button(p, "Studio").click();
  await button(p, arrange).click();
  await button(p, "Page 1, original 3").waitFor();
  await button(p, "Cancel").click();
  await button(p, "Save files").click();
  await button(p, "Pack CBZ").click();
  const [cbz] = await Promise.all([
    p.waitForEvent("download"),
    p.getByRole("link", {name: "Save CBZ"}).click(),
  ]);
  const book = join(dir,"Volume-Zero.cbz");
  await cbz.saveAs(book);
  await button(p,"Close save dialog").click();
  const {readFile} = await import("node:fs/promises");
  const {default: JSZip} = await import("jszip");
  const zip = await JSZip.loadAsync(await readFile(book));
  const manifest = JSON.parse(await zip.file(/manifest\.json$/)[0].async("string"));
  assert.deepEqual(manifest.chapters.map(c => c.number),[2,1]);
  assert.ok(manifest.chapters[0].folder.startsWith("0001-"));
  const expected = orderedIds.map(id =>
    Buffer.from(beforeStudio.pages.find(row => row.id === id).digest).toString("hex"));
  const { createHash } = await import("node:crypto");
  assert.deepEqual(manifest.chapters[0].pages.map(row => row.sha256), expected);
  assert.deepEqual(await Promise.all(manifest.chapters[0].pages.map(async row =>
    createHash("sha256").update(await zip.file(row.file).async("nodebuffer")).digest("hex"))), expected);
  assert.deepEqual((await snapshot(p)).pages, beforeStudio.pages);
  const imported = await freshCabinet();
  await imported.locator('input[accept*=".cbz"]').setInputFiles(book);
  await imported.locator(".vt-volume").first().waitFor();
  const loaded = await snapshot(imported);
  assert.equal(loaded.pages.length,12);
  assert.deepEqual(loaded.pages.map(x=>Buffer.from(x.digest).toString("hex")).sort(),
    manifest.chapters.flatMap(ch=>ch.pages.map(page=>page.sha256)).sort());
  await imported.locator(".vt-volume").first().click();
  assert.match(await imported.locator(".vt-chapter").first().innerText(),/Chapter 2/);
  await imported.close();
  console.log("PASS custom Studio order, CBZ export, local reimport and 12 original image digests.");
  await p.getByLabel("Appearance").selectOption("midnight");
  await p.reload();
  await p.locator(".vt-volume").first().click();
  assert.equal(await p.locator("html").getAttribute("data-theme"), "midnight");
  await p.locator(".vt-chapter > button[aria-expanded]").first().click();
  await p.locator("button[data-piece]").nth(2).click();
  await button(p, "Set cover").click();
  await p.locator("#search").fill("image 3");
  await button(p, "Read").first().click();
  await p.getByText("3 of 6", { exact: true }).waitFor();
  assert.ok(await p.locator(".vt-masthead").isHidden());
  await button(p, "Notebook").click();
  await p.getByLabel("Page note").fill("Panel composition");
  await button(p, "Save note").click();
  await p.getByText("Note saved.", {exact:true}).waitFor();
  await button(p, "Close notebook").click();
  await button(p, "Library").click();
  await button(p, "Save").first().click();
  await button(p, "Close save dialog").click();
  const state = await snapshot(p);
  assert.equal(state.pages.length, 144);
  assert.match(state.notes,/Panel composition/);
  assert.match(state.studio,/Volume Zero/);
  assert.deepEqual(state.progress.exported, []);
  assert.equal(state.progress.history[0], "1-1-3");
  assert.equal(JSON.parse(state.cover).s1, "1-1-3");
  console.log(
    "PASS custom cover, page search in full chapter, and cancelling Save without recording exported pages.",
  );
  await button(p, "Cabinet backup").click();
  const [download] = await Promise.all([
    p.waitForEvent("download"),
    button(p, "Download backup").click(),
  ]);
  const backup = join(dir, "roundtrip.vitrine");
  await download.saveAs(backup);
  const restored = await freshCabinet();
  assert.equal((await snapshot(restored)).pages.length, 0);
  await button(restored, "Cabinet backup").click();
  await restored.locator("input[accept='.vitrine']").setInputFiles(backup);
  await restored.getByText(/Verified 144 pages/).waitFor();
  await button(restored, "Restore into empty cabinet").click();
  await restored.locator(".vt-volume").first().waitFor();
  assert.deepEqual(await snapshot(restored), state);
  assert.equal(
    await restored.locator("html").getAttribute("data-theme"),
    "midnight",
  );
  await button(restored, "Studio").click();
  await button(restored, arrange).click();
  await button(restored, "Page 1, original 3").waitFor();
  await button(restored, "Cancel").click();
  // Simulate a browser without a writable file picker. Capture its actual download.
  await restored.evaluate(() => {
    window.showSaveFilePicker = async () => { throw new Error("Use download"); };
  });
  const { PDFDocument } = await import("pdf-lib");
  async function readStudioPdf() {
    const [pdf] = await Promise.all([
      restored.waitForEvent("download"),
      button(restored, "Export PDF").click(),
    ]);
    return PDFDocument.load(await readFile(await pdf.path()));
  }
  assert.equal(await restored.getByLabel("PDF paper").inputValue(), "Letter");
  assert.equal(await restored.getByLabel("Orientation").inputValue(), "landscape");
  assert.equal(await restored.getByLabel("Minimum margin").inputValue(), "15");
  const printed = await readStudioPdf();
  assert.equal(printed.getPageCount(), 12);
  for (const sheet of printed.getPages())
    assert.deepEqual(sheet.getSize(), { width: 792, height: 612 });
  console.log("PASS Studio Letter landscape preset restored with 15 mm margin and 12 physical sheets.");
  await button(restored, "Studio").click();
  await restored.getByLabel("PDF paper").selectOption("image");
  await button(restored, "Save volume").click();
  const doc = await readStudioPdf();
  assert.deepEqual(doc.getPages().map(page => page.getWidth()),
    [243,241,242,244,245,246,241,242,243,244,245,246]);
  console.log("PASS mobile contact sheet, undo, cancel, saved placements, CBZ byte order, fresh restore and PDF page order.");
  // Change just one placement in a test copy. Never silently omit the
  // new page or publish the custom sequence against the wrong inventory.
  await restored.evaluate(() => {
    const projects = JSON.parse(localStorage.getItem("vitrine-studio-v1"));
    projects[0].items[0].pageOrder[0] = "missing-page";
    localStorage.setItem("vitrine-studio-v1", JSON.stringify(projects));
  });
  await button(restored, "Studio").click();
  await restored.getByText("Review order", { exact: true }).waitFor();
  assert.ok(await button(restored, "Save files").isDisabled());
  assert.ok(await button(restored, "Export PDF").isDisabled());
  await button(restored, arrange).click();
  await button(restored, "Apply order").click();
  assert.ok(await button(restored, "Export PDF").isEnabled());
  await button(restored, "Save volume").click();
  assert.equal(JSON.parse((await snapshot(restored)).studio)[0].items[0].pageOrder, undefined);
  await button(restored, "Close Studio").click();
  await button(restored, "Resume").click();
  await restored.getByText("3 of 6", { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log(
    "PASS real backup download, verification and restore in a clean browser context. All 144 page IDs, order, SHA-256 values, shelves, cover, theme and resume point match.",
  );
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
