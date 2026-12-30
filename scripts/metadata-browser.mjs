// Run from the repository root after npm ci: node scripts/metadata-browser.mjs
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
const dir = await mkdtemp(join(root, ".metadata-test-"));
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

  const dbPages = () =>
    p.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("vitrine");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        return await new Promise((resolve, reject) => {
          const request = db
            .transaction("pieces")
            .objectStore("pieces")
            .getAllKeys();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      } finally {
        db.close();
      }
    });
  const before = await dbPages();
  await p.locator(".vt-volume").first().click();
  await button(p, "Series details").click();
  const modal = p.getByRole("dialog");
  const field = (name) => modal.getByLabel(name, { exact: true });
  const layout = async (width) => {
    await p.setViewportSize({ width, height: 700 });
    assert.ok(
      await modal.evaluate(
        (node) =>
          node.clientWidth >= node.scrollWidth &&
          node.getBoundingClientRect().left >= 0 &&
          node.getBoundingClientRect().right <= window.innerWidth &&
          node.getBoundingClientRect().bottom <= window.innerHeight,
      ),
      "Overflow at " + width,
    );
  };
  await field("Alternate title").fill("Ironblade");
  await field("Author").fill("Lucia Alvarez");
  await field("Artist").fill("Indigo Chen");
  await field("Tags").fill("Swordplay, #Drama, swordplay");
  await field("Publication status").selectOption("On hiatus");
  await field("Series notes").fill("Illustrated gazetteer");
  await layout(1280);
  await layout(320);
  await button(p, "Story arcs (0)").click();
  await button(p, "Add arc").click();
  await field("Arc name").fill("Harbour Siege");
  await button(p, "Save details").click();
  await modal
    .getByRole("alert")
    .filter({ hasText: /at least one chapter/ })
    .waitFor();
  await field("From").selectOption({ label: "Chapter 2" });
  await field("Through").selectOption({ label: "Chapter 4" });
  await button(p, "Add range").click();
  await field("Chapter 3").uncheck();
  await layout(320);
  await button(p, "Add arc").click();
  await field("Arc name").fill("Aftermath");
  await field("Find chapter").fill("Chapter 4");
  await field("Chapter 4").check();
  await field("Find chapter").fill("");
  await field("Chapter 6").check();
  await layout(1280);
  await button(p, "Save details").click();
  await modal.waitFor({ state: "hidden" });
  await p.reload();
  const search = p.locator("#search");
  for (const term of [
    "title:ironblade",
    "author:lucia",
    "artist:chen",
    "#Drama",
    "status:hiatus",
    "notes:gazetteer",
    "alvarez",
  ]) {
    await search.fill(term);
    await p.locator(".vt-series").first().waitFor();
    assert.equal(await p.locator(".vt-series").count(), 1, term);
    assert.equal(await p.locator(".vt-chapter").count(), 8, term);
  }
  assert.equal(await p.locator(".vm-tag").count(), 2);
  const labels = () => p.locator(".vt-chapter .truncate").allTextContents();
  await search.fill("arc:harbour");
  assert.deepEqual(await labels(), ["Chapter 2", "Chapter 4"]);
  await search.fill("Aftermath");
  assert.deepEqual(await labels(), ["Chapter 4", "Chapter 6"]);
  await p.locator(".vm-links summary").filter({ hasText: "Aftermath" }).click();
  await button(p, "Chapter 6").click();
  await p.locator(".vr h2").filter({ hasText: "Chapter 6" }).waitFor();
  await p.getByText("1 of 6", { exact: true }).waitFor();
  await button(p, "Library").click();
  await button(p, "Series details").click();
  await button(p, "Story arcs (2)").click();
  assert.equal(
    await modal.getByRole("checkbox").count(),
    8,
    "Filtered search must not hide chapters from the editor",
  );
  await field("Arc name").fill("Harbour Watch");
  await field("Choose story arc").selectOption({ label: "Aftermath" });
  p.once("dialog", (dialog) => dialog.accept());
  await button(p, "Remove arc").click();
  await button(p, "Save details").click();
  await search.fill("arc:harbour watch");
  assert.deepEqual(await labels(), ["Chapter 2", "Chapter 4"]);
  await search.fill("arc:aftermath");
  assert.equal(await p.locator(".vt-chapter").count(), 0);
  assert.deepEqual(await dbPages(), before);
  console.log(
    "PASS responsive series metadata and search, persistent overlapping arcs, chapter selection and reading, rename, safe arc removal.",
  );

  const preferences = (page) =>
    page.evaluate(() => localStorage.getItem("vitrine-series-meta-v1"));
  const expected = await preferences(p);
  assert.ok(expected);
  await button(p, "Cabinet backup").click();
  const [download] = await Promise.all([
    p.waitForEvent("download"),
    button(p, "Download backup").click(),
  ]);
  const backup = join(dir, "metadata.vitrine");
  await download.saveAs(backup);
  const restored = await freshCabinet();
  assert.equal(await preferences(restored), null);
  await button(restored, "Cabinet backup").click();
  await restored.locator("input[accept='.vitrine']").setInputFiles(backup);
  await restored.getByText(/Verified 144 pages/).waitFor();
  await button(restored, "Restore into empty cabinet").click();
  await restored.locator(".vt-volume").first().waitFor();
  assert.equal(await preferences(restored), expected);
  await restored.locator("#search").fill("arc:harbour watch");
  assert.deepEqual(
    await restored.locator(".vt-chapter .truncate").allTextContents(),
    ["Chapter 2", "Chapter 4"],
  );
  assert.deepEqual(errors, []);
  console.log(
    "PASS series metadata and arc membership restored to a clean profile through a downloaded backup.",
  );
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
