// Run from the repository root after npm ci: node scripts/stitch-browser.mjs
// Uses installed Chrome. Set VITRINE_BROWSER=chromium for Playwright's own browser.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import { transferEditions } from "./stitch-editions.mjs";
import { chromium } from "playwright";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".stitch-test-"));
const origin = "https://vitrine.test";
let browser;
try {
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
    const context = await browser.newContext({
      viewport: { width: 1280, height: 844 },
      acceptDownloads: true,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    // Cold profile navigation can outlast an interaction under parallel builds.
    // Keep the ten-second interaction and assertion limit.
    page.setDefaultNavigationTimeout(30000);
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
  // Two ordinary pages bracket the split. A stale resume or cover must not
  // accidentally pass by falling back to the first page.
  const images = await p.evaluate(() =>
    [770, 500, 240, 790].map((height, i) => {
      const canvas = document.createElement("canvas");
      canvas.width = 500;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = ["#993322", "#113344", "#884400", "#118855"][i];
      ctx.fillRect(0, 0, canvas.width, height);
      return canvas.toDataURL().split(",")[1];
    }),
  );
  const zip = new JSZip();
  images.forEach((data, i) => zip.file(i + 1 + ".png", data, { base64: true }));
  await p.locator('input[accept*=".cbz"]').setInputFiles({
    name: "Split study.cbz",
    mimeType: "application/zip",
    buffer: await zip.generateAsync({ type: "nodebuffer" }),
  });
  const click = (name) => button(p, name).click();
  const at = (n, count) =>
    p.getByText(n + " of " + count, { exact: true }).waitFor();
  const thumbs = p.locator("button[data-piece]");
  const ids = () =>
    thumbs.evaluateAll((els) => els.map((el) => el.dataset.piece));
  async function checkOriginals() {
    assert.deepEqual(await ids(), originals);
    const hashes = await thumbs.locator("img").evaluateAll((els) =>
      Promise.all(
        els.map(async (el) => {
          const bytes = await (await fetch(el.src)).arrayBuffer();
          return Array.from(
            new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
          );
        }),
      ),
    );
    assert.deepEqual(
      hashes,
      images.map((image) =>
        Array.from(
          createHash("sha256").update(Buffer.from(image, "base64")).digest(),
        ),
      ),
    );
  }
  async function expand() {
    await p.locator(".vt-volume").click();
    await p.locator(".vt-chapter > button[aria-expanded]").click();
    await thumbs.first().waitFor();
  }
  async function checkCover(height) {
    // The load event precedes the Web Lock and IndexedDB startup checks.
    // Keep their readiness deadline separate from the image assertions.
    try {
      await p.locator(".vt-volume").waitFor({ state: "attached", timeout: 30000 });
    } catch (cause) {
      const opening = await p.getByText("Opening cabinet…", { exact: true }).count();
      const stage = opening ? "still checking restore recovery" : "gallery absent";
      throw new Error("Cabinet reload failed (" + stage + "). " + errors.join(", "), { cause });
    }
    for (const selector of [".vt-cover img", ".vt-feature-art"]) {
      const image = p.locator(selector);
      assert.equal(await image.count(), 1, selector);
      await image.scrollIntoViewIfNeeded();
      assert.equal(
        await image.evaluate(async (el) => {
          await el.decode();
          return el.naturalHeight;
        }),
        height,
        selector,
      );
    }
  }
  async function verifyCabinet() {
    await click("Cabinet backup");
    await click("Verify cabinet");
    const report = p.getByText(/^Checked \d+ pages and/);
    await report.waitFor();
    assert.match(
      await report.innerText(),
      /\. 0 findings\. 0 without an original checksum\./,
    );
    await p.keyboard.press("Escape");
    await report.waitFor({ state: "hidden" });
  }
  const prefs = () =>
    p.evaluate(() => ({
      covers: JSON.parse(localStorage.getItem("vitrine-covers")),
      notes: JSON.parse(localStorage.getItem("vitrine-notebook-v1")),
      progress: JSON.parse(localStorage.getItem("vitrine-progress")),
    }));
  const upper = "Chimney smoke";
  const lower = "Paving stones";
  const full = "Two panels together";
  async function save(text) {
    await click("Notebook");
    if (text === full) await click("Joined page");
    const editor = p.getByLabel("Page note");
    assert.equal(await editor.inputValue(), "");
    await editor.fill(text);
    await p.getByLabel("Tags", { exact: true }).fill(text.split(" ")[0]);
    await click("Save note");
    await p.getByText("Note saved.", { exact: true }).waitFor();
    await click("Close notebook");
  }
  async function jump(text, n, count) {
    // Navigate away first, so that a no-op click on a stale note fails.
    await p.getByRole("slider", { name: "Page" }).press("Home");
    await at(1, count);
    await click("Notebook");
    const entry = p.locator(".vn-entry").filter({ hasText: text });
    assert.equal(await entry.count(), 1, text);
    assert.equal(await entry.isEnabled(), true, text);
    await entry.click();
    await at(n, count);
    assert.equal(
      await button(p, "Bookmark").getAttribute("aria-pressed"),
      "true",
    );
  }
  async function inspectNotes(notes) {
    await click("Notebook");
    assert.equal(await p.locator(".vn-entry").count(), 3);
    for (const [id, text] of notes) {
      const joinedView = notes.length === 3;
      const name = id === joined ? (joinedView ? "Joined page" : "Previous join 2") :
        joinedView ? (id === originals[1] ? "Top" : "Bottom") : "Page";
      await click(name);
      assert.equal(await p.getByLabel("Page note").inputValue(), text);
      assert.equal(
        await p.getByLabel("Tags", { exact: true }).inputValue(),
        text.split(" ")[0],
      );
    }
    await click("Close notebook");
  }
  await expand();
  const originals = await ids();
  assert.equal(originals.length, 4);
  await thumbs.nth(1).click();
  await click("Set cover");
  await p.reload();
  await checkCover(500);
  await click("Start reading");
  await click("Next page");
  await at(2, 4);
  await save(upper);
  await click("Next page");
  await at(3, 4);
  await save(lower);
  const before = await prefs();
  assert.equal(before.progress.history[0], originals[2]);
  assert.deepEqual(
    before.progress.bookmarks.slice().sort(),
    originals.slice(1, 3).sort(),
  );
  assert.deepEqual(
    before.notes.map((row) => row.id),
    [originals[2], originals[1]],
  );
  await p.reload();
  await expand();
  await p.setViewportSize({width:320,height:720});
  await click("Review seams");
  await p.getByText("Colour break",{exact:true}).waitFor();
  await p.getByText(/119 of 255.*100% of columns/).waitFor();
  const preview = p.getByLabel("Seam image",{exact:true}).locator("canvas");
  assert.deepEqual(await preview.evaluate(canvas => {
    const ctx = canvas.getContext("2d");
    return [99,100].map(y => Array.from(ctx.getImageData(0,y,1,1).data));
  }),[[17,51,68,255],[136,68,0,255]]);
  await p.getByLabel("Show at actual size").check();
  assert.equal(await preview.evaluate(canvas => canvas.getBoundingClientRect().width),500);
  assert.ok(await p.locator(".vs-window").evaluate(el=>el.scrollWidth<=el.clientWidth));
  await click("Close review");
  await p.setViewportSize({width:1280,height:844});
  await checkOriginals();
  assert.deepEqual(await prefs(),before);
  console.log("PASS mobile seam comparison, 1:1 pixel preview, mismatch warning and cancellation.");
  // Abort after the replacement write succeeds but before commit. At this
  // point both original deletes have already executed in the transaction.
  await p.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (row, ...args) {
      const request = original.call(this, row, ...args);
      if (this.name === "pieces" && row.originals?.length === 2) {
        IDBObjectStore.prototype.put = original;
        this.transaction.addEventListener("abort", () => {
          window.stitchAborted = true;
        });
        request.addEventListener("success", () => this.transaction.abort());
      }
      return request;
    };
  });
  await click("Stitch 1 split pages");
  await p.waitForFunction(() => window.stitchAborted);
  await button(p, "Stitch 1 split pages").waitFor();
  assert.equal(await button(p, "Undo").count(), 0);
  await checkOriginals();
  await p.reload();
  await expand();
  await checkOriginals();
  assert.deepEqual(await prefs(), before);
  console.log(
    "PASS injected stitch abort retained all four IDs, image bytes, cover, notes and progress across restart.",
  );
  await click("Review seams");
  await click("Stitch this pair");
  await click("Undo");
  await thumbs.nth(3).waitFor();
  await checkOriginals();
  assert.deepEqual(await prefs(), before);
  // A reload can finish before restore recovery releases the library.
  // Keep recovery pending until the loading state has been observed.
  const peer = await p.context().newPage();
  await peer.route("**/*", (route) =>
    route.fulfill({ contentType: "text/html", body: "Lock owner" }),
  );
  await peer.goto(origin);
  await peer.evaluate(() => new Promise(held => {
    void navigator.locks.request("vitrine-restore", () => new Promise(resolve => {
      window.release = resolve;
      held();
    }));
  }));
  await p.reload();
  await p.getByText("Opening cabinet…", { exact: true }).waitFor();
  assert.equal(await p.locator(".vt-cover img").count(), 0);
  await peer.evaluate(() => window.release());
  await peer.close();
  await checkCover(500);
  console.log("PASS post-Undo gallery and exact cover recovered after a peer released the restore lock.");
  await click("Resume");
  await at(3, 4);
  await p.reload();
  await expand();
  await click("Stitch 1 split pages");
  await button(p, "Restore split originals").waitFor();
  const joined = (await ids())[1];
  await p.reload();
  await checkCover(740);
  await verifyCabinet();
  await click("Resume");
  await at(2, 3);
  await jump(upper, 2, 3);
  await jump(lower, 2, 3);
  await save(full);
  await p.reload();
  await click("Resume");
  await at(2, 3);
  await jump(full, 2, 3);
  await inspectNotes([
    [originals[1], upper],
    [originals[2], lower],
    [joined, full],
  ]);
  await p.reload();
  await expand();
  await click("Restore split originals");
  await thumbs.nth(3).waitFor();
  await checkOriginals();
  await p.reload();
  await checkCover(500);
  const after = await prefs();
  await verifyCabinet();
  assert.deepEqual(
    after.progress.bookmarks.slice().sort(),
    [...before.progress.bookmarks, joined].sort(),
  );
  assert.equal(after.notes.length, 3);
  assert.equal(after.notes.find((note) => note.id === joined)?.text, full);
  for (const original of before.notes)
    assert.deepEqual(
      after.notes.find((note) => note.id === original.id),
      original,
    );
  await click("Resume");
  await at(2, 4);
  await jump(upper, 2, 4);
  await jump(lower, 3, 4);
  await jump(full, 2, 4);
  await inspectNotes([
    [originals[1], upper],
    [joined, full],
  ]);
  await transferEditions({ page: p, freshCabinet, button, dir, images, originals, joined });
  assert.deepEqual(errors, []);
  console.log(
    "PASS split page notes, bookmarks, cover, resume, navigation and persistent restore.",
  );
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
