// Run from the repository root after npm ci: node scripts/accessibility-browser.mjs
// Chrome by default. Set VITRINE_BROWSER to chromium, firefox or webkit.
// Add --dialog-wraps for the large-text keyboard fixture.
// Add --print-restart for a two-volume test with disposable persistent Chromium.
// Add --pdf-retries to run only the two-page export keyboard fixture.
import { createRequire } from "node:module";
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { launchFixtureBrowser } from "./fixture-browser.mjs";
import { checkDialogWrap } from "./dialog-wrap.mjs";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const axePath =
  process.env.VITRINE_AXE_PATH || createRequire(import.meta.url).resolve("axe-core/axe.min.js");
const root = fileURLToPath(new URL("../", import.meta.url));
const dir = await mkdtemp(join(root, ".accessibility-test-"));
const origin = "https://vitrine.test";
let browser;
async function run() {
  const printRestart = process.argv.includes("--print-restart");
  const pdfOnly = process.argv.includes("--pdf-retries");
  const wrapsOnly = process.argv.includes("--dialog-wraps");
  await writeFile(join(dir, "library.css"), '@import "../src/styles.css"; @source "../src";');
  await writeFile(
    join(dir, "index.html"),
    '<!doctype html><html lang="en"><title>Vitrine</title><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="./entry.tsx"></script>',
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
  if (!printRestart) browser = await launchFixtureBrowser();
  const errors = [];
  async function freshCabinet() {
    const options = {
      viewport: { width: 1280, height: 844 },
      reducedMotion: "reduce",
      // Firefox returns NS_ERROR_OFFLINE before routing. All engines use the
      // same strict local asset allowlist below, with service workers disabled.
      offline: process.env.VITRINE_BROWSER !== "firefox",
      serviceWorkers: "block",
    };
    let page;
    if (printRestart) {
      const { chromium } = await import("playwright");
      browser = await chromium.launchPersistentContext(join(dir, "print-profile"), {
        ...options, channel: process.env.VITRINE_BROWSER || "chrome",
      });
      page = browser.pages()[0] ?? await browser.newPage();
    } else page = await browser.newPage(options);
    page.setDefaultTimeout(pdfOnly ? 30000 : 10000);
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
  let p = await freshCabinet();
  const violations = [];
  async function audit(screen) {
    if (!(await p.evaluate(() => Boolean(window.axe)))) await p.addScriptTag({ path: axePath });
    const result = await p.evaluate(async () => {
      await Promise.allSettled(
        document
          .getAnimations()
          .filter((animation) => animation.effect.getTiming().iterations !== Infinity)
          .map((animation) => animation.finished),
      );
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const outcome = await window.axe.run(document, { elementRef: true });
      // Axe also reports text underneath stacked dialogs. Check the foreground
      // independently while retaining the full document's results below.
      const foreground = [...document.querySelectorAll('[role="dialog"]')].find(
        (el) => !el.closest('[aria-hidden="true"]'),
      );
      const unresolved = outcome.incomplete
        .filter((rule) => rule.id === "color-contrast")
        .flatMap((rule) => rule.nodes)
        .filter((node) =>
          foreground?.contains(node.element) ||
          (node.element.closest(".vr") && !node.element.closest('[aria-hidden="true"], [inert]')),
        )
        .map((node) => node.target);

      // Axe skips placeholder text. Composite its actual CSS color (including
      // partial opacity) onto each opaque field before measuring luminance.
      const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
      const luminance = () => {
        const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
        if (a !== 255) throw new Error("Expected an opaque field background");
        const linear = (v) => (v <= 10 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4);
        return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
      };
      const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      // Text contrast does not cover the boundary of an empty field.
      const solid = (color) => {
        context.clearRect(0, 0, 1, 1);
        context.globalAlpha = 1;
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        return luminance();
      };
      const boundaries = [];
      const controls = (foreground ?? document).querySelectorAll(
        "#search, #page-url, #from-chapter, #to-chapter, .vr-options select, " +
        ".vn-sheet textarea, .vn-sheet input:is([type=search], [type=text], :not([type])), " +
        ":is(.vs-window, .vm-window, .vl-picker) :is(input:not([type=checkbox]), select, textarea), " +
        "[role=dialog].bg-surface :is(input, select, textarea).bg-bg",
      );
      for (const field of controls) {
        if (!field.getClientRects().length || field.disabled) continue;
        const style = getComputedStyle(field);
        const panel = field.closest(
          "#vt-import, .vn-sheet, .vr-options, .vs-window, .vm-window, .vl-dialog, " +
          "[role=dialog].bg-surface, body",
        );
        const outside = solid(getComputedStyle(panel).backgroundColor);
        const inside = solid(style.backgroundColor);
        const edge = solid(style.borderTopColor);
        boundaries.push({
          name: field.id || field.getAttribute("aria-label") || field.placeholder || field.tagName,
          contrast: parseFloat(style.borderTopWidth) ? Math.min(ratio(inside, edge), ratio(outside, edge)) : 0,
        });
      }
      const placeholders = [];
      for (const field of (foreground ?? document).querySelectorAll(":placeholder-shown:enabled")) {
        if (!field.getClientRects().length) continue;
        const hint = getComputedStyle(field, "::placeholder");
        const bg = solid(getComputedStyle(field).backgroundColor);
        context.globalAlpha = Number(hint.opacity);
        context.fillStyle = hint.color;
        context.fillRect(0, 0, 1, 1);
        const fg = luminance();
        placeholders.push({ hint: field.placeholder, ratio: ratio(bg, fg) });
      }
      // Axe cannot resolve these backgrounds under a backdrop. Measure
      // the visible labels against their opaque toolbar before opening it.
      const toolbarText = [];
      if (!foreground) {
        for (const el of document.querySelectorAll(
          '.vr-tools h2, .vr-tools small, .vr-tools output, .vr-tools button[aria-keyshortcuts="0"]',
        )) {
          if (!el.getClientRects().length) continue;
          const panel = el.closest(".vr-zoom, .vr-tools");
          const bg = solid(getComputedStyle(panel).backgroundColor);
          toolbarText.push([el.tagName, ratio(bg, solid(getComputedStyle(el).color))]);
        }
      }
      return {
        toolbarText,
        readerModal: Boolean(foreground && document.querySelector(".vr")),
        unresolved,
        boundaries,
        placeholders,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        passes: outcome.passes.length,
        incomplete: outcome.incomplete.map((row) => row.id),
        failures: outcome.violations.map((rule) => ({
          rule: rule.id,
          count: rule.nodes.length,
          html: rule.nodes[0].html.slice(0, 144),
          reason: rule.nodes[0].failureSummary?.slice(0, 260),
        })),
      };
    });
    assert.deepEqual(result.unresolved, [], screen + " foreground contrast");
    for (const [tag, contrast] of result.toolbarText)
      assert(contrast >= 4.5, screen + " toolbar " + tag + " contrast " + contrast);
    // Keyboard trapping alone cannot detect a background control exposed
    // to assistive technology by an aria-live descendant.
    if (result.readerModal) {
      const tools = p.locator(".vr-tools");
      for (const role of ["button", "slider", "status"])
        assert.equal(await tools.getByRole(role).count(), 0, screen + " exposes reader " + role);
    }
    if (["Studio", "Front and back", "Series details", "Read later", "Inspect"].includes(screen))
      assert(result.boundaries.length, screen + " should have visible editable fields");
    for (const { name, contrast } of result.boundaries)
      assert(contrast >= 3, screen + " field boundary “" + name + "” contrast " + contrast);
    for (const { hint, ratio } of result.placeholders)
      assert(ratio >= 4.5, screen + " placeholder “" + hint + "” contrast " + ratio);
    if (result.failures.length) console.error(screen, JSON.stringify(result.failures));
    console.log(
      screen,
      result.passes,
      "passed. Needs review",
      result.incomplete.join(", ") || "none",
    );
    if (result.overflow || result.failures.length) violations.push(screen);
    if (screen.startsWith("Gallery"))
      assert.ok(
        !result.incomplete.includes("color-contrast"),
        screen + " has unresolved text contrast",
      );
  }
  if (!pdfOnly && !wrapsOnly && !printRestart) {
    await audit("Empty");
    const address = p.locator("#page-url");
    await address.focus();
    await p.keyboard.type("https://example.org/book?chapter=2");
    assert.equal(await address.inputValue(), "https://example.org/book?chapter=2");
    await address.clear();
    const [chooser] = await Promise.all([p.waitForEvent("filechooser"), button(p, "Files").click()]);
    assert(chooser.isMultiple());
    await chooser.setFiles([]);
    await p.context().close();
    p = await freshCabinet();
  }
  await p.evaluate(async (small) => {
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
      const names = small ? ["Ash & Iron"] : ["Ash & Iron", "The Blue Orchard", "The Long Crossing"];
      const rows = [];
      for (let s = 1; s <= names.length; s++) {
        for (let n = 1; n <= 2; n++)
          for (let j = 1; j <= (small ? 1 : 6); j++) {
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
              sourcePage: "https://example.org/comic/book" + s + "-chapter-" + n + "/",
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
        t.objectStore("shelves").put({ id: "s" + (index + 1), name, createdAt: index + 1 }),
      );
      rows.forEach((row) => t.objectStore("pieces").put(row));
      await new Promise((resolve, reject) => {
        t.oncomplete = resolve;
        t.onabort = () => reject(t.error);
      });
    } finally {
      db.close();
    }
  }, pdfOnly);
  if (pdfOnly) {
    const { checkPdfRetries } = await import("./pdf-retries.mjs");
    await checkPdfRetries(p);
    assert.deepEqual(errors, []);
    return;
  }
  await p.reload();
  await p.locator(".vt-volume").first().waitFor();
  assert.equal(await p.locator(".vt-volume").count(), 3);

  if (printRestart) {
    const { checkPrintRestart } = await import("./print-restart.mjs");
    await checkPrintRestart(p, async () => {
      await browser.close();
      return freshCabinet();
    });
    assert.deepEqual(errors, []);
    return;
  }
  if (wrapsOnly) {
    const { checkCabinetWraps } = await import("./cabinet-wraps.mjs");
    await checkCabinetWraps(p);
    assert.deepEqual(errors, []);
    return;
  }

  // Page width alone misses overlapping buttons and zero-width chapter labels.
  await p.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  await p.setViewportSize({ width: 800, height: 700 });
  const filter = p.getByLabel("Filter chapters");
  assert(
    await filter.evaluate((el) =>
      el.getBoundingClientRect().top >= document.querySelector(".vt-bar").getBoundingClientRect().bottom,
    ),
    "Search should leave room for the sort control at 200% text",
  );
  await button(p, "List view").press("Enter");
  await button(p, "Select all").press("Space");
  const selected = p.locator('.vt-chapter [aria-pressed="true"]');
  assert.equal(await selected.count(), 6);
  for (const width of [800, 568, 320]) {
    await p.setViewportSize({ width, height: 700 });
    const legible = await p.locator(".vt-chapter").evaluateAll((rows) =>
      rows.every((row) => {
        const [toggle, details, read] = row.querySelectorAll("button");
        const caption = details.querySelector(".truncate");
        const label = details.getBoundingClientRect();
        const next = read.getBoundingClientRect();
        return (
          toggle.getBoundingClientRect().right <= label.left &&
          (label.right <= next.left || label.bottom <= next.top) &&
          caption.clientWidth > 0 &&
          caption.scrollWidth <= caption.clientWidth
        );
      }),
    );
    assert(legible, "Clipped chapter controls at 200% text, width " + width);
  }
  await filter.focus();
  await p.keyboard.type("orchard");
  assert.equal(await selected.count(), 0);
  await button(p, "Select all").press("Enter");
  assert.equal(await selected.count(), 2);
  await button(p, "Clear search").press("Enter");
  assert(await filter.evaluate((el) => document.activeElement === el));
  assert.equal(await selected.count(), 0);
  await button(p, "Gallery view").press("Enter");
  await p.evaluate(() => document.documentElement.style.removeProperty("font-size"));
  await p.setViewportSize({ width: 1280, height: 844 });
  console.log("PASS keyboard bulk selection and search at 200% text.");

  // axe cannot determine whether Radix's aria-hidden background elements
  // are tabbable. Check every stop until focus cycles in each direction.
  async function checkFocusCycle(name) {
    const dialog = p.getByRole("dialog");
    await p.waitForFunction(() => document.activeElement?.closest('[role="dialog"]'));
    for (const key of ["Tab", "Shift+Tab"]) {
      const stops = await dialog.evaluate(
        (node) => node.querySelectorAll("button,input,select,textarea,summary,a,[tabindex]").length,
      );
      const first = await p.evaluateHandle(() => document.activeElement);
      let returned = false;
      for (let i = 0; i <= stops + 2; i++) {
        await p.keyboard.press(key);
        assert(
          await dialog.evaluate(
            (node) =>
              node.contains(document.activeElement) &&
              !document.activeElement.closest('[aria-hidden="true"], [inert]'),
          ),
          name + " lost focus on " + key,
        );
        if (await p.evaluate((initial) => document.activeElement === initial, first)) {
          returned = true;
          break;
        }
      }
      await first.dispose();
      assert(returned, name + " did not cycle focus with " + key);
    }
  }
  // Focus can remain in the foreground dialog while its first or last
  // control is clipped by a scroll container after a narrow reflow.
  const edges = new Map([
    ["Keys", ["Close", "Keyboard shortcuts"]],
    ["Read later", ["Close reading list", "Add chapter"]],
    ["Export history", ["Close history", "Close history"]],
    ["Series details", ["Close series details", "Cancel"]],
    ["Save (1)", ["Close save dialog", "Pack CBZ"]],
    ["Reading settings", ["Zoom out", "Done"]],
    ["Inspect", ["Close", "Remove"]],
  ]);
  async function checkNarrowWrap(name, dialog) {
    const pair = edges.get(name);
    if (!pair) return;
    const first = button(dialog, pair[0]);
    const last = name === "Keys"
      ? dialog.getByRole("list", { name: pair[1] })
      : button(dialog, pair[1]);
    const viewport = p.viewportSize();
    await first.focus();
    await p.setViewportSize({ width: 320, height: 240 });
    await p.evaluate(() => (document.documentElement.style.fontSize = "200%"));
    await p.evaluate(() => new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    ));
    assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), name + " overflows");
    if (name === "Series details") {
      await p.evaluate(() => (document.body.style.fontSize = "1rem"));
      await dialog.getByLabel("Tags", { exact: true }).press("Tab");
      const notes = dialog.getByLabel("Series notes");
      for (const height of [240, 700]) {
        await p.setViewportSize({ width: 320, height });
        assert(await notes.evaluate(async field => {
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const r = field.getBoundingClientRect();
          const panel = field.closest('[role="dialog"]').getBoundingClientRect();
          const content = field.closest(".vm-content").getBoundingClientRect();
          return document.activeElement === field && r.top >= Math.max(panel.top, content.top) - 1 &&
            r.bottom <= Math.min(panel.bottom, content.bottom) + 1 &&
            document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === field;
        }), "Series notes hidden behind the footer at 320 × " + height);
      }
      await p.evaluate(() => document.body.style.removeProperty("font-size"));
      await p.setViewportSize({ width: 320, height: 240 });
    }
    const endItem = name === "Keys" ? last.locator("kbd").last() : undefined;
    await checkDialogWrap(p, first, last, endItem);
    await p.evaluate(() => document.documentElement.style.removeProperty("font-size"));
    await p.setViewportSize(viewport);
  }
  async function modal(name, title) {
    const dialog = p.getByRole("dialog", { name: title, exact: true });
    await button(p, name).focus();
    await p.keyboard.press("Enter");
    await dialog.waitFor();
    assert.equal(await p.getByRole("dialog").count(), 1, name + " exposes background dialogs");
    await audit(name);
    if (name === "Search page text") {
      const summary = dialog.locator(".vt-model summary");
      await summary.press("Enter");
      const model = dialog.getByLabel("Local language model");
      await model.setInputFiles({
        name: "missing-language.traineddata",
        mimeType: "application/octet-stream",
        buffer: Buffer.from("invalid"),
      });
      await dialog.getByText(/Unrecognized OCR model/).waitFor();
      await audit("OCR language picker");
      await model.focus();
    }
    assert(
      await p.getByRole("dialog").evaluate((node) => {
        const rect = node.getBoundingClientRect();
        return (
          rect.top >= 0 &&
          rect.bottom <= window.innerHeight + 1 &&
          node.scrollWidth <= node.clientWidth
        );
      }),
      name + " exceeds viewport",
    );
    await checkFocusCycle(name);
    await checkNarrowWrap(name, dialog);
    await p.evaluate(() => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "https://example.invalid/unrequested");
      document.activeElement.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
      document.activeElement.dispatchEvent(
        new DragEvent("drop", { dataTransfer: clipboardData, bubbles: true, cancelable: true }),
      );
    });
    assert.equal(await p.evaluate(() => localStorage.getItem("vitrine-url")), null);
    await p.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await p.waitForFunction(
      (trigger) => trigger === document.activeElement,
      await button(p, name).elementHandle(),
    );
  }
  for (const theme of ["midnight", "mono", "archive"]) {
    await p.getByLabel("Appearance").selectOption(theme);
    await audit("Gallery " + theme);
  }
  await p.setViewportSize({ width: 320, height: 700 });
  await audit("Gallery mobile");
  const title = p.locator(".vt-feature h2");
  const original = await title.textContent();
  await title.evaluate(
    (node) => (node.textContent = "Across the Water and Beyond the Fog — LongUnbrokenSeriesName"),
  );
  await audit("Gallery long title");
  await title.evaluate((node, text) => (node.textContent = text), original);
  for (const name of ["Keys", "Cabinet backup", "Read later"]) await modal(name);
  await button(p, "Studio").click();
  await audit("Studio");
  await checkFocusCycle("Studio");
  await button(p, "Add Chapter 1").click();
  await audit("Populated Studio");
  await checkFocusCycle("Populated Studio");
  const focused = async (name) =>
    assert(
      await button(p, name).evaluate((node) => node === document.activeElement),
      name + " should have focus",
    );
  await focused("Add Chapter 2");
  await p.keyboard.press("Enter");
  await focused("Arrange pages in Chapter 1");
  await button(p, "Move Chapter 2 up").click();
  await focused("Arrange pages in Chapter 2");
  await button(p, "Move Chapter 2 down").click();
  await focused("Arrange pages in Chapter 2");
  await button(p, "Remove Chapter 2").click();
  await focused("Arrange pages in Chapter 1");
  await modal("Front and back", "Front and back matter");
  await modal("Check pages", "Check volume pages");
  await modal("Export history", "Export history");
  await button(p, "Arrange pages in Chapter 1").click();
  await p.setViewportSize({ width: 320, height: 240 });
  const visibleCommand = async (name) => {
    await focused(name);
    await p.evaluate(() => new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    ));
    assert(await button(p, name).evaluate(el => {
      const rect = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    }), name + " moved out of view");
  };
  await button(p, "Page 3, original 3").press("Enter");
  await button(p, "Earlier").press("Enter");
  await visibleCommand("Earlier");
  await p.keyboard.press("Enter");
  await focused("Page 1, original 3");
  await button(p, "Undo").press("Enter");
  await visibleCommand("Undo");
  await p.keyboard.press("Enter");
  await focused("Page 3, original 3");
  await p.getByRole("spinbutton", { name: "Position" }).fill("6");
  await button(p, "Move").press("Enter");
  await focused("Page 6, original 3");
  await button(p, "Undo").press("Enter");
  await focused("Page 3, original 3");
  // Grid tracks can shrink below their images without overflowing the
  // viewport. Check the actual labels and wrapping controls, even offscreen.
  for (const [width, height] of [
    [1280, 844],
    [568, 320],
    [320, 700],
  ]) {
    await p.setViewportSize({ width, height });
    const overlaps = await p.getByRole("dialog").evaluate((sheet) => {
      const clipped = [];
      for (const tile of sheet.querySelectorAll(".vs-grid button")) {
        const caption = tile.querySelector("small").getBoundingClientRect();
        const image = tile.querySelector("img").getBoundingClientRect();
        if (
          image.bottom > caption.top + 1 ||
          caption.bottom > tile.getBoundingClientRect().bottom + 1
        )
          clipped.push(tile.innerText);
      }
      for (const control of sheet.querySelectorAll(".vs-tools button, footer button, .vs-join")) {
        if (control.scrollWidth > control.clientWidth + 1) clipped.push(control.innerText);
      }
      return clipped;
    });
    assert.deepEqual(overlaps, [], "Clipped contact sheet controls at " + width);
  }
  await audit("Page order");
  await checkFocusCycle("Page order");
  await modal("Crop", "Crop page");
  await modal("Insert or replace", "Choose a library page");
  await button(p, "Apply order").click();
  p.once("dialog", (dialog) => dialog.accept());
  await button(p, "Close Studio").click();
  await p.getByRole("dialog").waitFor({ state: "hidden" });
  await p.locator(".vt-volume").first().click();
  await audit("Series");
  await modal("Series details");
  await button(p, "Select Chapter 1").click();
  await p.setViewportSize({ width: 568, height: 320 });
  await modal("PDF (1)");
  await modal("Save (1)");
  await p.setViewportSize({ width: 320, height: 700 });
  await p.getByRole("button", { name: /Chapter 1 6 pages/ }).click();
  await audit("Chapter pages");
  await button(p, "All series").click();
  await button(p, "Start reading").click();
  await audit("Reader");
  await p.keyboard.press("F1");
  await p.getByRole("dialog", { name: "Keys" }).waitFor();
  await p.keyboard.press("F1");
  await p.getByRole("dialog").waitFor({ state: "hidden" });
  await p.waitForFunction(() => document.activeElement?.classList.contains("vr-stage"));
  await p.setViewportSize({ width: 1280, height: 844 });
  await audit("Reader desktop");
  // Both the header and settings have zoom controls on a wide screen.
  await p.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  await button(p, "Reading settings").press("Enter");
  const options = p.getByRole("dialog", { name: "Reading settings" });
  await options.waitFor();
  await audit("Reading settings at 200% text");
  assert.equal(await p.getByRole("group", { name: "Page zoom" }).count(), 1);
  await p.keyboard.press("Escape");
  await options.waitFor({ state: "hidden" });
  await p.evaluate(() => document.documentElement.style.removeProperty("font-size"));
  // Narrowing the viewport hides the toolbar zoom buttons. Continue
  // through settings without the keyboard user having to find them again.
  await button(p, "Zoom in").press("Enter");
  await p.setViewportSize({ width: 320, height: 700 });
  await p.locator(".vr header .vr-zoom").waitFor({ state: "detached" });
  await focused("Reading settings");
  await p.keyboard.press("Enter");
  await button(options, "Reset zoom · 125%").press("Enter");
  await p.setViewportSize({ width: 1280, height: 844 });
  await p.locator(".vr header .vr-zoom").waitFor();
  await focused("Reset zoom · 100%");
  await p.keyboard.press("Escape");
  await options.waitFor({ state: "hidden" });
  await p.setViewportSize({ width: 320, height: 700 });
  console.log("PASS reader keyboard zoom across compact and wide toolbars.");
  await modal("Reading settings", "Reading settings");
  await button(p, "Reading settings").press("Enter");
  await button(options, "Zoom in").press("Enter");
  assert.equal(await options.getByRole("status").innerText(), "Zoom 125%");
  const zoomOut = button(options, "Zoom out");
  await zoomOut.press("Enter");
  assert(await zoomOut.isDisabled());
  await focused("Zoom out");
  await p.setViewportSize({ width: 568, height: 320 });
  const trim = options.getByRole("slider", { name: "Trim margins" });
  if (await trim.count()) {
    await trim.press("ArrowRight");
    await button(options, "Reset trim").press("Enter");
    assert(await trim.evaluate((el) => el === document.activeElement));
    assert.equal(await trim.inputValue(), "0");
  }
  await checkFocusCycle("Landscape settings");
  await checkDialogWrap(p, zoomOut, button(options, "Done"));
  await p.setViewportSize({ width: 320, height: 480 });
  await p.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  assert(await options.evaluate((el) => el.scrollWidth <= el.clientWidth));
  await p.evaluate(() => document.documentElement.style.removeProperty("font-size"));
  await p.mouse.click(4, 90);
  await options.waitFor({ state: "hidden" });
  await p.waitForFunction(
    (trigger) => document.activeElement === trigger,
    await button(p, "Reading settings").elementHandle(),
  );
  await p.setViewportSize({ width: 320, height: 700 });
  await button(p, "Reading settings").click();
  await button(p, "Done").focus();
  await p.keyboard.press("b");
  await p.keyboard.press("Enter");
  await p.waitForFunction(
    () => document.activeElement?.getAttribute("aria-label") === "Reading settings",
  );
  assert.equal(await button(p, "Bookmark").getAttribute("aria-pressed"), "false");
  for (const name of ["Notebook", "Search page text", "Inspect"]) await modal(name);
  await p.keyboard.press("Escape");
  await button(p, "Resume").waitFor();
  await focused("Resume");
  await button(p, "Reading history").click();
  const history = p.getByRole("region", { name: "Reading history" });
  await history.getByRole("button").first().click();
  await button(p, "Library").click();
  assert(
    await history
      .getByRole("button")
      .first()
      .evaluate((node) => node === document.activeElement),
  );
  const smart = p.getByLabel("Smart collection");
  await smart.selectOption("reading");
  const cover = p.locator(".vt-volume").first();
  await cover.focus();
  await p.keyboard.press("Enter");
  const heading = p.locator(".vt-series h2").first();
  await heading.waitFor();
  assert(await heading.evaluate((node) => node === document.activeElement));
  const read = button(p, "Read").nth(1);
  await read.focus();
  await p.keyboard.press("Enter");
  await button(p, "Library").waitFor();
  await p.keyboard.press("Escape");
  await read.waitFor();
  assert(await read.evaluate((node) => node === document.activeElement));
  await button(p, "All series").click();
  await cover.waitFor();
  assert.equal(await smart.inputValue(), "reading");
  assert(await cover.evaluate((node) => node === document.activeElement));
  assert(await history.isVisible());
  // A previously unopened title leaves its collection as soon as it is read.
  // Return to the filter instead of jumping to a different title.
  await smart.selectOption("unopened");
  await cover.click();
  await read.click();
  await button(p, "Library").click();
  await button(p, "All series").click();
  assert(await smart.evaluate((node) => node === document.activeElement));
  await button(p, "Read later").click();
  await button(p, "Add chapter").click();
  await p.locator(".vl-open").first().click();
  await button(p, "Library").click();
  await focused("Read later");
  console.log("PASS gallery, series, reader and history keyboard focus with retained collection.");
  assert.deepEqual(errors, []);
  assert.deepEqual(violations, []);
  console.log(
    "PASS isolated axe accessibility scans and horizontal overflow checks in",
    process.env.VITRINE_BROWSER || "chrome",
  );
}

try {
  await run();
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
