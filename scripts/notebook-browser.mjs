// Run from the repository root after npm ci: node scripts/notebook-browser.mjs
// Uses installed Chrome. Set VITRINE_BROWSER=chromium for Playwright's own browser.
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDialogWrap } from "./dialog-wrap.mjs";
import { launchFixtureBrowser } from "./fixture-browser.mjs";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".notebook-test-"));
const origin = "https://vitrine.test";
// Use --read-later or --notes for the portable subsets. Full touch emulation requires Chromium.
const runList = process.argv.includes("--read-later");
const runNotes = process.argv.includes("--notes");
const largeHistory = process.argv.includes("--progress");
const forced = process.argv.includes("--forced-colors");
const runContinuous = process.argv.includes("--continuous");
const runSlider = process.argv.includes("--page-slider");
const runHistory = process.argv.includes("--history-focus");
const runCover = process.argv.includes("--cover-focus");
const runAppearance = process.argv.includes("--appearance");
const full = !runAppearance && !runCover && !runHistory && !runList && !runNotes && !largeHistory && !forced && !runContinuous && !runSlider;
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
    import {CabinetNotifications} from "../src/components/cabinet/notifications";
    createRoot(document.getElementById("root")!).render(<><CabinetApp/>${largeHistory ? "<CabinetNotifications/>" : ""}</>);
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
  async function freshCabinet(options = {}, shared = false) {
    const settings = {
      viewport: { width: 1280, height: 844 },
      acceptDownloads: true,
      ...options,
    };
    const page = shared
      ? await (await browser.newContext(settings)).newPage()
      : await browser.newPage(settings);
    page.setDefaultTimeout(30000);
    page.on("pageerror", (error) => errors.push(error.message));
    // WebKit also routes local object URLs. Let the browser resolve them.
    await page.route(/^(?!blob:)/, (route) => {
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
  const seed = (page, sample = "standard") => page.evaluate(async (sample) => {
    const pairs = sample === "pairs";
    const mixed = sample === "mixed";
    const long = sample === "long";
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
      const names = long ? ["Long chapter"] : mixed ? ["Mixed pages"] :
        pairs ? ["Twin panels"] : ["Ash & Iron", "The Blue Orchard", "The Long Crossing"];
      const chapterCount = pairs || long ? 1 : mixed ? 2 : 8;
      const pageCount = long ? 121 : pairs ? 4 : 6;
      const rows = [];
      for (let s = 1; s <= names.length; s++) {
        for (let n = 1; n <= chapterCount; n++)
          for (let j = 1; j <= pageCount; j++) {
            if (mixed) canvas.height = j === 2 || j === 6 ? 120 : 360;
            if (pairs) { canvas.width = 480; canvas.height = j % 2 ? 480 : 240; }
            const id = [s, n, j].join("-");
            ctx.fillStyle = ["#b5301d", "#1f6182", "#967420"][s - 1];
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.fillStyle = "white";
            if (!pairs) {
              ctx.strokeStyle = "white";
              ctx.lineWidth = 16;
              ctx.strokeRect(0,0,canvas.width,canvas.height);
            }
            ctx.font = "16px serif";
            ctx.fillText(id, 20, 55);
            const blob = await new Promise((r) => canvas.toBlob(r));
            rows.push({
              id,
              ...(sample === "notes" && id === "3-1-1" ? { joinedIds: ["old-join"] } : {}),
              ...(sample === "notes" && ["3-1-2", "3-1-3"].includes(id) ? { joinedIds: ["shared-join"] } : {}),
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
              height: canvas.height,
              mime: "image/png",
              bytes: blob.size,
              blob,
              order: 100000 * n + j,
              savedAt: n * 100 + j,
            });
            if (mixed) {
              const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
              rows.at(-1).sourceDigest = Array.from(new Uint8Array(digest), b =>
                b.toString(16).padStart(2, "0"),
              ).join("");
            }
          }
      }
      if (sample === "aliases") {
        // A stale join ID can also identify a live page in another series.
        rows[1].joinedIds = ["shared-join", "2-1-3"];
        rows[2].joinedIds = ["shared-join"];
        rows[3].joinedIds = ["former-join"];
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
  }, sample);
  const fixture = { freshCabinet, button, seed, errors };
  if (full || runAppearance) await checkAppearance(fixture);
  if (full || runCover) await checkCoverFocus(fixture);
  if (full || runHistory) await checkHistoryFocus(fixture);
  if (full || runSlider) await checkPageSlider(fixture);
  if (full || runContinuous) await checkContinuous(fixture);
  if (full || forced) await checkForcedColors(fixture);
  if (largeHistory) await checkProgress(fixture);
  if (full || runNotes) await checkNotes(fixture);
  if (full) await checkNotebook(fixture);
  if (full || runList) await checkReadLater(fixture);
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// A transparent native select only shows an icon. Keyboard users must
// also see the selected appearance without opening a popup or hovering.
async function checkAppearance({ freshCabinet, seed, button, errors }) {
  const p = await freshCabinet({ viewport: { width: 320, height: 240 }, reducedMotion: "reduce" });
  await seed(p);
  await p.reload();
  await p.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  await button(p, "Keys").focus();
  await p.keyboard.press("Tab");
  const picker = p.getByLabel("Appearance");
  for (const theme of ["archive", "midnight", "mono"]) {
    await picker.selectOption(theme);
    assert.equal(await p.locator("html").getAttribute("data-theme"), theme);
    assert(await picker.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const measure = document.createElement("canvas").getContext("2d");
      measure.font = style.fontSize + " " + style.fontFamily;
      const textWidth = measure.measureText(el.selectedOptions[0].text).width;
      return el === document.activeElement && style.opacity === "1" &&
        rect.width >= textWidth + 16 && rect.top >= 0 && rect.bottom <= innerHeight &&
        document.documentElement.scrollWidth <= innerWidth;
    }), "Appearance hides its selected theme at 200% text");
  }
  await p.keyboard.press("Tab");
  assert(await button(p, "Add titles").evaluate((el) => el === document.activeElement));
  await p.reload();
  await picker.waitFor();
  assert.equal(await picker.inputValue(), "mono");
  await p.close();
  assert.deepEqual(errors, []);
  console.log("PASS visible appearance choices, keyboard order and reload at 320×240 with 200% text.");
}

// The cover alone can exceed the viewport. Keyboard browsing needs the
// series name too, both moving down the shelf and returning up it.
async function checkCoverFocus({ freshCabinet, seed, button, errors }) {
  const p = await freshCabinet({ viewport: { width: 320, height: 240 }, reducedMotion: "reduce" });
  await seed(p);
  await p.reload();
  await p.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  // Reflow must preserve the keyboard order from sorting into the toolbar.
  await button(p, "Start reading").focus();
  await p.keyboard.press("Tab");
  const sort = p.getByLabel("Sort library");
  assert(await sort.evaluate((el) => el === document.activeElement));
  await p.keyboard.press("Tab");
  assert(await button(p, "Read later").evaluate((el) => {
    const previous = document.querySelector(".vt-sort").getBoundingClientRect();
    const next = el.getBoundingClientRect();
    return el === document.activeElement && next.top >= previous.bottom;
  }), "Tab moved above Sort library on the narrow toolbar");
  await p.getByLabel("Smart collection").selectOption("gaps");
  await button(p, "Show all series").press("Enter");
  const covers = p.locator(".vt-volume");
  for (const [key, index] of [["Tab", 0], ["Tab", 1], ["Tab", 2], ["Shift+Tab", 1], ["Shift+Tab", 0]]) {
    await p.keyboard.press(key);
    assert(await covers.nth(index).evaluate((el) => {
      const title = el.querySelector("strong").getBoundingClientRect();
      return el === document.activeElement && title.top >= 0 && title.bottom <= innerHeight;
    }), "Keyboard focus hid the title of cover " + index);
  }
  await p.keyboard.press("Enter");
  await button(p, "All series").press("Enter");
  assert(await covers.first().evaluate((el) => el === document.activeElement));
  await covers.nth(1).locator(".vt-cover").click();
  await button(p, "All series").waitFor();
  await p.close();
  assert.deepEqual(errors, []);
  console.log("PASS gallery keyboard focus shows cover titles in both directions at 320×240 and 200% text.");
}

// A history button can have keyboard focus while the list clips its page
// number. Verify both the list and the viewport, including after reader exit.
async function checkHistoryFocus({ freshCabinet, seed, button, errors }) {
  const p = await freshCabinet({ viewport: { width: 320, height: 240 }, reducedMotion: "reduce" });
  await seed(p);
  await p.reload();
  await button(p, "Start reading").press("Enter");
  await button(p, "Library").press("Enter");
  await p.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  const smart = p.getByLabel("Smart collection");
  await smart.selectOption("gaps");
  await button(p, "Show all series").press("Enter");
  assert(await smart.evaluate((el) => el === document.activeElement));
  const toggle = button(p, "Reading history");
  await p.keyboard.press("Tab");
  assert(await toggle.evaluate((el) => el === document.activeElement));
  await p.keyboard.press("Enter");
  const recent = p.getByRole("region", { name: "Reading history" }).getByRole("button").first();
  await recent.waitFor();
  await p.keyboard.press("Tab");
  async function checkVisit() {
    assert.match(await recent.textContent(), /Chapter 1 · Page 1 of 6/);
    assert(await recent.evaluate((el) => {
      const clip = el.closest("ol").getBoundingClientRect();
      const page = el.querySelector("span").getBoundingClientRect();
      return el === document.activeElement && page.top >= Math.max(0, clip.top) &&
        page.bottom <= Math.min(innerHeight, clip.bottom) &&
        document.documentElement.scrollWidth <= innerWidth;
    }), "Focused history entry lost its page number");
  }
  await checkVisit();
  await p.keyboard.press("Enter");
  await button(p, "Library").press("Enter");
  await checkVisit();
  await p.keyboard.press("Escape");
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert(await toggle.evaluate((el) => el === document.activeElement));
  await p.keyboard.press("Enter");
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  await p.keyboard.press("Escape");
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await smart.inputValue(), "all");
  await p.close();
  assert.deepEqual(errors, []);
  console.log("PASS history page number, reopen and Escape at 320×240 with 200% text.");
}

// A three-digit spread can consume the entire footer at large text sizes
// even when the footer itself has no horizontal overflow.
async function checkPageSlider({ freshCabinet, button, seed, errors }) {
  const page = await freshCabinet({ viewport: { width: 320, height: 240 } });
  await seed(page, "long");
  await page.reload();
  await button(page, "Start reading").press("Enter");
  await button(page, "Reading settings").press("Enter");
  await page.getByLabel("Layout").selectOption("spread");
  await button(page, "Done").press("Enter");
  await page.locator(".vr-stage").focus();
  await page.keyboard.press("End");
  const last = page.getByText("120–121 of 121", { exact: true });
  await last.waitFor();
  const slider = page.getByRole("slider", { name: "Page", exact: true });
  await button(page, "Previous page").focus();
  await page.keyboard.press("Tab");
  for (const [width, height, scale] of [
    [320, 240, 200], [390, 700, 200], [568, 320, 200], [390, 300, 400], [320, 240, 400],
  ]) {
    await page.setViewportSize({ width, height });
    await page.evaluate((size) => (document.documentElement.style.fontSize = size + "%"), scale);
    assert.ok(await slider.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const footer = el.closest("footer");
      return el === document.activeElement && box.width >= 80 && box.height >= 40 &&
        footer.scrollWidth <= footer.clientWidth && footer.getBoundingClientRect().bottom <= innerHeight + 1 &&
        parseFloat(getComputedStyle(footer.querySelector("output")).fontSize) >= 28 &&
        document.querySelector(".vr-stage").clientHeight >= 44 &&
        Array.from(footer.querySelectorAll("button,input")).every((control) => {
          const rect = control.getBoundingClientRect();
          return control.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        });
    }), `Hidden reader page or controls at ${width}×${height}, ${scale}% text`);
    if (width === 320) {
      await page.keyboard.press("Home");
      await page.getByText("1 of 121", { exact: true }).waitFor();
      await page.keyboard.press("End");
      await last.waitFor();
    }
  }
  await page.keyboard.press("Escape");
  await page.locator(".vr-stage:focus").waitFor();
  await page.evaluate(() => (document.documentElement.style.fontSize = ""));
  await page.setViewportSize({ width: 390, height: 550 });
  await button(page, "Reading settings").press("Enter");
  await page.getByLabel("Layout").selectOption("scroll");
  await button(page, "Done").press("Enter");
  await page.locator('.vr-pages[data-fit="scroll"] img').last().waitFor();
  // Count image measurements in one synchronous scroll handler, excluding
  // the positioning and the browser's own later scroll notifications.
  const reads = [];
  for (const target of [119, 59, 2, 121]) {
    reads.push(await page.locator(".vr-stage").evaluate((stage, number) => {
      const page = stage.querySelectorAll(".vr-pages img")[number - 1];
      const box = page.getBoundingClientRect();
      stage.scrollTop += box.top + box.height / 2 - stage.getBoundingClientRect().top - stage.clientHeight / 2;
      const original = Element.prototype.getBoundingClientRect;
      let calls = 0;
      Element.prototype.getBoundingClientRect = function () {
        if (this instanceof HTMLImageElement && stage.contains(this)) calls++;
        return original.call(this);
      };
      try {
        stage.dispatchEvent(new Event("scroll"));
        return calls;
      } finally {
        Element.prototype.getBoundingClientRect = original;
      }
    }, target));
    await page.getByText(target + " of 121", { exact: true }).waitFor();
  }
  console.log("Measured images per continuous scroll", reads);
  assert.ok(reads.every((calls) => calls > 0 && calls <= 7));
  await page.close();
  assert.deepEqual(errors, []);
  console.log("PASS visible reader and Page slider at 200–400% text with 121 pages, Home, End and Escape.");
}

// Landscape pages can fit entirely above or below the midpoint in a tall
// viewport. Wait for the resulting scroll events before checking progress.
async function checkContinuous({ freshCabinet, button, seed, errors }) {
  const fresh = () => freshCabinet({ viewport: { width: 320, height: 840 } });
  const snapshot = (page) => page.evaluate(async () => {
    const request = (req) => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const db = await request(indexedDB.open("vitrine"));
    try {
      const rows = await request(db.transaction("pieces").objectStore("pieces").getAll());
      return {
        pages: await Promise.all(rows.map(async ({ id, order, sourceDigest, blob }) => ({
          id, order, sourceDigest,
          digest: Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()))),
        }))),
        progress: JSON.parse(localStorage.getItem("vitrine-progress")),
        reader: JSON.parse(localStorage.getItem("vitrine-reader:s1")),
      };
    } finally {
      db.close();
    }
  });
  async function check(page, chapter, number) {
    const img = page.locator(".vr-pages").getByAltText("Chapter " + chapter + " image " + number);
    await img.evaluate(async (el) => {
      await el.decode();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    assert.equal(await page.locator(".vr output").textContent(), number + " of 6");
    assert.equal(await page.evaluate(() =>
      JSON.parse(localStorage.getItem("vitrine-progress")).history[0],
    ), [1, chapter, number].join("-"));
    assert.ok(await img.evaluate((el) => {
      const stage = el.closest(".vr-stage").getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return box.top < stage.bottom && box.bottom > stage.top;
    }));
  }
  const page = await fresh();
  await seed(page, "mixed");
  await page.reload();
  await button(page, "Start reading").press("Enter");
  await page.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  await button(page, "Reading settings").press("Enter");
  await page.getByLabel("Layout").selectOption("scroll");
  await page.getByLabel("Direction").selectOption("rtl");
  await button(page, "Done").press("Enter");
  await page.locator('.vr-pages[data-fit="scroll"][data-rtl="true"]').waitFor();
  await check(page, 1, 1);
  await page.keyboard.press("ArrowDown");
  await check(page, 1, 2);
  await button(page, "Reading settings").press("Enter");
  for (const zoom of [125, 150, 175, 200]) {
    await button(page, "Zoom in").press("Enter");
    await check(page, 1, 2);
    await button(page.getByRole("dialog"), "Reset zoom · " + zoom + "%").waitFor();
  }
  await button(page, "Done").press("Enter");
  await page.locator('button[aria-label="Reading settings"]:focus').waitFor();
  await page.keyboard.press("0");
  await check(page, 1, 2);
  await page.keyboard.press("Shift+ArrowDown"); // manual pan resumes midpoint tracking
  await check(page, 1, 3);
  const midpoint = () => page.locator(".vr-stage").evaluate(el =>
    (el.scrollTop + el.clientHeight / 2) / el.scrollHeight,
  );
  const centre = await midpoint();
  for (const key of ["=", "0"]) {
    await page.keyboard.press(key);
    await check(page, 1, 3);
    assert.ok(Math.abs(await midpoint() - centre) < 0.001, "Manual pan lost its focal point");
  }
  await page.keyboard.press("End");
  await check(page, 1, 6);
  await page.keyboard.press("=");
  await check(page, 1, 6);
  await page.keyboard.press("0");
  await check(page, 1, 6);
  console.log("PASS continuous RTL zoom through 200%, manual pan focal point and saved page.");
  await page.keyboard.press("PageDown");
  await check(page, 2, 1);
  await page.keyboard.press("PageUp");
  await check(page, 1, 6);
  await page.evaluate(() => document.documentElement.style.removeProperty("font-size"));
  await check(page, 1, 6);
  await button(page, "Library").press("Enter");
  const before = await snapshot(page);
  assert.equal(before.pages.length, 12);
  await button(page, "Cabinet backup").click();
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    button(page, "Download backup").click(),
  ]);
  const backup = join(dir, "continuous.vitrine");
  await file.saveAs(backup);
  await page.context().close();

  const restored = await fresh();
  assert.equal((await snapshot(restored)).pages.length, 0);
  await button(restored, "Cabinet backup").click();
  await restored.locator("input[accept='.vitrine']").setInputFiles(backup);
  await restored.getByText(/Verified 12 pages and 0 hidden images\./).waitFor();
  await button(restored, "Restore into empty cabinet").click();
  await button(restored, "Resume").waitFor();
  assert.deepEqual(await snapshot(restored), before);
  await button(restored, "Resume").press("Enter");
  await restored.locator('.vr-pages[data-fit="scroll"][data-rtl="true"]').waitFor();
  await check(restored, 1, 6);
  await restored.keyboard.press("ArrowLeft");
  await check(restored, 2, 1);
  await restored.close();
  assert.deepEqual(errors, []);
  console.log("PASS continuous turns, manual pan, verified backup, 12 restored IDs, hashes and order, fresh-profile resume and chapter turn.");
}

// Chromium emulates the light and dark forced palettes. Use real joined pages
// so an invisible note location could send an annotation to the wrong page.
async function checkForcedColors({ freshCabinet, button, seed, errors }) {
  const p = await freshCabinet({ forcedColors: "active", reducedMotion: "reduce" });
  const press = name => button(p, name).press("Enter");
  await seed(p, "pairs");
  await p.reload();
  const original = p.viewportSize();
  await p.setViewportSize({ width: 320, height: 240 });
  await p.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  for (const colorScheme of ["light", "dark"]) {
    await p.emulateMedia({ colorScheme, forcedColors: "active", reducedMotion: "reduce" });
    await button(p, "Keys").focus();
    await p.keyboard.press("Tab");
    const picker = p.getByLabel("Appearance");
    assert(await picker.evaluate((el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return matchMedia("(forced-colors: active)").matches && el === document.activeElement &&
        style.opacity === "1" && style.color !== style.backgroundColor &&
        style.outlineStyle !== "none" && parseFloat(style.outlineWidth) >= 2 &&
        rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight &&
        document.documentElement.scrollWidth <= innerWidth;
    }), "Appearance lost contrast or keyboard focus in forced " + colorScheme);
  }
  await p.evaluate(() => document.documentElement.style.removeProperty("font-size"));
  await p.setViewportSize(original);
  console.log("PASS visible Appearance and keyboard outline at 320×240 with 200% text in both forced palettes.");
  await p.locator(".vt-volume").first().press("Enter");
  await p.getByRole("button", { name: /Chapter 1 4 pages/ }).press("Enter");
  await press("Stitch 2 split pages");
  await button(p, "Restore split originals").waitFor();
  await press("Read");
  await press("Reading settings");
  await p.getByLabel("Layout").selectOption("spread");
  await p.getByLabel("Cover alone").uncheck();
  await press("Done");
  assert.equal(await p.locator(".vr-pages img").count(), 2);
  for (const colorScheme of ["light", "dark"]) {
    await p.emulateMedia({ colorScheme, forcedColors: "active", reducedMotion: "reduce" });
    assert(await p.evaluate(() => matchMedia("(forced-colors: active) and (prefers-reduced-motion: reduce)").matches));
    const zoom = p.getByRole("group", { name: "Page zoom" });
    const minus = button(zoom, "Zoom out");
    const plus = button(zoom, "Zoom in");
    const stroke = control => control.locator("svg").evaluate(icon => getComputedStyle(icon).stroke);
    assert(await minus.isDisabled());
    assert.notEqual(await stroke(minus), await stroke(plus), "Zoom limit must remain visible");
    await plus.press("Enter");
    assert.equal(await stroke(minus), await stroke(plus));
    await minus.press("Enter");
    assert(await minus.evaluate(el => el === document.activeElement));
    assert.equal(await p.locator(".vr-stage").evaluate(el => getComputedStyle(el).scrollBehavior), "auto");
    await press("Notebook");
    const locations = p.getByRole("group", { name: "Note location" });
    for (const name of ["Bottom", "Top"]) {
      await button(locations, name).press("Enter");
      await p.getByLabel("Page note").focus();
      const marked = await locations.locator("button").evaluateAll(nodes => nodes
        .filter(el => getComputedStyle(el).textDecorationLine.includes("underline"))
        .map(el => [el.textContent, el.getAttribute("aria-pressed")]));
      assert.deepEqual(marked, [[name, "true"]], "Note location after leaving the button");
    }
    await p.keyboard.press("Escape");
    await locations.waitFor({ state: "hidden" });
  }
  assert.deepEqual(errors, []);
  await p.context().close();
  console.log("PASS forced colors and reduced motion in light and dark facing pages, zoom and note locations.");
}

async function checkNotebook({ freshCabinet, button, seed, errors }) {
  const p = await freshCabinet();
  await seed(p);
  await p.reload();
  await p.locator(".vt-volume").first().waitFor();
  assert.equal(await p.locator(".vt-volume").count(), 3);

  await p.setViewportSize({ width: 320, height: 700 });
  // Check cancellation without touching the OS clipboard or opening browser dialogs.
  const blocked = await p.evaluate(() => [
    {key:"c",ctrlKey:true}, {key:"c",metaKey:true}, {key:"a",ctrlKey:true},
    {key:"s",ctrlKey:true}, {key:"PageDown"}, {key:"ArrowDown"}, {key:" "},
    {key:"Enter"}, {key:"Home"}, {key:"End"}, {key:"Delete"}, {key:"z",ctrlKey:true},
  ].filter(init=>!document.body.dispatchEvent(
    new KeyboardEvent("keydown", {bubbles:true,cancelable:true,...init}),
  )));
  assert.deepEqual(blocked, [], "Library swallowed browser shortcuts");
  await p.evaluate(()=>window.scrollTo(0,0));
  await p.keyboard.press("PageDown");
  await p.waitForFunction(()=>window.scrollY > 0);
  await p.keyboard.press("/");
  assert.ok(await p.getByLabel("Filter chapters").evaluate(el=>el===document.activeElement));
  console.log("PASS native gallery shortcuts, keyboard scrolling and filter focus.");
  await button(p, "Start reading").click();
  const zoomCheck = async (percent) => {
    assert.equal(await button(p, /^Reset zoom · [0-9]+%$/).textContent(), percent + "%");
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
  await button(p, /^Reset zoom · [0-9]+%$/).click();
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
  await button(p,/^Reset zoom · [0-9]+%$/).click();
  await button(p,"Previous page").click();
  await button(p,"Reading settings").click();
  await p.getByLabel("Layout").selectOption("scroll");
  await button(p, "Done").click();
  await button(p,"Zoom in").click();
  await button(p,"Zoom in").click();
  await zoomCheck(150);
  assert.equal(await p.locator(".vr-pages img").count(),6);
  await button(p,/^Reset zoom · [0-9]+%$/).click();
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

  await button(p, "Close notebook").click();
  await button(p, "Library").click();
  const select = p.getByLabel("Smart collection");
  for(const [collection,count] of [["reading",1],["bookmarked",1],["unopened",2],["gaps",0]]) {
    await select.selectOption(collection);
    assert.equal(await p.locator(".vt-volume").count(),count);
  }
  await button(p,"Show all series").press("Enter");
  assert.ok(await select.evaluate(el=>el===document.activeElement));
  const filter = p.getByLabel("Filter chapters");
  await filter.fill("No titles match this query");
  await p.getByText("No titles or pages match this search.").waitFor();
  await button(p,"Clear search").press("Space");
  assert.ok(await filter.evaluate(el=>el===document.activeElement));
  assert.equal(await p.locator(".vt-volume").count(),3);
  await button(p,"Reading history").click();
  const recent = p.getByRole("region",{name:"Reading history"}).getByRole("button");
  assert.match(await recent.first().textContent(),/Chapter 1 · Page 1 of 6/);
  assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth),320);
  await recent.filter({hasText:"Chapter 2 · Page 2 of 6"}).click();
  await p.locator(".vr h2").filter({hasText:"Chapter 2"}).waitFor();
  await p.getByText("2 of 6",{exact:true}).waitFor();
  await p.reload();
  await button(p,"Reading history").click();
  assert.match(await recent.first().textContent(),/Chapter 2 · Page 2 of 6/);
  console.log("PASS gallery smart collections, empty state, 320px history, exact page jump and reload.");

  // Exercise the real stitching and both un-stitching paths with four PNGs.
  const joined = await freshCabinet();
  await seed(joined, "pairs");
  await joined.reload();
  const click = name => button(joined,name).click();
  const openNotes = () => click("Notebook");
  const leave = () => click("Close notebook");
  const text = joined.getByLabel("Page note");
  const save = async body => {
    await text.fill(body);
    await click("Save note");
    await joined.getByText("Note saved.",{exact:true}).waitFor();
    await leave();
  };
  const inspect = () => joined.evaluate(() => ({
    notes: Object.fromEntries(JSON.parse(localStorage.getItem("vitrine-notebook-v1")).map(n=>[n.id,n.text])),
    bookmarks: JSON.parse(localStorage.getItem("vitrine-progress")).bookmarks.sort(),
  }));
  const openSeries = async () => {
    await joined.locator(".vt-volume").first().click();
    await joined.getByRole("button",{name:/Chapter 1 \d+ pages/}).click();
  };
  const readFirst = async () => {
    await click("Read");
    await joined.locator(".vr").waitFor();
    await joined.keyboard.press("Home");
  };
  const stitch = async () => {
    await click("Library");
    await click("Stitch 2 split pages");
    await button(joined,"Restore split originals").waitFor();
    await readFirst();
  };
  const checkPages = async bodies => {
    for (const [index,body] of bodies.entries()) {
      if(index) await click("Next page");
      await openNotes();
      assert.equal(await text.inputValue(),body);
      await leave();
    }
  };
  await openSeries();
  await readFirst();
  await openNotes();
  await save("Above the waterfall");
  await click("Next page");
  await openNotes();
  await save("Below the waterfall");
  const before = await inspect();
  assert.deepEqual(before, {notes:{"1-1-1":"Above the waterfall","1-1-2":"Below the waterfall"},bookmarks:["1-1-1","1-1-2"]});
  await stitch();
  assert.equal(await button(joined,"Bookmark").getAttribute("aria-pressed"),"true");
  await openNotes();
  assert.equal(await text.inputValue(),"Above the waterfall");
  await click("Bottom");
  assert.equal(await text.inputValue(),"Below the waterfall");
  assert.equal(await joined.locator(".vn-entry:enabled").count(),2);
  const [markdown] = await Promise.all([
    joined.waitForEvent("download"), click("Export all as Markdown"),
  ]);
  const exported = await (await import("node:fs/promises")).readFile(await markdown.path(),"utf8");
  for(const [id,body] of Object.entries(before.notes))
    assert.ok(exported.includes("Vitrine page ID "+id) && exported.includes(body));
  await leave();
  await click("Next page");
  await openNotes();
  await joined.locator(".vn-entry").filter({hasText:"Below the waterfall"}).click();
  await joined.getByText("1 of 2",{exact:true}).waitFor();
  await click("Library");
  await click("Undo");
  await button(joined, "Stitch 2 split pages").waitFor();
  assert.deepEqual(await inspect(),before);
  await readFirst();
  await checkPages(["Above the waterfall","Below the waterfall"]);
  console.log("PASS two original annotations, export, navigation and Undo on a stitched page.");

  await stitch();
  await openNotes();
  await click("Bottom");
  await save("Edited bottom");
  await click("Next page");
  await openNotes();
  await click("Bottom");
  await text.fill("Draft");
  joined.once("dialog", d => d.dismiss());
  await click("Top");
  assert.equal(await text.inputValue(),"Draft");
  await save("New bottom");
  const after = {notes:{"1-1-1":"Above the waterfall","1-1-2":"Edited bottom","1-1-4":"New bottom"},bookmarks:["1-1-1","1-1-2","1-1-4"]};
  assert.deepEqual(await inspect(),after);
  await joined.reload();
  await openSeries();
  await click("Restore split originals");
  await button(joined,"Stitch 2 split pages").waitFor();
  await readFirst();
  await checkPages(["Above the waterfall","Edited bottom","","New bottom"]);
  assert.deepEqual(await inspect(),after);
  assert.deepEqual(errors,[]);
  console.log("PASS joined edits, draft protection and new annotations on the correct original after reload and split.");
  // Old builds discarded join IDs after a split. Restore an old citation
  // manually, even when the displayed image already has two original notes.
  const addLostNote = page => page.evaluate(() => {
    const note = { id: "lost-join", text: "Old waterfall", tags: ["water"], page: 9,
      chapter: "Before the split", series: "An older title", changed: "2026-01-01" };
    const key = "vitrine-notebook-v1";
    localStorage.setItem(key, JSON.stringify([...JSON.parse(localStorage.getItem(key)), note]));
    const progress = JSON.parse(localStorage.getItem("vitrine-progress"));
    progress.bookmarks.push(note.id);
    localStorage.setItem("vitrine-progress", JSON.stringify(progress));
  });
  async function confirm(page, locator, accept = true) {
    const dialog = page.waitForEvent("dialog").then(async d => {
      const message = d.message();
      if (accept) await d.accept();
      else await d.dismiss();
      return message;
    });
    await locator.click();
    return dialog;
  }
  const lostEntry = page => page.locator(".vn-entry").filter({hasText:"Old waterfall"});
  await addLostNote(joined);
  await joined.reload();
  await openSeries();
  await readFirst();
  await stitch();
  await joined.setViewportSize({width:320,height:700});
  await openNotes();
  const beforeLink = await inspect();
  const missing = lostEntry(joined);
  await text.fill("Draft");
  await missing.click();
  await joined.getByText("Save your draft before changing a link.").waitFor();
  assert.equal(await text.inputValue(),"Draft");
  await confirm(joined, button(joined,"Close notebook"));
  await openNotes();
  const prompt = await confirm(joined, missing, false);
  assert.match(prompt, /Twin panels.*Page 1/);
  assert.match(prompt, /bookmarks, covers and reading positions/);
  assert.match(prompt, /top original/);
  assert.match(await missing.textContent(), /Page unavailable/);
  assert.deepEqual(await inspect(),beforeLink);
  await confirm(joined, missing);
  await joined.getByText(/Page linked\./).waitFor();
  assert.equal(await joined.locator(".vn-sheet").evaluate(el=>el.scrollWidth <= el.clientWidth), true);
  await click("Relinked page 1");
  assert.equal(await text.inputValue(), "Old waterfall");
  assert.equal(await joined.getByLabel("Tags", {exact:true}).inputValue(), "water");
  assert.deepEqual(await inspect(),beforeLink);
  await confirm(joined, button(joined,"Remove manual link"));
  await joined.getByText(/Link removed\./).waitFor();
  assert.match(await missing.textContent(), /Page unavailable/);
  await confirm(joined, missing);
  await joined.getByText(/Page linked\./).waitFor();
  await leave();
  await click("Next page");
  await openNotes();
  await missing.click();
  await joined.getByText("1 of 2",{exact:true}).waitFor();
  await click("Library");
  await joined.setViewportSize({width:1280,height:844});
  await click("Read later");
  await click("Add chapter");
  await joined.getByText("Added Chapter 1.").waitFor();
  await click("Close reading list");
  await click("Cabinet backup");
  const [file] = await Promise.all([
    joined.waitForEvent("download"), click("Download backup"),
  ]);
  const backup = join(dir, "relinked.vitrine");
  await file.saveAs(backup);
  const restored = await freshCabinet();
  const restoreClick = name => button(restored,name).click();
  await restoreClick("Cabinet backup");
  await restored.locator("input[accept='.vitrine']").setInputFiles(backup);
  await restored.getByText(/Verified 2 pages/).waitFor();
  await restoreClick("Restore into empty cabinet");
  await restored.locator(".vt-volume").first().click();
  await restored.getByRole("button",{name:/Chapter 1 2 pages/}).click();
  await restoreClick("Read");
  await restoreClick("Notebook");
  await restoreClick("Relinked page 1");
  assert.equal(await restored.getByLabel("Page note").inputValue(), "Old waterfall");
  await restoreClick("Top");
  assert.equal(await restored.getByLabel("Page note").inputValue(), "Above the waterfall");
  await restoreClick("Bottom");
  assert.equal(await restored.getByLabel("Page note").inputValue(), "Edited bottom");
  await restoreClick("Close notebook");
  await restoreClick("Library");
  await restoreClick("Restore split originals");
  await button(restored,"Stitch 2 split pages").waitFor();
  await restoreClick("Read");
  await restored.keyboard.press("Home");
  await restoreClick("Notebook");
  await restoreClick("Relinked page 1");
  assert.equal(await restored.getByLabel("Page note").inputValue(),"Old waterfall");
  assert.ok(await restored.getByRole("button",{name:/Previous join/}).count() >= 2);
  await restoreClick("Close notebook");
  await restoreClick("Library");
  await restoreClick("Read later");
  assert.match(await restored.locator(".vl-open").textContent(),/Twin panels.*4 pages/);
  await restoreClick("Close reading list");
  await restoreClick("Cabinet backup");
  await restoreClick("Verify cabinet");
  await restored.getByText(/0 findings\./).waitFor();
  console.log("PASS manual relink, draft protection, cancel, removal, jump, stitched backup restore, split and cabinet audit.");
  await joined.close();
  await restored.close();

  // Claim the same ID from a different stored page after the editor opens.
  // The losing write must abort even when the winner is in a later scan batch.
  await addLostNote(p);
  await p.reload();
  await button(p,"Resume").click();
  await button(p,"Notebook").click();
  await p.evaluate(async () => {
    const db = await new Promise((resolve,reject)=>{
      const req = indexedDB.open("vitrine");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction("pieces","readwrite");
    const store = tx.objectStore("pieces");
    const read = store.get("3-8-6");
    read.onsuccess = () => store.put({...read.result,relinkedIds:["lost-join"]});
    await new Promise((resolve,reject)=>{
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  });
  await confirm(p,lostEntry(p));
  await p.getByText(/already in use/).waitFor();
  await p.reload();
  await button(p,"Resume").click();
  await button(p,"Notebook").click();
  await lostEntry(p).click();
  await p.getByText("6 of 6",{exact:true}).waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS stale link collision across 144 pages retained the original destination.");
  await p.close();

  // Dispatch real Chromium touch input. Synthetic React events cannot expose
  // browser touch cancellation when the native scroller takes the gesture.
  const phone = await freshCabinet({
    viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true,
  });
  await seed(phone);
  await phone.reload();
  const press = name => button(phone,name).click();
  await press("Start reading");
  const touchSession = await phone.context().newCDPSession(phone);
  const dispatch = (type, points) =>
    touchSession.send("Input.dispatchTouchEvent", {type, touchPoints:points});
  async function drag(x,y,dx,dy,cancel = false) {
    await dispatch("touchStart",[{x,y}]);
    for(let step=1;step<=6;step++)
      await dispatch("touchMove",[{x:x+step*dx/6,y:y+step*dy/6}]);
    await dispatch(cancel ? "touchCancel" : "touchEnd",[]);
    await phone.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
  }
  const counter = () => phone.locator(".vr output").textContent();
  assert.equal(await counter(),"1 of 6");
  await drag(100,400,180,0);
  assert.equal(await counter(),"2 of 6");
  await drag(280,400,-180,0);
  assert.equal(await counter(),"1 of 6");
  await drag(100,400,180,0,true);
  assert.equal(await counter(),"1 of 6");
  await drag(100,400,65,145);
  assert.equal(await counter(),"1 of 6");
  await press("Reading settings");
  await phone.getByLabel("Direction").selectOption("ltr");
  await phone.getByLabel("Layout").selectOption("spread");
  await press("Done");
  await drag(280,400,-180,0);
  assert.equal(await counter(),"2–3 of 6");
  await phone.touchscreen.tap(345,400);
  assert.equal(await counter(),"4–5 of 6");
  await phone.touchscreen.tap(195,400);
  await phone.locator('.vr[data-hidden="true"]').waitFor();
  await phone.keyboard.press("Escape");
  await phone.locator('.vr[data-hidden="false"]').waitFor();
  await press("Reading settings");
  await press("Zoom in");
  await press("Zoom in");
  await press("Done");
  const pan = () => phone.locator(".vr-stage").evaluate(el=>el.scrollLeft);
  const beforePan = await pan();
  await drag(280,400,-180,0);
  assert.ok(await pan() > beforePan);
  assert.equal(await counter(),"4–5 of 6");
  await phone.touchscreen.tap(345,400);
  assert.equal(await counter(),"4–5 of 6");
  await press("Reading settings");
  await press(/^Reset zoom · [0-9]+%$/);
  await phone.getByLabel("Layout").selectOption("single");
  await phone.getByLabel("Fit").selectOption("height");
  await press("Done");
  await phone.keyboard.press("Home");
  const leftEdge = await pan();
  await phone.keyboard.press("Shift+ArrowRight");
  assert.ok(await pan() > leftEdge);
  await phone.touchscreen.tap(345,400);
  assert.equal(await counter(),"1 of 6");
  await press("Reading settings");
  await phone.getByLabel("Fit").selectOption("page");
  await phone.getByLabel("Layout").selectOption("scroll");
  await press("Done");
  await phone.keyboard.press("Home");
  await drag(280,400,-180,0);
  assert.equal(await counter(),"1 of 6");
  await drag(195,590,0,-480);
  await phone.waitForFunction(()=>document.querySelector(".vr-stage").scrollTop > 220);
  await press("Reading settings");
  await phone.getByLabel("Layout").selectOption("single");
  await press("Done");
  await phone.keyboard.press("Home");
  await phone.keyboard.press("ArrowRight");
  assert.equal(await counter(),"2 of 6");
  await phone.keyboard.press("]");
  await phone.locator(".vr h2").filter({hasText:"Chapter 2"}).waitFor();
  await phone.keyboard.press("[");
  await phone.locator(".vr h2").filter({hasText:"Chapter 1"}).waitFor();
  await press("Reading settings");
  await phone.getByLabel("Layout").focus();
  await phone.keyboard.press("Escape");
  // Radix restores its trigger after the focus scope unmounts. Wait for
  // the actual focus handoff, without moving focus from the test itself.
  await phone.getByRole("dialog", { name: "Reading settings" }).waitFor({ state: "hidden" });
  await phone.locator('button[aria-label="Reading settings"]:focus').waitFor({ timeout: 3000 });
  await press("Hide controls");
  assert.equal(await phone.locator(".vr-stage").evaluate(el=>el===document.activeElement),true);
  await phone.keyboard.press("Enter");
  await button(phone,"Library").waitFor();
  assert.deepEqual(errors,[]);
  console.log("PASS Chromium touch gestures, reading direction, pan, spread, continuous scroll and keyboard focus.");

  // Compare rendered pixels with the unmodified image and verify that
  // the chosen margin survives reopening, independently of temporary reveal.
  const borderColor = async page => {
    const frame = await page.locator(".vr-pages img").first().screenshot();
    return page.evaluate(async bytes => {
      const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap,0,0);
      const rgb = [...ctx.getImageData(5, Math.floor(bitmap.height / 2),1,1).data];
      bitmap.close();
      return rgb;
    },Array.from(frame));
  };
  const originalDigest = () => phone.locator(".vr-pages img").first().evaluate(async img =>
    Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",await (await fetch(img.src)).arrayBuffer())))
  );
  // Separate persistence failures from a stalled or unavailable library.
  // Only inspect the synthetic reader position and its trim preference.
  const savedReader = () => phone.evaluate(() => {
    const page = JSON.parse(localStorage.getItem("vitrine-progress") ?? "{}").history?.[0];
    const key = "vitrine-reader:s" + page?.split("-")[0];
    return { page, trim: JSON.parse(localStorage.getItem(key) ?? "{}").trim };
  });
  async function reopenTrimmedPage() {
    const saved = await savedReader();
    assert.match(saved.page ?? "", /^[123]-1-[1-6]$/, "Missing Chapter 1 history before reload");
    assert.equal(saved.trim, 5, "Trim preference did not persist before reload");
    await phone.reload();
    const ready = phone.locator('button[aria-label="Cabinet backup"]:enabled');
    const unavailable = phone.getByRole("heading", { name: "Library unavailable" });
    await ready.or(unavailable).first().waitFor();
    assert.equal(await unavailable.count(), 0, "Storage unavailable after reader reload");
    assert.deepEqual(await savedReader(), saved, "Reload changed the saved reader position or trim");
    const resume = button(phone, "Resume");
    assert(await resume.isVisible(), "Library opened without Resume for a saved page");
    await resume.click();
  }
  const white = [255,255,255,255];
  const original = await originalDigest();
  assert.deepEqual(await borderColor(phone),white);
  await press("Reading settings");
  const margin = phone.getByRole("slider",{name:"Trim margins",exact:true});
  const supported = await phone.evaluate(()=>CSS.supports("object-view-box","inset(5%)"));
  if (supported) {
    await phone.setViewportSize({ width: 320, height: 240 });
    await phone.evaluate(() => (document.documentElement.style.fontSize = "200%"));
    await phone.getByLabel("Direction").press("Tab");
    for(let i=0;i<5;i++) await phone.keyboard.press("ArrowRight");
    assert.equal(await margin.getAttribute("aria-valuetext"),"5% per edge");
    assert(await margin.evaluate(input => {
      const dialog = input.closest('[role="dialog"]');
      const bounds = dialog.getBoundingClientRect();
      const r = input.getBoundingClientRect();
      return document.activeElement === input && r.width >= 128 && r.height >= 44 &&
        r.top >= bounds.top && r.bottom <= bounds.bottom &&
        dialog.scrollWidth <= dialog.clientWidth + 1;
    }), "Trim slider must stay visible and usable at 320 × 240 with 200% text");
    await phone.evaluate(() => document.documentElement.style.removeProperty("font-size"));
    await phone.setViewportSize({ width: 390, height: 780 });
    await press("Done");
    const trimmed = await borderColor(phone);
    assert.notDeepEqual(trimmed,white);
    await phone.keyboard.press("t");
    assert.deepEqual(await borderColor(phone),white);
    await reopenTrimmedPage();
    assert.deepEqual(await borderColor(phone),trimmed);
    assert.deepEqual(await originalDigest(),original);
    await press("Reading settings");
    await press("Reset trim");
    await press("Done");
    assert.deepEqual(await borderColor(phone),white);
    assert.deepEqual(errors,[]);
    console.log("PASS 5% reader trim, full-margin comparison, reload and reset with unchanged original image SHA-256.");
    await phone.addInitScript(() => {
      const native = CSS.supports.bind(CSS);
      CSS.supports = (...args) => args[0] !== "object-view-box" && native(...args);
    });
  }
  await phone.evaluate(()=>{
    const key = Object.keys(localStorage).find(key=>key.startsWith("vitrine-reader:"));
    localStorage.setItem(key,JSON.stringify({...JSON.parse(localStorage.getItem(key)), trim:5}));
  });
  await reopenTrimmedPage();
  assert.deepEqual(await borderColor(phone),white);
  await press("Reading settings");
  await phone.getByText(/This browser cannot trim/).waitFor();
  assert.equal(await margin.count(),0);
  assert.deepEqual(errors,[]);
  console.log("PASS unsupported trim fallback renders full margins.");
  await phone.close();

}

async function checkReadLater({ freshCabinet, button, seed, errors }) {
  // Another tab records a bookmark after this reader has already loaded.
  const stale = await freshCabinet({}, true);
  await seed(stale, "aliases");
  await stale.reload();
  await button(stale, "Start reading").click();
  await stale.waitForFunction(() => JSON.parse(localStorage.getItem("vitrine-progress"))?.history.length);
  const peer = await stale.context().newPage();
  await peer.route("**/*", route => route.fulfill({ contentType: "text/html", body: "<title>Peer</title>" }));
  await peer.goto(stale.url());
  await peer.evaluate(() => {
    const state = JSON.parse(localStorage.getItem("vitrine-progress"));
    state.bookmarks = ["2-1-3", "shared-join", "former-join"];
    state.seen.push("2-1-3");
    state.history.unshift("2-1-3");
    state.exported = ["2-1-3"];
    state.page[Object.keys(state.page)[0]] = "1-1-3";
    state.history.unshift("1-1-3");
    state.seen.push("1-1-3");
    state.page.other = "2-1-3";
    localStorage.setItem("vitrine-progress", JSON.stringify(state));
  });
  await stale.bringToFront();
  await button(stale, "Bookmark").click();
  await stale.getByRole("button", { name: "Bookmark", pressed: true }).waitFor();
  const mark = await stale.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return JSON.parse(localStorage.getItem("vitrine-progress"));
  });
  assert.equal(mark.history[0], "1-1-3");
  assert.equal(mark.page[Object.keys(mark.page)[0]], "1-1-3");
  await button(stale, "Next page").click();
  await stale.waitForFunction(() => JSON.parse(localStorage.getItem("vitrine-progress"))?.history[0] === "1-1-2");
  const turn = await stale.evaluate(() => JSON.parse(localStorage.getItem("vitrine-progress")));
  assert.deepEqual(turn.bookmarks.sort(), ["1-1-1", "2-1-3", "former-join", "shared-join"]);
  assert.deepEqual(turn.exported, ["2-1-3"]);
  assert.ok(turn.seen.includes("2-1-3"));
  assert.equal(turn.page.other, "2-1-3");
  assert.deepEqual(turn.history.slice(1, 3), ["1-1-3", "2-1-3"]);
  const bookmark = button(stale, "Bookmark");
  const marks = () => stale.evaluate(() => JSON.parse(localStorage.getItem("vitrine-progress")).bookmarks.sort());
  await bookmark.focus();
  const initial = await bookmark.getAttribute("aria-pressed");
  await stale.keyboard.press("b");
  assert.deepEqual(await marks(), [...turn.bookmarks, "1-1-2"].sort());
  assert.equal(initial, "false");
  assert.equal(await bookmark.getAttribute("aria-pressed"), "true");
  await stale.keyboard.press("Space");
  assert.deepEqual(await marks(), turn.bookmarks);
  await stale.keyboard.press("PageDown");
  assert.equal(await bookmark.getAttribute("aria-pressed"), "false");
  await stale.keyboard.press("PageDown");
  assert.equal(await bookmark.getAttribute("aria-pressed"), "true");
  await stale.keyboard.press("Enter");
  assert.deepEqual(await marks(), ["1-1-1", "2-1-3", "shared-join"]);
  assert.ok(await bookmark.evaluate(el => document.activeElement === el));
  console.log("PASS keyboard bookmark toggles preserve disputed aliases and other live pages after peer edits.");
  await peer.evaluate(() => localStorage.removeItem("vitrine-progress"));
  await stale.keyboard.press("PageDown");
  await stale.waitForFunction(() => JSON.parse(localStorage.getItem("vitrine-progress"))?.history[0] === "1-1-5");
  const reset = await stale.evaluate(() => JSON.parse(localStorage.getItem("vitrine-progress")));
  assert.deepEqual(reset.history, ["1-1-5"]);
  assert.deepEqual(reset.seen, ["1-1-5"]);
  assert.deepEqual(Object.values(reset.page), ["1-1-5"]);
  assert.deepEqual(reset.bookmarks, []);
  assert.deepEqual(reset.exported, []);
  console.log("PASS a turn after a peer reset preserves only the new page.");
  await peer.close();
  await stale.context().close();
  console.log("PASS stale reader preserves another tab's bookmark, export, history and chapter progress.");

  const queued = await freshCabinet();
  await seed(queued);
  await queued.reload();
  const listClick = name=>button(queued,name).click();
  await queued.setViewportSize({width:320,height:700});
  await listClick("Read later");
  const listDialog = queued.getByRole("dialog",{name:"Read later"});
  const books = listDialog.getByRole("combobox",{name:"Series",exact:true});
  const releases = listDialog.getByRole("combobox",{name:"Chapter",exact:true});
  await books.selectOption("s2");
  await releases.selectOption({index:1});
  await listClick("Add chapter");
  await listDialog.getByText("Added Chapter 2.").waitFor();
  await books.selectOption("s1");
  await listClick("Add chapter");
  await listDialog.getByText("Added Chapter 1.").waitFor();
  const assertListFocus = async (control) => {
    assert.ok(await control.evaluate(el=>el===document.activeElement),
      "Lost reading list focus to "+await queued.evaluate(()=>document.activeElement?.outerHTML.slice(0,120)));
  };
  const moveUp = button(queued, "Move Ash & Iron · Chapter 1 up");
  const moveDown = button(queued, "Move Ash & Iron · Chapter 1 down");
  await moveUp.press("Enter");
  await listDialog.getByText("Moved to position 1.").waitFor();
  await assertListFocus(moveDown);
  await queued.keyboard.press("Space");
  await listDialog.getByText("Moved to position 2.").waitFor();
  await assertListFocus(moveUp);
  await queued.keyboard.press("Enter");
  await listDialog.getByText("Moved to position 1.").waitFor();
  await assertListFocus(moveDown);
  assert.ok(await listDialog.evaluate(el=>el.scrollWidth <= el.clientWidth));
  await queued.reload();
  await listClick("Read later");
  const first = listDialog.locator(".vl-open").first();
  assert.match(await first.textContent(),/Ash & Iron/);
  // A heading can change even when an offline page fails to load. Check
  // the solid centre of each seeded series after the browser decodes it.
  async function expectPage(title, colour) {
    const pixel = await queued.locator(".vr-pages").getByAltText(title, { exact: true }).evaluate(async img => {
      await img.decode();
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 120, 180, 1, 1, 0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    });
    assert.deepEqual(pixel, colour);
  }
  await queued.context().setOffline(true);
  await first.click();
  await queued.locator(".vr h2").filter({hasText:"Read later · 1 of 2"}).waitFor();
  await expectPage("Chapter 1 image 1", [181, 48, 29, 255]);
  await queued.keyboard.press("End");
  await listClick("Next page");
  await queued.locator(".vr h2").filter({hasText:/Read later · 2 of 2.*The Blue Orchard.*Chapter 2/}).waitFor();
  await expectPage("Chapter 2 image 1", [31, 97, 130, 255]);
  await queued.keyboard.press("[");
  await queued.getByText("6 of 6",{exact:true}).waitFor();
  await expectPage("Chapter 1 image 6", [181, 48, 29, 255]);
  await listClick("Library");
  await queued.context().setOffline(false);
  await listClick("Read later");
  await button(queued, "Remove The Blue Orchard · Chapter 2").press("Enter");
  await listDialog.getByText("Removed from the list. Files kept.").waitFor();
  assert.equal(await listDialog.locator(".vl-open").count(),1);
  await assertListFocus(first);
  await listClick("Close reading list");
  await listClick("List view");
  await button(queued,"Select Chapter 3").first().click();
  await button(queued,"Select Chapter 4").first().click();
  await listClick("Read later");
  await button(queued,"Add selected chapters (2)").press("Space");
  await listDialog.getByText("Added selected chapters.").waitFor();
  await assertListFocus(listDialog.locator(".vl-open").nth(1));
  assert.equal(await listDialog.locator(".vl-open").count(),3);
  await queued.evaluate(()=>{
    const state=JSON.parse(localStorage.getItem("vitrine-progress"));
    state.readLater.reverse();
    localStorage.setItem("vitrine-progress",JSON.stringify(state));
  });
  await button(queued, "Remove Ash & Iron · Chapter 1").press("Enter");
  await listDialog.getByText(/list changed in another tab/).waitFor();
  await assertListFocus(button(queued, "Remove Ash & Iron · Chapter 1"));
  await listClick("Close reading list");
  await listClick("Read later");
  assert.match(await first.textContent(),/Chapter 4/);
  assert.equal(await listDialog.locator(".vl-open").count(),3);
  const rowMove = listDialog.locator("li").first().getByRole("button",{name:/ down$/});
  await rowMove.press("Enter");
  await listDialog.getByText("Moved to position 2.").waitFor();
  await assertListFocus(listDialog.locator("li").nth(1).getByRole("button",{name:/ down$/}));
  // Hold a real save lock while focus moves away. Completing the queued
  // write must not steal focus back from the picker.
  await queued.evaluate(()=>new Promise(resolve=>{
    void navigator.locks.request("vitrine-read-later",()=>new Promise(release=>{
      window.releaseQueue = release;
      resolve();
    }));
  }));
  const removeFirst = listDialog.locator("li").first().getByRole("button",{name:/^Remove /});
  await removeFirst.press("Enter");
  await listDialog.getByText("Saving…").waitFor();
  await books.focus();
  await queued.evaluate(()=>window.releaseQueue());
  await listDialog.getByText("Removed from the list. Files kept.").waitFor();
  await assertListFocus(books);
  await removeFirst.press("Enter");
  await listDialog.locator("li").nth(1).waitFor({state:"detached"});
  await assertListFocus(first);
  await removeFirst.press("Enter");
  await listDialog.locator("li").first().waitFor({state:"detached"});
  await assertListFocus(books);
  await listClick("Close reading list");
  assert.deepEqual(errors,[]);
  console.log("PASS Read later keyboard focus across reorders, removal, batch addition, stale edits and delayed writes at 320 px.");
  console.log("PASS offline Read later, decoded cross-series pixels, back navigation, restart, removal and batch selection.");
  await queued.close();
}

async function checkNotes({ freshCabinet, button, seed, errors }) {
  const page = await freshCabinet({ viewport: { width: 320, height: 700 } });
  await seed(page, "notes");
  await page.evaluate(() => {
    const notes = Array.from({ length: 144 }, (_, i) => ({
      id: [1 + Math.floor(i / 48), 1 + Math.floor(i / 6) % 8, 1 + i % 6].join("-"),
      series: "Archived", chapter: "Collected", page: 1 + i % 6,
      changed: "2026-01-01", text: "Study " + (i + 1),
      tags: i < 49 ? ["Café"] : ["Outside"],
    }));
    // After Undo the first page of the third series inherits the join.
    // Both the saved note and the visit below still use the old ID.
    notes.find(note => note.id === "3-1-1").id = "old-join";
    localStorage.setItem("vitrine-notebook-v1", JSON.stringify(notes));
  });
  await page.reload();
  await button(page, "Start reading").click();
  await button(page, "Notebook").press("Enter");
  const entries = page.locator(".vn-entry");
  await page.getByText("Notebook · 144").waitFor();
  await page.setViewportSize({ width: 320, height: 240 });
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "200%";
    document.body.style.fontSize = "1rem";
  });
  await checkDialogWrap(page, button(page, "Close notebook"), button(page, "Show more notes and bookmarks"));
  assert.equal(await entries.count(), 24, "Initial notebook rendered too many entries");
  const query = page.getByLabel("Search bookmarks and notes");
  await query.fill("CAFE\u0301");
  await page.getByText("Notebook · 49").waitFor();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    button(page, "Export matches as Markdown").click(),
  ]);
  const file = await (await import("node:fs/promises")).readFile(await download.path(), "utf8");
  assert.equal(file.match(/Vitrine page ID /g)?.length, 49);
  assert.ok(file.includes("Study 49") && !file.includes("Outside"));
  const more = button(page, "Show more notes and bookmarks");
  for (const index of [24, 48]) {
    await more.press("Enter");
    await entries.nth(index).waitFor();
    assert.ok(await entries.nth(index).evaluate(el => el === document.activeElement));
  }
  assert.equal(await more.count(), 0);
  await query.fill("");
  await page.getByText("Notebook · 144").waitFor();
  assert.equal(await entries.count(), 24);
  assert.ok(await query.evaluate(el => el === document.activeElement));
  await query.fill("study 144");
  assert.equal(await entries.count(), 1);
  await entries.first().press("Enter");
  await page.getByText("6 of 6", { exact: true }).waitFor();
  await button(page, "Notebook").press("Enter");
  const editor = page.getByLabel("Page note");
  assert.equal(await editor.inputValue(), "Study 144");
  page.once("dialog", dialog => dialog.accept());
  await button(page, "Remove note").press("Enter");
  await page.getByText("Note removed.").waitFor();
  assert.ok(await editor.evaluate(el => el === document.activeElement));
  assert.deepEqual(errors, []);
  console.log("PASS 144 notebook entries at 320 px, Unicode search, full filtered export, pagination focus, jump and keyboard removal.");

  // A large shared tag set must not mount a copy of every note for each
  // collapsed subject. Mark even the other series read to check scoping.
  await button(page, "Close notebook").press("Enter");
  await page.evaluate(() => {
    const key = "vitrine-notebook-v1";
    const notes = JSON.parse(localStorage.getItem(key));
    const progress = JSON.parse(localStorage.getItem("vitrine-progress"));
    progress.seen = notes.map(note => note.id);
    localStorage.setItem("vitrine-progress", JSON.stringify(progress));
    const tags = Array.from({ length: 16 }, (_, i) => "Topic " + (i + 1));
    // 47 eligible notes and 96 from other series. The index must paginate
    // unique tags as well as references to each shared tag.
    for (const note of notes)
      note.tags = [...tags, ...Array.from({ length: 32 }, (_, i) => "Zone " + note.id + "/" + i)];
    localStorage.setItem(key, JSON.stringify(notes));
  });
  const searchTrigger = button(page, "Search page text");
  await searchTrigger.press("Enter");
  const words = page.getByLabel("Find words or a phrase");
  await words.waitFor();
  assert.ok(await words.evaluate(el => el === document.activeElement));
  const panel = page.locator(".vt-subjects");
  const subjects = panel.getByText("Notebook subjects", { exact: true });
  await checkDialogWrap(page, button(page, "Close text search"), subjects);
  await subjects.press("Enter");
  await panel.getByText("1520 subjects", { exact: true }).waitFor();
  const headings = panel.locator(":scope > details > summary");
  const showSubjects = button(page, "Show more subjects");
  assert.equal(await headings.count(), 24, "Subject index must defer offscreen tags");
  await showSubjects.press("Enter");
  await headings.nth(24).waitFor();
  assert.equal(await headings.count(), 48);
  assert.ok(await headings.nth(24).evaluate(el => {
    const r = el.getBoundingClientRect();
    return el === document.activeElement &&
      el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }), "First newly loaded subject must have visible focus");
  const findSubject = panel.getByLabel("Find a subject");
  await findSubject.fill("ZONE 3-8-5/31");
  await panel.getByText("Zone 3-8-5/31 · 1 note", { exact: true }).waitFor();
  assert.equal(await showSubjects.count(), 0);
  // Count matching tags across the eligible notes, including those whose
  // headings have not been rendered. Each shared tag counts once.
  for (const [term, count] of [["ＴＯＰＩＣ 1", 8], ["zone 3-8", 160], ["ZONE", 1504]]) {
    await findSubject.fill(term);
    await panel.getByText(count + " subjects", { exact: true }).waitFor();
    assert.equal(await headings.count(), Math.min(24, count));
  }
  await findSubject.fill("Zone 1-");
  await panel.getByText("0 subjects", { exact: true }).waitFor();
  await findSubject.clear();
  assert.equal(await headings.count(), 24);
  assert.ok(await findSubject.evaluate(el => el === document.activeElement));
  console.log("PASS 1,520 eligible subjects, 24 initial headings, keyboard pagination, match beyond initial headings and no unrelated tags.");
  const links = panel.locator("ol li button");
  assert.equal(await links.count(), 0, "Collapsed subjects mounted references");
  const topic = panel.getByText("Topic 1 · 47 notes", { exact: true });
  assert.equal(await topic.count(), 1, "Read-through lost the old join after Undo");
  await topic.press("Enter");
  await links.first().waitFor();
  assert.equal(await links.count(), 24);
  await panel.getByText("Show note 1", { exact: true }).press("Enter");
  const firstNote = panel.getByText("Study 97", { exact: true });
  await firstNote.waitFor();
  await page.waitForFunction(note => {
    const summary = note.parentElement.querySelector("summary");
    return document.activeElement === summary && summary.getBoundingClientRect().top >= 0 &&
      note.getBoundingClientRect().bottom <= innerHeight;
  }, await firstNote.elementHandle());
  await button(page, "Show more references for Topic 1").press("Enter");
  await links.nth(24).waitFor();
  assert.equal(await links.count(), 47);
  assert.ok(await links.nth(24).evaluate(el => el === document.activeElement));
  await topic.press("Enter");
  await links.first().waitFor({ state: "detached" });
  await topic.press("Enter");
  await links.first().waitFor();
  assert.equal(await links.count(), 24);
  assert.equal(await panel.getByText("Study 97", { exact: true }).isVisible(), false);
  assert.deepEqual(errors, []);
  console.log("PASS 752 subject references deferred, scoped keyboard pagination and collapsed previews reset.");

  // Two subjects can point to the same page. Their keyboard controls
  // need the subject context without exposing the note before disclosure.
  const second = panel.getByText("Topic 2 · 47 notes", { exact: true });
  await second.press("Enter");
  const jumps = panel.getByRole("button", { name: "Go to Chapter 1 · p. 1", exact: true });
  await jumps.nth(1).waitFor();
  assert.ok(await page.locator(".vt-search").evaluate(el => el.scrollWidth <= el.clientWidth));
  const descriptions = controls => controls.evaluateAll(items => items.map(item =>
    (item.getAttribute("aria-describedby") || "").split(/\s+/)
      .map(id => document.getElementById(id)?.textContent.trim()).join(" ")));
  assert.deepEqual(await descriptions(jumps), ["Topic 1 · 47 notes", "Topic 2 · 47 notes"]);
  const previews = panel.getByText("Show note 1", { exact: true });
  assert.deepEqual(await descriptions(previews), [
    "Topic 1 · 47 notes Chapter 1 · p. 1",
    "Topic 2 · 47 notes Chapter 1 · p. 1",
  ]);
  const filter = panel.getByLabel("Find a subject");
  await filter.fill("Topic 2");
  await panel.getByText("1 subject", { exact: true }).waitFor();
  await previews.press("Enter");
  await firstNote.waitFor();
  await filter.focus();
  await page.keyboard.press("End");
  await page.keyboard.press("Backspace");
  await panel.getByText("16 subjects", { exact: true }).waitFor();
  assert.equal(await panel.locator("ol details[open]").count(), 0);
  assert.equal(await firstNote.isVisible(), false);
  assert.ok(await filter.evaluate(el => el === document.activeElement));
  await filter.fill("Topic 2");
  await panel.getByText("1 subject", { exact: true }).waitFor();
  assert.ok(await filter.evaluate(el => el === document.activeElement));
  console.log("PASS subject counts across unrendered tags, visible note text and private previews after Backspace.");
  await page.keyboard.press("Tab");
  assert.ok(await second.evaluate(el => el === document.activeElement));
  await page.keyboard.press("Tab");
  assert.ok(await jumps.first().evaluate(el => el === document.activeElement));
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Search page text");
  await page.getByText("1 of 6", { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log("PASS 320 × 240 at 200% text, visible notebook and search focus wrap, subject descriptions, filter and jump.");

  // A disputed visit cannot count as either earlier page. A future page
  // must stay out of scope whether skipped (5) or previously visited (6).
  for (let i = 0; i < 3; i++) await button(page, "Next page").press("Enter");
  await page.getByText("4 of 6", { exact: true }).waitFor();
  await page.evaluate(() => {
    const progress = JSON.parse(localStorage.getItem("vitrine-progress"));
    progress.seen = ["old-join", "shared-join", "3-1-6"];
    localStorage.setItem("vitrine-progress", JSON.stringify(progress));
  });
  await searchTrigger.press("Enter");
  await subjects.press("Enter");
  await panel.getByText("Topic 1 · 2 notes", { exact: true }).press("Enter");
  await links.first().waitFor();
  assert.deepEqual(await links.allTextContents(), ["Go to Chapter 1 · p. 1", "Go to Chapter 1 · p. 4"]);
  assert.deepEqual(errors, []);
  console.log("PASS disputed join visits and future pages excluded from notebook subjects.");
  await page.close();
}

// Large saved history on top of 144 real fixture pages, not a 50k-image library.
// Measure click through the synchronous progress save, excluding test transport.
async function checkProgress({ freshCabinet, seed, button, errors }) {
  const p = await freshCabinet();
  await seed(p);
  await p.evaluate(() => {
    const seen = Array.from({ length: 50000 }, (_, i) => "book-" + i);
    localStorage.setItem("vitrine-progress", JSON.stringify({
      seen, exported: seen.slice(0, 25000), bookmarks: ["3-1-6"], page: {}, history: [],
    }));
  });
  await p.reload();
  await button(p, "Start reading").click();
  await p.getByText("1 of 6", { exact: true }).waitFor();
  await p.evaluate(() => {
    const write = Storage.prototype.setItem;
    let start;
    window.turns = [];
    document.addEventListener("click", () => { start = performance.now(); }, true);
    Storage.prototype.setItem = function (key, value) {
      write.call(this, key, value);
      if (key === "vitrine-progress" && start !== undefined) {
        window.turns.push(performance.now() - start);
        start = undefined;
      }
    };
  });
  for (let i = 0; i < 30; i++) {
    const forward = i % 10 < 5;
    await button(p, forward ? "Next page" : "Previous page").click();
    const position = forward ? i % 10 + 2 : 10 - i % 10;
    await p.getByText(position + " of 6", { exact: true }).waitFor();
    await p.waitForFunction(n => window.turns.length === n, i + 1);
  }
  const times = await p.evaluate(() => window.turns.sort((a, b) => a - b));
  await p.reload();
  await button(p, "Resume").click();
  await p.getByText("1 of 6", { exact: true }).waitFor();
  const actual = await p.evaluate(() => {
    const { seen, exported, history, bookmarks } = JSON.parse(localStorage.getItem("vitrine-progress"));
    return [seen.length, exported.length, history[0], bookmarks];
  });
  assert.deepEqual(actual, [50006, 25000, "1-1-1", ["3-1-6"]]);
  assert.deepEqual(errors, []);
  console.log("PASS 30 page turns, 50k saved IDs, 25k exported and resume after reload.", {
    medianMs: (times[14] + times[15]) / 2, p95Ms: times[28],
  });
  await checkQuotaRetry(p, button);
  assert.deepEqual(errors, []);
  await p.close();
}

// A bookmark grows progress by only a few characters. Fill the last block
// down to one character and observe the browser's own write refusal.
async function checkQuotaRetry(page, button) {
  await page.setViewportSize({ width: 320, height: 480 });
  await page.evaluate(() => {
    const block = "x".repeat(256 * 1024);
    const put = (key, value) => {
      try {
        localStorage.setItem(key, value);
        return true;
      } catch (error) {
        if (error.name !== "QuotaExceededError") throw error;
        return false;
      }
    };
    window.fillerKeys = ["quota-tail"];
    localStorage.setItem("quota-tail", "");
    for (let i = 0; i < 64; i++) {
      const key = "quota-block-" + i;
      if (!put(key, block)) break;
      window.fillerKeys.push(key);
      if (i === 63) throw Error("Origin quota exceeds the 16 MiB fixture budget.");
    }
    let available = 0;
    for (let step = block.length; step; step >>= 1) {
      if (put("quota-tail", "x".repeat(available + step))) available += step;
    }
    window.beforeQuota = localStorage.getItem("vitrine-progress");
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      try {
        write.call(this, key, value);
      } catch (error) {
        if (key === "vitrine-progress") window.refusal = error.name;
        throw error;
      }
    };
  });
  await button(page, "Bookmark").click();
  await page.getByRole("button", { name: "Bookmark", pressed: true }).waitFor();
  const refused = await page.evaluate(() => {
    const unchanged = localStorage.getItem("vitrine-progress") === window.beforeQuota;
    for (const key of window.fillerKeys) localStorage.removeItem(key);
    return [window.refusal, unchanged];
  });
  assert.deepEqual(refused, ["QuotaExceededError", true]);
  await page.getByText("Reading progress is only in this tab. Check browser storage and turn a page to retry before closing.", {exact:true}).waitFor();
  // Check hit targets while the warning is still on screen. The user may
  // turn a page to retry without first dismissing the message.
  const warning = page.locator('[data-sonner-toast][data-mounted="true"]');
  await warning.hover();
  assert.ok(await warning.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 &&
      rect.bottom <= document.querySelector(".vr footer").getBoundingClientRect().top &&
      el.scrollWidth <= el.clientWidth;
  }), "Warning clips or covers the reader footer");
  const controls = page.locator(".vr footer button, .vr footer input");
  assert.ok(await controls.evaluateAll(items => items.length >= 3 && items.every(item => {
    const rect = item.getBoundingClientRect();
    return item.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
  })), "Warning blocks a reader control");
  const dismiss = button(warning, "Close toast");
  assert.ok(await dismiss.evaluate(el => el.offsetWidth >= 32 && el.offsetHeight >= 32));
  await button(page, "Bookmark").focus();
  await page.keyboard.press("Alt+KeyT");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  assert.ok(await dismiss.evaluate(el => el === document.activeElement));
  await page.keyboard.press("Enter");
  await warning.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.closest(".vr"));
  console.log("PASS 320 px progress warning leaves the footer usable and returns keyboard focus to the reader.");
  await button(page, "Next page").click();
  await page.getByText("2 of 6", { exact: true }).waitFor();
  await page.getByText("Reading progress saved.", {exact:true}).waitFor();
  await page.reload();
  await button(page, "Resume").click();
  await page.getByText("2 of 6", { exact: true }).waitFor();
  const saved = await page.evaluate(() => {
    const { seen, exported, bookmarks, history } = JSON.parse(localStorage.getItem("vitrine-progress"));
    return [seen.length, exported.length, bookmarks.sort(), history.slice(0, 2)];
  });
  assert.deepEqual(saved, [50006, 25000, ["1-1-1", "3-1-6"], ["1-1-2", "1-1-1"]]);
  await button(page, "Previous page").click();
  await page.getByRole("button", { name: "Bookmark", pressed: true }).waitFor();
  console.log("PASS actual localStorage quota refused a bookmark, then page turn saved it after space was freed. Verified after reload with 50k IDs.");
}
