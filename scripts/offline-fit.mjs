// VITRINE_BROWSER=chromium node scripts/offline-fit.mjs
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { launchFixtureBrowser } from "./fixture-browser.mjs";

const bundle = await build({
  configFile: false,
  logLevel: "error",
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    write: false,
    lib: {
      entry: fileURLToPath(new URL("./offline-reader-fixture.jsx", import.meta.url)),
      name: "fit",
      formats: ["iife"],
    },
  },
});
const { output } = Array.isArray(bundle) ? bundle[0] : bundle;
const browser = await launchFixtureBrowser();
try {
  const page = await browser.newPage({ offline: true, viewport: { width: 320, height: 480 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", () => errors.push("Network request"));
  await page.setContent(
    '<!doctype html><html lang="en"><body style="font-size:200%"><main id="app"></main></body></html>',
  );
  await page.evaluate(async () => {
    // A decoded 1:5 PNG, with distinct top and bottom panels.
    const source = document.createElement("canvas");
    source.width = 720;
    source.height = 3600;
    const ctx = source.getContext("2d");
    ctx.fillStyle = "#ac412a";
    ctx.fillRect(0, 0, 720, 1800);
    ctx.fillStyle = "#164267";
    ctx.fillRect(0, 1800, 720, 1800);
    const png = await new Promise((resolve) => source.toBlob(resolve));
    window.fixturePages = [1, 2].map((page) => ({ chapter: 1, page, requiresSource: false }));
    window.fixturePages.push({ chapter: 2, page: 1, requiresSource: true });
    window.turns = [];
    window.fixtureBlob = async (ordinal) => {
      window.turns.push(ordinal);
      return png;
    };
  });
  await page.addScriptTag({ content: output.find((item) => item.isEntry).code });
  const image = page.getByRole("img");
  await image.waitFor();
  const geometry = () =>
    image.evaluate((canvas) => {
      const rect = canvas.getBoundingClientRect();
      const area = canvas.parentElement;
      const ctx = canvas.getContext("2d");
      return {
        width: rect.width,
        height: rect.height,
        available: area.clientWidth,
        top: area.scrollTop,
        documentWidth: document.documentElement.scrollWidth,
        pixels: [
          canvas.width,
          canvas.height,
          ...ctx.getImageData(10, 10, 1, 1).data,
          ...ctx.getImageData(10, 3590, 1, 1).data,
        ],
      };
    });
  const help = page.getByRole("button", { name: /Keyboard help/ });
  const dialog = page.getByRole("dialog", { name: "Keyboard help" });
  assert.equal(await help.count(), 1, "Keyboard help must be discoverable before opening it");
  await help.press("Enter");
  await dialog.waitFor();
  const close = dialog.getByRole("button", { name: "Close help" });
  assert.ok(await close.evaluate((el) => document.activeElement === el));
  assert.match(await dialog.innerText(), /Page Down/);
  assert.match(await dialog.innerText(), /Shift/);
  assert.ok(
    await dialog.evaluate(
      (el) => el.scrollWidth <= el.clientWidth && el.clientHeight <= innerHeight,
    ),
  );
  for (const key of ["]", "ArrowRight", "PageDown", "End"]) await page.keyboard.press(key);
  await page.waitForFunction(() => document.querySelector("dialog").scrollTop > 0);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await help.evaluate((el) => document.activeElement === el));
  const field = page.getByLabel("Page number", { exact: true });
  await field.press("?");
  assert.equal(await dialog.count(), 0, "Page editing must not open keyboard help");
  await page.getByRole("region").press("?");
  await dialog.waitFor();
  await close.press("Enter");
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await page.getByRole("region").evaluate((el) => document.activeElement === el));
  assert.deepEqual(await page.evaluate(() => window.turns), [1]);
  console.log("PASS 320 px keyboard help, scrolling, input isolation, close and focus recovery.");
  const whole = await geometry();
  assert.deepEqual(whole.pixels, [720, 3600, 172, 65, 42, 255, 22, 66, 103, 255]);
  assert.ok(whole.height <= 480 && whole.documentWidth <= 320);
  const button = (name) => page.getByRole("button", { name, exact: true });
  assert.equal(
    await button("Fit width").count(),
    1,
    "A tall portrait needs a readable width option",
  );
  await button("Fit width").press("Enter");
  await button("Fit page").waitFor();
  const wide = await geometry();
  assert.ok(Math.abs(wide.width - wide.available) < 1 && wide.width > whole.width * 2);
  assert.ok(Math.abs(wide.height - wide.width * 5) < 1 && wide.documentWidth <= 320);
  assert.deepEqual(wide.pixels, whole.pixels);
  await page.keyboard.press("Shift+ArrowDown");
  assert.ok((await geometry()).top > 0);
  assert.deepEqual(await page.evaluate(() => window.turns), [1]);
  await page.keyboard.press("ArrowRight");
  await page.getByRole("status").filter({ hasText: "Chapter 1 · Page 2" }).waitFor();
  assert.equal((await geometry()).top, 0);
  await button("Fit page").press("Enter");
  await button("Fit width").waitFor();
  assert.deepEqual(await geometry(), whole);
  await page.keyboard.press("End");
  await page.getByRole("status").filter({ hasText: "Source required" }).waitFor();
  assert.ok(
    await page
      .getByRole("region", { name: "Offline preview" })
      .evaluate((el) => el === document.activeElement),
    "Focus must leave a hidden image",
  );
  await page.keyboard.press("Home");
  await button("Fit width").waitFor();
  if (browser.browserType?.().name() === "chromium") {
    // Increase only text size so the page-number field can outgrow its
    // label even though the rest of the controls wrap.
    await page.evaluate(() => (document.body.style.fontSize = "300%"));
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme, forcedColors: "active", reducedMotion: "reduce" });
      assert.ok(
        await page.evaluate(
          () => matchMedia("(forced-colors: active) and (prefers-reduced-motion: reduce)").matches,
        ),
      );
      assert.equal(
        (await geometry()).documentWidth,
        320,
        "Text enlargement must not cause horizontal scrolling",
      );
      assert.deepEqual((await geometry()).pixels, whole.pixels);
      const palette = ["rgb(0, 0, 0)", "rgb(255, 255, 255)"];
      if (colorScheme === "dark") palette.reverse();
      const region = page.getByRole("region");
      assert.deepEqual(
        await region.evaluate((el) => [
          getComputedStyle(el.querySelector("[role=status]")).color,
          getComputedStyle(el).backgroundColor,
        ]),
        palette,
      );
      await region.focus();
      for (const control of await page.locator("button:visible, input:visible").all()) {
        await page.keyboard.press("Tab");
        const focused = await control.evaluate((el, [text, background]) => {
          const style = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          return (
            el.matches(":focus-visible") &&
            parseFloat(style.outlineWidth) > 0 &&
            style.color === text &&
            style.backgroundColor === background &&
            rect.left >= 0 &&
            rect.right <= innerWidth &&
            rect.top >= 0 &&
            rect.bottom <= innerHeight
          );
        }, palette);
        assert.ok(
          focused,
          "Check contrast and focus on " + ((await control.innerText()) || "Page number"),
        );
      }
      await help.press("Enter");
      assert.deepEqual(
        await dialog.evaluate((el) => [
          getComputedStyle(el).color,
          getComputedStyle(el).backgroundColor,
          el.scrollWidth <= el.clientWidth,
        ]),
        [...palette, true],
      );
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
    }
    console.log(
      "PASS Chromium light and dark forced colors, reduced motion and keyboard controls at 300% text.",
    );
  }
  await button("Fit width").press("]");
  await page.getByRole("status").filter({ hasText: "Source required" }).waitFor();
  assert.ok(
    await page
      .getByRole("region", { name: "Offline preview" })
      .evaluate((el) => el === document.activeElement),
    "Focus must survive removal of the fit button",
  );
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => window.previewClosed);
  assert.deepEqual(await page.evaluate(() => window.turns), [1, 2, 1]);
  assert.deepEqual(errors, []);
  console.log(
    "PASS 320 px, 200% text, portrait fit, keyboard pan, page reset, unchanged pixel samples and no extra reads.",
  );
} finally {
  await browser.close();
}
