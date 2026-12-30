// VITRINE_BROWSER=chromium node --experimental-strip-types scripts/offline-reader-browser.mjs
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { checkBoundary } from "./offline-boundary.mjs";
import { checkPendingRetry } from "./offline-pending-retry.mjs";
import { checkProgress } from "./offline-progress.mjs";
import { withOfflineFixture } from "./offline-fixture.mjs";

const entry = fileURLToPath(new URL("./offline-reader-fixture.jsx", import.meta.url));
const bundle = await build({
  configFile: false,
  logLevel: "error",
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  plugins: [react()],
  build: { write: false, lib: { entry, formats: ["iife"], name: "mount" } },
});
const { output } = Array.isArray(bundle) ? bundle[0] : bundle;
const js = output.find((item) => item.type === "chunk" && item.isEntry);
assert.deepEqual(js.imports, []);
assert.ok(!Object.keys(js.modules).some((id) => /\/(offline-book|local-library)\.ts$/.test(id)));

async function mountPreview(page, pages) {
  await page.setContent(
    '<!doctype html><html lang="en"><head><title>Offline fixture</title></head><body><main id="app"></main></body></html>',
  );
  await page.evaluate((pages) => {
    window.fixturePages = pages;
  }, pages);
  await page.addScriptTag({ content: js.code });
}

await withOfflineFixture(async (page, fixture) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.name));
  page.setDefaultTimeout(8000);
  await page.setViewportSize({ width: 320, height: 660 });
  await mountPreview(page, fixture.pages);
  const status = page.getByRole("status");
  const expectStatus = async (text) => status.filter({ hasText: text }).waitFor();
  const button = (name) => page.getByRole("button", { name, exact: true });
  const pixel = async (expected) => {
    assert.equal(await page.getByRole("img").count(), expected[3] === 0 ? 0 : 1);
    const value = await page
      .locator("canvas")
      .evaluate((canvas) => Array.from(canvas.getContext("2d").getImageData(2, 1, 1, 1).data));
    assert.deepEqual(value, expected);
  };
  const red = [255, 0, 0, 255],
    blue = [0, 0, 255, 255],
    blank = [0, 0, 0, 0];
  await expectStatus(/Chapter 1 · Page 1/i);
  await pixel(red);
  await button("Next page").click();
  await expectStatus(/Skipped 1/i);
  await expectStatus(/Chapter 2 · Page 1/i);
  await pixel(blue);
  const field = page.getByLabel("Page number", { exact: true });
  await field.fill("2");
  await button("Go").click();
  await expectStatus(/Source required/i);
  await pixel(blank);
  await fixture.damage();
  await button("Previous page").click();
  await expectStatus(/Page unavailable/i);
  await pixel(blank);
  await fixture.repair();
  await button("Retry page").focus();
  await page.keyboard.press("Enter");
  await expectStatus(/^Chapter 1 · Page 1\s*$/i);
  assert.ok(
    await page
      .getByRole("region", { name: "Offline preview" })
      .evaluate((node) => node === document.activeElement),
  );
  await pixel(red);
  await button("Next page").focus();
  await page.keyboard.press("End");
  await expectStatus(/Chapter 2 · Page 2/i);
  await pixel([0, 255, 0, 255]);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.keyboard.press("Home");
  await expectStatus(/Chapter 1 · Page 1/i);
  await pixel(red);
  await page.evaluate(() => {
    document.documentElement.dir = "rtl";
  });
  await page.keyboard.press("ArrowLeft");
  await expectStatus(/Chapter 2 · Page 1 Skipped 1/i);
  await pixel(blue);
  await page.keyboard.press("ArrowRight");
  await expectStatus(/Chapter 1 · Page 1 Skipped 1/i);
  await pixel(red);
  await page.evaluate(() => {
    document.documentElement.removeAttribute("dir");
  });
  await page.keyboard.press("ArrowRight");
  await expectStatus(/Chapter 2 · Page 1 Skipped 1/i);
  await pixel(blue);
  assert.ok(!/private-|\.png|catalog\.sqlite/.test(await page.locator("body").innerText()));
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.keyboard.press("[");
  await expectStatus(/Chapter 1 · Page 1/i);
  await pixel(red);
  await page.keyboard.press("]");
  await expectStatus(/Chapter 2 · Page 1/i);
  await pixel(blue);
  await page.keyboard.press("PageDown");
  await expectStatus(/Chapter 2 · Page 2/i);
  await page.keyboard.press("PageUp");
  await expectStatus(/Chapter 2 · Page 1/i);
  await field.focus();
  await page.keyboard.press("Home");
  assert.equal(await field.inputValue(), "3", "Input editing must not jump to another page");
  await field.fill("1");
  await page.keyboard.press("Enter");
  await expectStatus(/Chapter 1 · Page 1/i);
  await page.keyboard.press("]");
  await expectStatus(/Chapter 2 · Page 1/i);
  await pixel(blue);
  console.log("PASS desktop keyboard chapter and page turns and numeric page entry.");
  // A direct jump returns focus to the preview.
  // The notice must be on screen even when there is no canvas to reveal.
  await page.setViewportSize({ width: 320, height: 240 });
  await page.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  await field.fill("2");
  await field.press("Enter");
  await expectStatus(/Source required/i);
  await pixel(blank);
  for (const width of [320, 568, 320]) {
    await page.setViewportSize({ width, height: 240 });
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    assert(
      await status.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return (
          box.top >= -1 &&
          box.bottom <= innerHeight + 1 &&
          document.activeElement === el.closest("section")
        );
      }),
      "The missing-source notice must be visible without losing preview focus.",
    );
  }
  console.log("PASS missing-source notice and keyboard focus after a direct jump at 200% text.");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.previewClosed === true);
  assert.equal(await page.locator("canvas").count(), 0);
  assert.deepEqual(errors, []);
});
console.log(
  "PASS offline reader chapter gap, direct reference, damaged copy and retry, bidirectional keyboard navigation, pixel checks, unmount and zero network requests.",
);

await withOfflineFixture((page, fixture) => checkPendingRetry(page, fixture, mountPreview));
await withOfflineFixture((page, fixture) => checkBoundary(page, fixture, mountPreview));
console.log(
  "PASS final page loading at boundary, close during retry, late error isolation and zero requests.",
);

// A well-formed first entry must not cause a read before the rest of the
// snapshot has been checked. Neither the DOM nor logs may echo metadata.
await withOfflineFixture(async (page) => {
  const first = { chapter: 1, page: 1, requiresSource: false };
  const empty = [];
  const malformed = [
    [{ ...first, chapter: 0 }],
    [{ ...first, page: 0 }],
    [first, { ...first, page: "private-123/catalog.sqlite" }],
    [first, { chapter: 1, page: 2 }],
    [first, { ...first, page: 2, requiresSource: 0 }],
    [first, { ...first, page: 3 }],
    [first, { ...first, chapter: 3 }],
    [first, { ...first, chapter: 2, page: 2 }],
    [first, first],
    [first, null],
    new Array(3),
    null,
    { length: 0 },
  ];
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.name));
  page.on("console", (log) => {
    if (log.text().includes("private-")) errors.push("Metadata in console");
  });
  page.setDefaultTimeout(4000);
  await page.evaluate(() => {
    window.calls = 0;
    window.fixtureBlob = async () => {
      window.calls++;
      throw Error("Unexpected read");
    };
  });
  for (const snapshot of [...malformed, empty]) {
    await page.evaluate(() => (window.previewClosed = false));
    await mountPreview(page, snapshot);
    const status = page.getByRole("status");
    await status.waitFor();
    assert.match(
      await status.innerText(),
      snapshot === empty ? /No pages in this book/ : /Invalid page list/,
    );
    assert.equal(await page.locator("canvas, input").count(), 0);
    assert.equal(await page.getByRole("button").count(), 1);
    const close = page.getByRole("button", { name: "Close preview" });
    await close.press("End");
    await close.press("]");
    assert.doesNotMatch(await page.locator("body").innerText(), /private-/);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => window.previewClosed);
  }
  assert.equal(await page.evaluate(() => window.calls), 0);
  assert.deepEqual(errors, []);
});
console.log("PASS empty and malformed snapshots, safe status, keyboard close and zero reads.");

await withOfflineFixture((page, fixture) => checkProgress(page, fixture, mountPreview));
console.log(
  "PASS progress warning, stale confirmations, help, fit, read-only and private bridge failures.",
);
