// Run from the repository root after npm ci: node scripts/text-search-browser.mjs
// Uses installed Chrome. Set VITRINE_BROWSER=chromium for Playwright's own browser.
import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { launchFixtureBrowser } from "./fixture-browser.mjs";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".text-search-test-"));
const origin = "https://vitrine.test";
let browser;
const chapterRetry = process.argv.includes("--ocr-keyboard-chapter");
const keyboardSeries = chapterRetry || process.argv.includes("--ocr-keyboard-series");
const feedbackOnly = process.argv.includes("--ocr-feedback");
const models = process.argv.slice(2).filter(arg => !arg.startsWith("--"));
const chapterMode = process.argv.includes("--chapter");
async function exercise() {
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
  browser = await launchFixtureBrowser();
  const errors = [];
  const assets = new Set();
  const modelGate = Promise.withResolvers();
  const second = Promise.withResolvers();
  let modelRequests = 0;
  async function freshCabinet(options = {}) {
    const context = await browser.newContext({
      offline: process.env.VITRINE_BROWSER !== "firefox",
      serviceWorkers: "block",
      viewport: { width: 1280, height: 844 },
      acceptDownloads: true,
      ...options,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    page.on("pageerror", (error) => errors.push(error.message));
    // WebKit routes local blob URLs too. Never abort the reader’s own images.
    await context.route(/^(?!blob:)/, async (route) => {
      const url = new URL(route.request().url());
      if (
        url.origin !== origin ||
        !(url.pathname === "/" || /^\/assets\/[A-Za-z0-9._-]+$/.test(url.pathname))
      ) {
        errors.push("Unexpected URL: " + url.origin + url.pathname);
        return route.abort();
      }
      assets.add(url.pathname);
      // Hold actual model delivery until both cancellation paths run.
      if (url.pathname.endsWith(".gz")) {
        modelRequests++;
        if (keyboardSeries && modelRequests === 1) return route.fulfill({ status: 503 });
        if (modelRequests === 2) second.resolve();
        if (chapterMode ? modelRequests === 2 : modelRequests <= 2) await modelGate.promise;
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
  const p = await freshCabinet();
  await p.evaluate(async ({ chapterMode, keyboardSeries, chapterRetry }) => {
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
          // Chapter OCR leaves stale layers alone. Give that test a second
          // missing page while single-page recognition can repair a stale one.
          const secondPage = keyboardSeries && (chapterRetry ? id === "Ash12" : stale);
          if (id === "Ash11" || secondPage) {
            ctx.fillStyle = "#fffef9";
            ctx.fillRect(0, 0, 240, 360);
            ctx.fillStyle = "#182835";
            ctx.font = "bold 34px sans-serif";
            ctx.fillText(secondPage ? "NIGHT" : "MOON", 50, 85);
            ctx.fillText(secondPage ? "FALLS" : "VALLEY", 50, 163);
          }
          if (chapterMode && ["Ash12", "Ash14", "Ash15"].includes(id)) {
            ctx.fillStyle = "#fff";
            ctx.fillRect(0, 0, 240, 360);
            ctx.fillStyle = "#111";
            ctx.font = "bold 34px sans-serif";
            if (id !== "Ash15") ctx.fillText(id === "Ash12" ? "ORANGE" : "GREEN", 32, 100);
          }
          if (id === "Orchard24") {
            // Unspaced search across two extracted glyphs far apart on a tall page.
            words.push("日", "本");
            ctx.fillText("日", 24, 38);
            ctx.fillText("本", 84, 326);
          }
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
              (i === 1 && chapter === 1) || (chapterRetry && secondPage) || (chapterMode && ["Ash12", "Ash14", "Ash15"].includes(id))
                ? undefined
                : {
                    digest: stale ? "0".repeat(64) : digest,
                    source: target ? "ocr" : "pdf",
                    boxes: words.map((text, index) => ({
                      text,
                      x: 0.1 + 0.25 * (index % 2),
                      y: index === 2 ? 0.05 : index === 3 ? 0.85 : 0.2,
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
  }, { chapterMode, keyboardSeries, chapterRetry });
  await p.reload();
  await p.setViewportSize({ width: 320, height: 700 });
  await button(p, "Start reading").click();
  assert(await p.locator("header.vr-tools").evaluate((el) => el.scrollWidth <= el.clientWidth));
  const search = button(p, "Search page text");
  const panel = p.getByRole("dialog", { name: "Search page text" });
  const query = panel.getByRole("searchbox", { name: "Find words or a phrase" });
  await search.press("Enter");
  await query.waitFor();
  assert(await query.evaluate((el) => el === document.activeElement));
  if (chapterMode) {
    const { checkChapterOcr } = await import("./ocr-chapter.mjs");
    await checkChapterOcr(p, panel, modelGate, () => modelRequests, second.promise);
    assert.deepEqual(errors, []);
    return;
  }
  await panel.getByText(chapterRetry ? "16 pages indexed" : "17 pages indexed").waitFor();
  async function searchFocus(control, action) {
    assert(await control.evaluate(async el => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const r = el.getBoundingClientRect();
      return document.activeElement === el && r.top >= 0 && r.bottom <= innerHeight &&
        r.left >= 0 && r.right <= innerWidth &&
        el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }), "Search control hidden after " + action);
  }
  await p.keyboard.press("Shift+Tab");
  const closeSearch = button(panel, "Close text search");
  await searchFocus(closeSearch, "Shift+Tab");
  assert(await closeSearch.evaluate(el => el.offsetWidth >= 44 && el.offsetHeight >= 44));
  await p.keyboard.press("Tab");
  await p.setViewportSize({ width: 320, height: 240 });
  await p.evaluate(() => {
    document.documentElement.style.fontSize = "200%";
    document.body.style.fontSize = "1rem";
  });
  await searchFocus(query, "enlarging text");
  await p.setViewportSize({ width: 320, height: 700 });
  await searchFocus(query, "expanding the sheet");
  await p.setViewportSize({ width: 568, height: 240 });
  await searchFocus(query, "landscape rotation");
  await p.setViewportSize({ width: 320, height: 700 });
  await p.keyboard.press("Tab");
  await p.setViewportSize({ width: 568, height: 240 });
  await searchFocus(panel.getByRole("checkbox"), "rotating with scope focused");
  await p.setViewportSize({ width: 320, height: 700 });
  await p.evaluate(() => {
    document.documentElement.style.removeProperty("font-size");
    document.body.style.removeProperty("font-size");
  });
  await p.keyboard.press("Shift+Tab");
  await searchFocus(query, "returning from scope");
  console.log("PASS search close target and keyboard focus through 200% text and rotation.");
  async function startRecognition() {
    const model = p
      .context()
      .waitForEvent("request", {
        predicate: (request) => request.url().includes(".gz"),
        timeout: 15000,
      });
    await button(panel, "Recognize this page").click();
    await model;
  }
  const summary = panel.locator(".vt-model summary").filter({ hasText: "OCR language" });
  const picker = panel.getByLabel("Local language model");
  const recognize = button(panel, "Recognize this page");
  const sentinel = "private-model-fixture";
  const leaks = [];
  const observe = (request) => {
    if (request.url().includes(sentinel)) leaks.push(request.method());
  };
  p.context().on("request", observe);
  await p.setViewportSize({ width: 320, height: 240 });
  await p.evaluate(() => {
    document.documentElement.style.fontSize = "200%";
    document.body.style.fontSize = "1rem";
  });
  async function visibleFeedback(control, text) {
    assert(await control.evaluate((el) => el === document.activeElement));
    const feedback = panel.getByRole("status").filter({ hasText: text });
    assert.doesNotMatch(await feedback.innerText(), /pages indexed/);
    for (const item of [control, feedback]) {
      assert(await item.evaluate((el) => {
        const { top, bottom, left, right } = el.getBoundingClientRect();
        return top >= -1 && bottom <= innerHeight + 1 && left >= -1 && right <= innerWidth + 1;
      }), "Clipped control or notice: " + text);
    }
  }
  if (keyboardSeries) {
    const { checkKeyboardSeries } = await import("./ocr-keyboard-series.mjs");
    try {
      await checkKeyboardSeries(p, { panel, query, search, recognize, summary, modelGate, chapterRetry });
      assert.equal(modelRequests, chapterRetry ? 4 : 3);
      assert.deepEqual(errors, []);
    } finally {
      modelGate.resolve();
    }
    return;
  }
  // Arm native chooser interception before moving focus to the file input.
  const chooser = p.waitForEvent("filechooser", { timeout: 30000 });
  await summary.press("Enter");
  await p.keyboard.press("Tab");
  assert.ok(await picker.evaluate(el=>el===document.activeElement));
  assert.ok(await picker.evaluate(el=>el.getAttribute("aria-describedby").split(" ")
    .some(id=>document.getElementById(id)?.textContent.includes("tessdata_fast 4.1.0"))));
  await picker.press("Enter");
  await (await chooser).setFiles({
    name: sentinel + "not-a-model-".repeat(12) + "fra.traineddata",
    mimeType: "application/octet-stream",
    buffer: Buffer.alloc(1130365),
  });
  await panel.getByText(/Unrecognized OCR model/).waitFor();
  await visibleFeedback(picker, "Unrecognized OCR model");
  assert.equal(await picker.getAttribute("aria-invalid"),"true");
  assert.ok(await recognize.isDisabled());
  assert.equal(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  assert.equal(modelRequests,0);
  assert.equal((await panel.innerText()).includes(sentinel), false);
  assert.equal(
    await p.evaluate((name) => JSON.stringify(localStorage).includes(name), sentinel),
    false,
  );
  // Optionally pass the same two model paths as scripts/ocr-languages.mjs.
  if (models[0] && models[1]) {
    for (const [path, label, name] of [[models[0],"French","spa.traineddata"],[models[1],"Spanish","fra.traineddata"]]) {
      await picker.setInputFiles({name,mimeType:"application/octet-stream",buffer:await readFile(path)});
      await panel.getByText(label+" model verified.").waitFor();
      await visibleFeedback(picker, label + " model verified.");
      assert.match(await summary.textContent(),new RegExp(label));
      assert.ok(await recognize.isEnabled());
    }
    console.log("PASS French and Spanish model labels verified from content despite swapped filenames.");
  }
  await button(panel,"Use English").press("Enter");
  assert.ok(await picker.evaluate(el=>el===document.activeElement && !el.value));
  assert.ok(await recognize.isEnabled());
  await picker.setInputFiles({
    name: sentinel + ".traineddata",
    mimeType: "application/octet-stream",
    buffer: Buffer.from("bad"),
  });
  await panel.getByText(/Unrecognized OCR model/).waitFor();
  await p.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  await search.press("Enter");
  await panel.getByText("OCR language · English").waitFor();
  assert.equal(await picker.evaluate((el) => el.files.length), 0);
  p.context().off("request", observe);
  assert.deepEqual(leaks, []);
  console.log("PASS 320 px keyboard model chooser, digest rejection, filename privacy and English reset.");
  // A decoder can finish after cancellation or reject with a local file path.
  await p.evaluate(() => {
    // A source checksum cannot be interrupted. Keep the stopping state
    // visible and focused until the in-flight read and digest return.
    const digest = crypto.subtle.digest;
    crypto.subtle.digest = async function (...args) {
      crypto.subtle.digest = digest;
      await new Promise((resolve) => { window.releaseDigest = resolve; });
      return digest.apply(this, args);
    };
  });
  const cancel = button(panel, "Cancel recognition");
  await recognize.press("Enter");
  await p.waitForFunction(() => !!window.releaseDigest);
  await cancel.press("Enter");
  await panel.getByText("Stopping recognition…").waitFor();
  await visibleFeedback(cancel, "Stopping recognition…");
  assert.equal(await cancel.getAttribute("aria-disabled"), "true");
  assert(await cancel.evaluate(el => el === document.activeElement));
  await p.evaluate(() => window.releaseDigest());
  await panel.getByText("Recognition cancelled.").waitFor();
  await p.evaluate(() => {
    const decode = window.createImageBitmap;
    window.decodes = [];
    window.createImageBitmap = async (...args) => {
      window.decodes.push("start");
      window.createImageBitmap = async () => {
        window.decodes.push("retry");
        window.createImageBitmap = decode;
        throw new DOMException("private-fixture/scan.png", "InvalidStateError");
      };
      await new Promise((resolve) => { window.releaseDecode = resolve; });
      const image = await decode(...args);
      const close = image.close.bind(image);
      image.close = () => {
        window.decodes.push("close");
        close();
      };
      return image;
    };
  });
  await recognize.press("Enter");
  await p.waitForFunction(() => !!window.releaseDecode);
  await query.fill("日本");
  await panel.getByRole("button", { name: /Preview highlights on Orchard/ }).press("Enter");
  await p.keyboard.press("Tab");
  await p.keyboard.press("End");
  const selected = panel.getByRole("option", { selected: true });
  assert.equal(await selected.getAttribute("aria-label"), "本");
  await cancel.press("Enter");
  await panel.getByText("Recognition cancelled.").waitFor();
  await visibleFeedback(recognize, "Recognition cancelled.");
  assert.equal(await selected.getAttribute("aria-label"), "本");
  await p.keyboard.press("Enter");
  await panel.getByText("Preparing image").waitFor();
  assert.deepEqual(await p.evaluate(() => window.decodes), ["start"]);
  await p.evaluate(() => window.releaseDecode());
  const failure = panel.getByRole("alert");
  await failure.waitFor();
  assert.deepEqual(await p.evaluate(() => window.decodes), ["start", "close", "retry"]);
  assert.match(await failure.innerText(), /Recognition failed/);
  assert.doesNotMatch(await panel.innerText(), /private-fixture/);
  assert(await failure.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return el === document.activeElement && rect.top >= 0 && rect.bottom <= innerHeight;
  }));
  await p.keyboard.press("Tab");
  assert(await recognize.evaluate(el => el === document.activeElement));
  assert.equal(modelRequests, 0);
  await p.evaluate(() => {
    document.documentElement.style.removeProperty("font-size");
    document.body.style.removeProperty("font-size");
  });
  await p.setViewportSize({ width: 320, height: 700 });
  console.log("PASS interrupted OCR preparation, retained highlight and private failure with keyboard retry at 200% text.");
  if (feedbackOnly) {
    assert.deepEqual(errors, []);
    return;
  }
  // Keep the model response withheld until the browser has stopped each
  // worker. A cancelled UI operation alone does not prove it was retired.
  async function cancelWhileLoading(cancel) {
    await startRecognition();
    const workers = p.workers().filter((worker) => worker.url().includes("worker.min"));
    assert.equal(workers.length, 1);
    const before = performance.now();
    await Promise.all([workers[0].waitForEvent("close", { timeout: 5000 }), cancel()]);
    assert.ok(!p.workers().includes(workers[0]));
    console.log("PASS OCR worker closed before model delivery, ms", Math.round(performance.now() - before));
  }
  await cancelWhileLoading(async () => {
    assert.equal(await failure.count(), 0);
    await query.fill("red fox");
    assert.equal(await selected.count(), 0);
    await panel.getByRole("button", { name: /Preview highlights on Orchard/ }).press("Enter");
    assert.equal(await selected.getAttribute("aria-label"), "Red");
    await cancel.press("Enter");
  });
  await panel.getByText("Recognition cancelled.").waitFor();
  await cancelWhileLoading(() => p.keyboard.press("Escape"));
  await panel.waitFor({ state: "hidden" });
  modelGate.resolve();
  await p.waitForFunction(
    () => document.activeElement?.getAttribute("aria-label") === "Search page text",
  );
  await search.click();
  await query.fill("blue");
  const hits = panel.getByRole("listitem");
  assert.equal(await hits.count(), 12);
  const more = button(panel, "Show more pages");
  await more.focus();
  await p.keyboard.press("Enter");
  assert.equal(await hits.count(), 16);
  const firstNew = hits.nth(12).getByRole("button", { name: /^Preview highlights/ });
  assert(
    await firstNew.evaluate((node) => node === document.activeElement),
    "Keyboard pagination left focus outside the new results",
  );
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
  // Re-reading chapter one after a later visit. Future tags, even ones
  // deliberately marked seen, must not contribute to subject counts.
  await p.evaluate(() => {
    const progress = JSON.parse(localStorage.getItem("vitrine-progress"));
    progress.seen = ["Ash11", "Ash12", "Ash24", "Orchard23"];
    localStorage.setItem("vitrine-progress", JSON.stringify(progress));
    const note = (id, tags, text) => ({
      id,
      tags,
      text,
      series: "Former",
      chapter: "Old",
      page: 1,
      changed: "",
    });
    localStorage.setItem(
      "vitrine-notebook-v1",
      JSON.stringify([
        note("Ash24", ["Tower", "Future"], "The ending"),
        note("Orchard23", ["Other"], "Another series"),
        note("Ash12", ["Tower", "Sky"], "Clouds"),
        note("Ash11", ["tower"], "The beginning"),
        note("missing", ["Lost"], "Unplaced"),
      ]),
    );
  });
  await p.setViewportSize({ width: 320, height: 700 });
  await search.click();
  const scope = panel.getByRole("checkbox", { name: "Only pages read in this series through here" });
  await scope.focus();
  await p.keyboard.press("Space");
  assert(await scope.isChecked());
  await query.fill("blue");
  assert.equal(await hits.count(), 1);
  await query.fill("red fox");
  assert.equal(await hits.count(), 0);
  await query.clear();
  await panel.getByText("Notebook subjects", { exact: true }).click();
  await panel.getByText("2 subjects", { exact: true }).waitFor();
  assert.doesNotMatch(
    await panel.textContent(),
    /Future|Other|ending|Another series|Lost|Unplaced/,
  );
  await panel.getByLabel("Find a subject").fill("tOw");
  await panel.getByText("1 subject", { exact: true }).waitFor();
  await panel.getByText("tower · 2 notes", { exact: true }).click();
  assert.equal(await panel.getByText("The beginning").isVisible(), false);
  await panel.getByText("Show note 1", { exact: true }).click();
  await panel.getByText("The beginning").waitFor();
  assert.equal(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  await button(panel, "Go to Chapter 1 · p. 1").click();
  await panel.waitFor({ state: "hidden" });
  assert.match(await p.locator(".vr output").textContent(), /^1/);
  console.log(
    "PASS scoped page search, read-through notebook subjects, hidden notes and jumps without later or unrelated tags.",
  );
  await search.click();
  await button(panel, "Recognize this page").press("Enter");
  await panel.getByText("This page · OCR").waitFor({ timeout: 30000 });
  await button(panel, "Cancel recognition").waitFor({ state: "hidden" });
  assert(await query.evaluate(el => el === document.activeElement), "OCR lost search focus");
  await p.keyboard.type("moon valley");
  assert.equal(await hits.count(), 1);
  assert.equal(await panel.locator("mark").textContent(), "MOON VALLEY");
  await panel.getByRole("button", { name: /Preview highlights on Ash/ }).click();
  assert.equal(await panel.locator(".vt-search-image span").count(), 2);
  assert.equal(modelRequests, 3);
  assert([...assets].some((path) => path.includes("wasm")));
  await p.reload();
  await button(p, "Resume").click();
  await search.click();
  await query.fill("moon valley");
  assert.equal(await hits.count(), 1);
  assert.equal(modelRequests, 3);
  assert.deepEqual(errors, []);
  console.log(
    "PASS offline PDF/OCR search, stale exclusion, pagination, aligned highlights, keyboard focus, cross-series navigation and real OCR cancellation, retry and reload.",
  );

  // Tab must reach the marked areas between Preview and Open page.
  await p.setViewportSize({ width: 320, height: 240 });
  await p.evaluate(() => {
    document.documentElement.style.fontSize = "200%";
    document.body.style.fontSize = "1rem";
  });
  await query.fill("日本");
  assert.equal(await panel.locator("mark").textContent(), "日 本");
  await panel.getByRole("button", { name: /Preview highlights on Orchard/ }).press("Enter");
  await panel.getByRole("img").evaluate(img => img.decode());
  assert(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
  const highlights = panel.getByRole("listbox", { name: /Highlights on Orchard/ });
  async function visibleGlyph(glyph, action) {
    await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert(await highlights.evaluate((el, glyph) => {
      const selected = el.querySelector('[aria-selected="true"]');
      const rect = selected.getBoundingClientRect();
      return el === document.activeElement && el.getAttribute("aria-activedescendant") === selected.id &&
        selected.getAttribute("aria-label") === glyph && rect.top >= 0 && rect.bottom <= innerHeight;
    }, glyph), "Highlight missing or offscreen after " + action);
  }
  for (const [key, glyph] of [["Tab", "日"], ["ArrowDown", "本"], ["ArrowUp", "日"], ["End", "本"], ["Home", "日"]]) {
    await p.keyboard.press(key);
    await visibleGlyph(glyph, key);
  }
  await p.setViewportSize({ width: 568, height: 240 });
  await visibleGlyph("日", "widening the preview");
  await p.setViewportSize({ width: 320, height: 240 });
  await visibleGlyph("日", "returning to portrait width");
  await p.evaluate(() => (document.documentElement.style.fontSize = "100%"));
  await visibleGlyph("日", "reducing text size");
  await p.keyboard.press("End");
  await p.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  await visibleGlyph("本", "enlarging text without resizing the image");
  await p.setViewportSize({ width: 320, height: 700 });
  await visibleGlyph("本", "expanding the dialog");
  await p.setViewportSize({ width: 320, height: 240 });
  await visibleGlyph("本", "shortening the dialog");
  await p.keyboard.press("Tab");
  assert(await panel.getByRole("button", { name: /Open page · Orchard · Chapter 2 · p. 4/ })
    .evaluate(el => el === document.activeElement));
  await p.keyboard.press("Enter");
  await panel.waitFor({ state: "hidden" });
  await p.waitForFunction(() => document.activeElement?.classList.contains("vr-stage"));
  await button(p, "Reading settings").press("Enter");
  await p.getByLabel("Layout").selectOption("scroll");
  await button(p, "Done").press("Enter");
  const previous = button(p, "Previous page");
  const next = button(p, "Next page");
  async function atPage(control, chapter, index) {
    await p.locator(".vr h2").filter({ hasText: "OrchardChapter " + chapter }).waitFor();
    await p.getByText(index + " of 5", { exact: true }).waitFor();
    assert(await control.evaluate(el => el === document.activeElement));
    assert(await p.locator(".vr-stage").evaluate((el, index) =>
      Math.abs(el.querySelectorAll("img")[index - 1].getBoundingClientRect().top -
        el.getBoundingClientRect().top) < 2, index));
  }
  await next.press("Enter");
  await atPage(next, 2, 5);
  await previous.press("Enter");
  await atPage(previous, 2, 4);
  await p.keyboard.press("[");
  await atPage(previous, 1, 1);
  await p.keyboard.press("]");
  await atPage(previous, 2, 4);
  assert.deepEqual(errors, []);
  console.log("PASS split Japanese glyphs, keyboard highlights, cross-series jump and continuous reader focus at 320 × 240 and 200% text.");
}
try {
  await exercise();
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
