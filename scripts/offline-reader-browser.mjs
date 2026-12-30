// VITRINE_BROWSER=chromium node --experimental-strip-types scripts/offline-reader-browser.mjs
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { checkBoundary } from "./offline-boundary.mjs";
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
  await page.setViewportSize({ width: 320, height: 240 });
  await page.evaluate(() => (document.documentElement.style.fontSize = "200%"));
  const go = async (n) => {
    await field.fill(String(n));
    await field.press("Enter");
  };
  await go(2);
  await expectStatus(/Source required/i);
  await pixel(blank);
  const visible = async (el) =>
    assert(
      await el.evaluate((node) => {
        const rect = node.getBoundingClientRect();
        return rect.top >= -1 && rect.bottom <= innerHeight + 1;
      }),
      String(el),
    );
  await visible(status);
  await page.keyboard.press("ArrowRight");
  await expectStatus(/Chapter 2 · Page 1/i);
  const size = page.getByRole("combobox", { name: "Image size" });
  assert.equal(await size.inputValue(), "page");
  await size.focus();
  await page.keyboard.press("Home");
  assert.equal(await field.inputValue(), "3", "Editing image size must not turn pages");
  await size.selectOption("width");
  await go(1);
  await expectStatus(/Chapter 1 · Page 1/i);
  const image = page.getByRole("img");
  for (const width of [320, 568, 320]) {
    await page.setViewportSize({ width, height: 240 });
    assert(
      await image.evaluate(
        (el) =>
          Math.abs(el.getBoundingClientRect().width - el.parentElement.clientWidth) < 1 &&
          el.parentElement.scrollWidth === el.parentElement.clientWidth &&
          document.documentElement.scrollWidth <= innerWidth,
      ),
    );
  }
  await size.focus();
  await page.keyboard.press("Tab");
  const imageArea = page.getByRole("group", { name: "Page image" });
  assert(await imageArea.evaluate((el) => el === document.activeElement));
  await visible(imageArea);
  await page.keyboard.press("Shift+ArrowDown");
  assert(await image.evaluate((el) => el.parentElement.scrollTop > 0));
  await size.selectOption("pixels");
  await go(4);
  await expectStatus(/Chapter 2 · Page 2/i);
  await pixel([0, 255, 0, 255]);
  await page.keyboard.press("Shift+ArrowRight");
  assert(
    await image.evaluate(
      (el) => el.parentElement.scrollLeft > 0 && document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await page.keyboard.press("Home");
  await expectStatus(/Chapter 1 · Page 1/i);
  assert(
    await image.evaluate(
      (el) => el.parentElement.scrollLeft === 0 && el.parentElement.scrollTop === 0,
    ),
  );
  console.log(
    "PASS offline source notice, fit width, keyboard pan and isolated size selector at 200% text.",
  );
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.previewClosed === true);
  assert.equal(await page.locator("canvas").count(), 0);
  assert.deepEqual(errors, []);
});
console.log(
  "PASS offline reader chapter gap, direct reference, damaged copy and retry, bidirectional keyboard navigation, pixel checks, unmount and zero network requests.",
);

await withOfflineFixture((page, fixture) => checkBoundary(page, fixture, mountPreview));
console.log(
  "PASS final page loading at boundary, close during retry, late error isolation and zero requests.",
);
