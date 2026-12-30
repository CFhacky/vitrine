// Optional Reader round trip. Supply the uncompressed tessdata_fast 4.1.0 files.
// VITRINE_BROWSER=chromium node scripts/ocr-reader.mjs fra.traineddata spa.traineddata [--chapter]
import JSZip from "jszip";
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { launchFixtureBrowser } from "./fixture-browser.mjs";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const [fra, spa] = process.argv.slice(2);
const count = process.argv.includes("--chapter") ? 3 : 1;
if (!fra || !spa) throw Error("Supply French and Spanish .traineddata files in that order.");
const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".text-search-test-"));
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
    import {getCabinetSnapshot, pieceBlob} from "../src/lib/cabinet-store";
    window.cabinet = {getCabinetSnapshot,pieceBlob};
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
  browser = await launchFixtureBrowser();
  const errors = [];

  async function freshCabinet() {
    const context = await browser.newContext({
      offline: process.env.VITRINE_BROWSER !== "firefox",
      serviceWorkers: "block",
      viewport: { width: 320, height: 700 },
      acceptDownloads: true,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on("pageerror", (error) => errors.push(error.message));
    // WebKit routes local blob URLs too. Never abort the reader’s own images.
    await context.route(/^(?!blob:)/, async (route) => {
      const url = new URL(route.request().url());
      if (
        url.origin !== origin ||
        url.pathname.includes("traineddata") ||
        !(url.pathname === "/" || /^\/assets\/[A-Za-z0-9._-]+$/.test(url.pathname))
      ) {
        errors.push("Unexpected URL: " + url.origin + url.pathname);
        return route.abort();
      }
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
  async function inspect(page, words, model, language) {
    await page
      .getByRole("button", { name: /^(Start reading|Resume)$/ })
      .first()
      .click();
    const search = button(page, "Search page text");
    const panel = page.getByRole("dialog", { name: "Search page text" });
    await search.click();
    if (model) {
      const summary = panel.getByText(/^OCR language · /);
      const input = panel.getByLabel("Local language model");
      const choose = async () => {
        await summary.press("Enter");
        await input.setInputFiles(model);
        await panel.getByText(language + " model verified.").waitFor();
        assert.equal(await summary.textContent(), "OCR language · " + language);
        assert.ok(await button(panel, "Recognize this page").isEnabled());
      };
      await choose();
      assert.equal(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
      await page.keyboard.press("Escape");
      await panel.waitFor({ state: "hidden" });
      await search.click();
      assert.equal(await summary.textContent(), "OCR language · English");
      await choose();
      // The checked copy must survive loss of the original file after selection.
      await input.evaluate((element) => {
        element.files[0].arrayBuffer = async () => {
          throw new DOMException("Fixture media removed", "NotFoundError");
        };
      });
      await button(panel, "Recognize this page").click();
      if (count > 1) {
        // The first commit updates the reader while the dialog stays open.
        // Keep the verified model and exclude the page that already has text.
        await panel.getByText("Recognition finished.").waitFor({ timeout: 30000 });
        assert.equal(await summary.textContent(), "OCR language · " + language);
        await panel.getByText("Recognize chapter text", { exact: true }).press("Enter");
        const start = button(panel, "Start chapter recognition");
        assert.ok(await start.getAttribute("aria-describedby"));
        assert.match(
          await start.evaluate(
            (el) => document.getElementById(el.getAttribute("aria-describedby")).textContent,
          ),
          new RegExp("Process 2 pages in this chapter using " + language),
        );
        await page.keyboard.press("Tab");
        assert.ok(
          await start.evaluate((el) => {
            const box = el.getBoundingClientRect();
            return (
              el === document.activeElement &&
              box.left >= 0 &&
              box.right <= innerWidth &&
              box.top >= 0 &&
              box.bottom <= innerHeight
            );
          }),
        );
        await page.keyboard.press("Enter");
        await panel
          .getByText("Chapter recognition finished. 2 pages saved.")
          .waitFor({ timeout: 60000 });
        assert.ok(
          await panel.getByRole("searchbox").evaluate((el) => document.activeElement === el),
        );
        assert.equal(await start.count(), 0);
      }
    }
    await panel.getByText("This page · OCR").waitFor({ timeout: 30000 });
    assert.equal(await button(panel, "Recognize this page").count(), 0);
    await panel.getByRole("searchbox").fill(words.join(" ").normalize("NFD").toUpperCase());
    assert.equal(await panel.getByRole("listitem").count(), count);
    assert.deepEqual(
      await panel.locator("mark").allTextContents(),
      Array(count).fill(words.join(" ")),
    );
    await panel
      .getByRole("button", { name: /Preview highlights/ })
      .last()
      .click();
    await panel.getByRole("img").evaluate((img) => img.decode());
    assert.equal(await panel.locator(".vt-search-image span").count(), 2);
    assert.equal(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
    return page.evaluate(async () => {
      const pieces = window.cabinet
        .getCabinetSnapshot()
        .pieces.slice()
        .sort((a, b) => a.order - b.order);
      return Promise.all(
        pieces.map(async (piece) => {
          const bytes = await window.cabinet.pieceBlob(piece.id).arrayBuffer();
          return { id: piece.id, text: piece.pageText, bytes: Array.from(new Uint8Array(bytes)) };
        }),
      );
    });
  }
  for (const [model, words, language] of [
    [fra, ["café", "déjà"], "French"],
    [spa, ["niño", "café"], "Spanish"],
  ]) {
    const source = await freshCabinet();
    const png = await source.evaluate(
      ({ words, count }) => {
        const canvas = document.createElement("canvas");
        canvas.width = 240;
        canvas.height = 360;
        const ctx = canvas.getContext("2d");
        return Array.from({ length: count }, (_, index) => {
          ctx.fillStyle = "#fffef9";
          ctx.fillRect(0, 0, 240, 360);
          ctx.fillStyle = "#182835";
          ctx.font = "bold 34px sans-serif";
          words.forEach((word, i) => ctx.fillText(word, 50, 85 + 78 * i + index * 4));
          return canvas.toDataURL().split(",")[1];
        });
      },
      { words, count },
    );
    const bytes = png.map((data) => Buffer.from(data, "base64"));
    const zip = new JSZip();
    bytes.forEach((data, index) => zip.file("Chapter 1/" + (index + 1) + ".png", data));
    await source.locator('input[accept*=".cbz"]').setInputFiles({
      name: "Language.cbz",
      mimeType: "application/zip",
      buffer: await zip.generateAsync({ type: "nodebuffer" }),
    });
    await source.locator(".vt-volume").first().waitFor();
    const original = await inspect(source, words, model, language);
    assert.deepEqual(
      original.map((row) => Buffer.from(row.bytes)),
      bytes,
    );
    await source.reload();
    await button(source, "Cabinet backup").click();
    const [backup] = await Promise.all([
      source.waitForEvent("download"),
      button(source, "Download backup").click(),
    ]);
    const target = await freshCabinet();
    await button(target, "Cabinet backup").click();
    await target.locator("input[accept='.vitrine']").setInputFiles(await backup.path());
    await button(target, "Restore into empty cabinet").click();
    await target.locator(".vt-volume").first().waitFor();
    await target.reload();
    assert.deepEqual(await inspect(target, words), original);
    assert.deepEqual(errors, []);
    console.log(
      "PASS 320px language picker, reset, OCR and fresh backup restore with original bytes, ID, phrase and highlights",
      words,
      count,
      "page(s)",
    );
    await source.context().close();
    await target.context().close();
  }
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
